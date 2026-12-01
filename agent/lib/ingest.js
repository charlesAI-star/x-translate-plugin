import path from 'node:path';
import { getDb, tx } from './db.js';
import { capturesDir, loadConfig } from './config.js';
import { validateCapture } from './capture-schema.js';
import {
  attachUploads,
  createEntryFromCapture,
  createProposal,
  getAgent,
  listAgents,
  listProposals,
  prepareEntryForRetry,
  recordEvent,
  upgradeEntryMode
} from './store.js';
import { routeCapture } from './router.js';
import { enqueue } from './worker.js';
import { atomicWrite, formatDateLocal, nowIso, randomKey, safeFileId } from './util.js';
import { syncEntryMarkdown } from './markdown.js';

export function captureFilePath(capture) {
  const date = formatDateLocal(capture.capturedAt) || formatDateLocal(nowIso());
  return path.join(capturesDir(), date, `${safeFileId(capture.id)}.json`);
}

function modeMessage(mode) {
  if (mode === 'save') return '已保存，稍后整理';
  if (mode === 'classify') return '已加入知识库，正在整理分类';
  return '已加入知识库，正在整理分析';
}

function autoMessage(mode, agent, ambiguous = false) {
  if (mode === 'save') return `已保存到${agent.name}`;
  return ambiguous ? `已按建议交给${agent.name}，请到收件箱确认` : `已交给${agent.name}，正在整理分析`;
}

function recordAutoRoute(entryId, route, agentId) {
  if (!route) return;
  recordEvent({
    entryId: String(entryId),
    type: 'route',
    actor: 'agent',
    payload: { requested: 'auto', agent_id: agentId, reason: route.reason, signals: route.signals }
  });
}

function recordRouteChoice(entryId, route, capture, mode) {
  if (mode === 'save' || !route?.ambiguous || (route.candidates?.length || 0) < 2) return null;
  const pending = listProposals({ status: 'pending' }).find(
    (item) => item.type === 'route_choice' && item.payload?.entry_id === String(entryId)
  );
  if (pending) return pending;
  const fallbackTitle = String(capture.content?.title || capture.content?.text || '').replace(/\s+/g, ' ').slice(0, 120);
  return createProposal({
    id: randomKey('route'),
    type: 'route_choice',
    payload: {
      entry_id: String(entryId),
      title: fallbackTitle || '这条内容',
      suggested_agent: route.agentId,
      candidates: route.candidates.map((item) => ({
        agent_id: item.agentId,
        score: item.score,
        reason: item.reason,
        signals: item.signals
      })),
      reason: '路由得分相同，需要你选择负责专家。'
    }
  });
}

function duplicateResult(id, mode, upgraded, agentId = 'knowledge') {
  return {
    ok: true,
    id,
    agentId,
    status: upgraded ? 'queued' : 'duplicate',
    processingMode: mode,
    message: upgraded ? `已升级为${mode === 'full' ? '完整分析' : '整理分类'}` : '这条内容已经在知识库中'
  };
}

function uploadIdsFromCapture(capture) {
  const ids = new Set();
  for (const item of Array.isArray(capture.media) ? capture.media : []) {
    for (const value of [item.url, item.previewUrl, item.posterUrl]) {
      const match = String(value || '').match(/^\/uploads\/([a-f0-9-]{36})\.(?:png|jpe?g|webp|gif)$/i);
      if (match) ids.add(match[1]);
    }
  }
  // 富文本笔记的图片写在 Markdown 正文里，也需要绑定上传记录。
  const text = String(capture.content?.text || '');
  for (const match of text.matchAll(/\/uploads\/([a-f0-9-]{36})\.(?:png|jpe?g|webp|gif)/gi)) {
    ids.add(match[1]);
  }
  return [...ids];
}

function syncSavedEntry(id) {
  try {
    syncEntryMarkdown(id);
  } catch (err) {
    console.error(`[ingest] Markdown 导出失败 ${id}: ${err.message}`);
  }
}

