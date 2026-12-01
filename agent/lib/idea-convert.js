import { getEntry, markIdeaConvertedTask } from './store.js';
import { ingestCapture } from './ingest.js';
import { nowIso, truncate } from './util.js';

// 想法转任务 v0：把想法的核心表述和下一步整理成一条手动笔记，交给任务回顾管家分析。
// 只做一次显式转换，不复制附件、笔记或问题，也不自动改动原想法；重复调用是幂等的。
export function buildIdeaTaskCapture(entry) {
  const analysis = entry.analysis && typeof entry.analysis === 'object' ? entry.analysis : {};
  const title = truncate(String(entry.title || '').trim(), 120) || '未命名想法';
  const statement = truncate(
    String(analysis.refined_statement || entry.summary || '').trim(),
    600
  );
  const steps = (Array.isArray(analysis.next_steps) ? analysis.next_steps : [])
    .map((value) => truncate(String(value || '').trim(), 300))
    .filter(Boolean)
    .slice(0, 8);
  const lines = [];
  if (statement) lines.push(`核心想法：${statement}`);
  if (steps.length) {
    lines.push('', '下一步：');
    for (const step of steps) lines.push(`- ${step}`);
  }
  if (!lines.length) lines.push('请围绕这条想法拆解下一步行动。');
  lines.push('', `（由想法「${title}」转为任务，想法原文仍在想法教练中。）`);
  return {
    schema: 'xtr.capture/1',
    id: `${entry.id}-task`,
    capturedAt: nowIso(),
    processingMode: 'full',
    agentId: 'task',
    source: { platform: 'manual', type: 'note', url: '' },
    content: { title, text: lines.join('\n'), format: 'markdown' },
    links: [],
    media: [],
    client: { name: 'x-knowledge', version: '0.1.0' }
  };
}

export function convertIdeaToTask(id) {
  const entry = getEntry(id);
  if (!entry || entry.deleted_at) return null;
  if (entry.agent_id !== 'idea') {
    const err = new Error('只有想法条目可以转为任务');
    err.code = 'not_idea';
    throw err;
  }
  if (entry.status !== 'ready') {
    const err = new Error('想法正在整理，请稍后再试');
    err.code = 'not_ready';
    throw err;
  }
  const capture = buildIdeaTaskCapture(entry);
  const result = ingestCapture(capture);
  if (!result.ok) {
    const err = new Error(result.error?.message || '无法创建任务条目');
    err.code = result.error?.code || 'ingest_failed';
    throw err;
  }
  const task = getEntry(capture.id);
  if (task?.deleted_at) {
    const err = new Error('对应的任务条目在回收站中，请先恢复或彻底删除');
    err.code = 'task_in_trash';
    throw err;
  }
  const updated = markIdeaConvertedTask(entry.id, capture.id);
  return {
    idea: updated || entry,
    task_entry_id: capture.id,
    created: result.status !== 'duplicate'
  };
}