export function ingestCapture(raw) {
  const checked = validateCapture(raw);
  if (!checked.ok) return checked;
  const capture = checked.capture;
  const config = loadConfig();
  const mode = capture.processingMode || config.processing.defaultMode || 'full';
  const requestedAgent = capture.agentId || 'knowledge';
  let agentId = requestedAgent;
  let route = null;
  if (requestedAgent === 'auto') {
    const available = listAgents()
      .filter((item) => item.enabled)
      .map((item) => item.id);
    route = routeCapture(capture, { available });
    agentId = route.agentId;
  }
  const agent = getAgent(agentId);
  if (!agent) {
    return { ok: false, error: { code: 'unknown_agent', message: `未知的专家：${agentId}` } };
  }
  if (!agent.enabled) {
    return { ok: false, error: { code: 'agent_disabled', message: `${agent.name} 尚未启用` } };
  }
  const db = getDb();

  const existing = db.prepare('SELECT id FROM captures WHERE id = ?').get(capture.id);
  if (existing) {
    const entry = db.prepare('SELECT id, status, processing_mode, agent_id FROM entries WHERE id = ?').get(capture.id);
    if (!entry) {
      createEntryFromCapture(capture, mode, agentId);
      attachUploads(capture.id, uploadIdsFromCapture(capture));
      recordAutoRoute(capture.id, route, agentId);
      recordRouteChoice(capture.id, route, capture, mode);
      if (mode === 'save') syncSavedEntry(capture.id);
      else enqueue(capture.id);
      return duplicateResult(capture.id, mode, true, agentId);
    }
    if (entry.status === 'pending') {
      const upgraded = upgradeEntryMode(capture.id, mode);
      enqueue(capture.id);
      return duplicateResult(capture.id, upgraded ? mode : entry.processing_mode, upgraded, entry.agent_id || agentId);
    }
    if (entry.status === 'failed' && mode !== 'save') {
      if (prepareEntryForRetry(capture.id, mode)) {
        enqueue(capture.id);
        return duplicateResult(capture.id, mode, true, entry.agent_id || agentId);
      }
    }
    if (upgradeEntryMode(capture.id, mode)) {
      enqueue(capture.id);
      return duplicateResult(capture.id, mode, true, entry.agent_id || agentId);
    }
    return duplicateResult(capture.id, mode, false, entry.agent_id || agentId);
  }

  try {
    atomicWrite(captureFilePath(capture), JSON.stringify(raw, null, 2));
  } catch {
    return { ok: false, error: { code: 'storage_error', message: '无法持久化原始内容' } };
  }

  let inserted = false;
  tx(() => {
    const result = db.prepare(`
      INSERT OR IGNORE INTO captures
        (id, schema, captured_at, source_type, source_url, author_name, author_handle,
         published_at, language, title, text, text_format, truncated, links_json, quoted_json,
         media_json, thread_json, raw_json, received_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      capture.id,
      capture.schema,
      capture.capturedAt,
      capture.source.type,
      capture.source.url,
      capture.source.author?.name || null,
      capture.source.author?.handle || null,
      capture.source.publishedAt,
      capture.source.language,
      capture.content.title,
      capture.content.text,
      capture.content.format || 'plain',
      capture.content.truncated ? 1 : 0,
      JSON.stringify(capture.links),
      capture.quoted ? JSON.stringify(capture.quoted) : null,
      JSON.stringify(capture.media),
      capture.thread ? JSON.stringify(capture.thread) : null,
      JSON.stringify(raw),
      nowIso()
    );
    if (Number(result.changes) > 0) {
      inserted = true;
      createEntryFromCapture(capture, mode, agentId);
      attachUploads(capture.id, uploadIdsFromCapture(capture));
      recordAutoRoute(capture.id, route, agentId);
      recordRouteChoice(capture.id, route, capture, mode);
    }
  });

  if (!inserted) return duplicateResult(capture.id, mode, false, agentId);
  if (mode === 'save') syncSavedEntry(capture.id);
  else enqueue(capture.id);
  return {
    ok: true,
    id: capture.id,
    agentId,
    status: mode === 'save' ? 'saved' : 'queued',
    processingMode: mode,
    message: route ? autoMessage(mode, agent, route.ambiguous) : modeMessage(mode),
    ...(route ? { route: { reason: route.reason, signals: route.signals, ambiguous: Boolean(route.ambiguous) } } : {})
  };
}
