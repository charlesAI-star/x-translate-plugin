import fs from 'node:fs';
import path from 'node:path';
import { getDb, tx } from './db.js';
import { capturesDir, uploadsDir } from './config.js';
import { formatDateLocal, nowIso, parseJson, randomKey, safeFileId, truncate } from './util.js';
import { buildReviewNextSteps } from './assistant-followups.js';
import { buildCaseProgress } from './case-progress.js';

const ENTRY_FROM = `
  FROM entries e
  JOIN captures c ON c.id = e.id
  LEFT JOIN categories c1 ON c1.key = e.category_l1
  LEFT JOIN categories c2 ON c2.key = e.category_l2
`;

function entrySelect(includeText, extraColumns = '') {
  return `
    SELECT
      e.id, e.agent_id, e.title, e.summary, e.category_l1, e.category_l2,
      e.tags_json, e.analysis_json, e.status, e.processing_mode, e.error,
      e.category_source, e.category_updated_at, e.markdown_path,
      e.deleted_at, e.created_at, e.updated_at,
      c.source_type, c.source_url, c.author_name, c.author_handle,
      c.published_at, c.language, c.captured_at, c.title AS capture_title,
      c.text_format, c.truncated, c.links_json, c.quoted_json, c.media_json, c.thread_json,
      ${includeText ? 'c.text,' : ''}
      ${extraColumns ? `${extraColumns},` : ''}
      c1.name AS l1_name, c2.name AS l2_name,
      (SELECT COUNT(*) FROM notes n WHERE n.entry_id = e.id) AS note_count
  `;
}

function rowToEntry(row, { full = false } = {}) {
  if (!row) return null;
  const entry = {
    id: row.id,
    agent_id: row.agent_id || 'knowledge',
    title: row.title || row.capture_title || '',
    summary: row.summary || '',
    category_l1: row.category_l1,
    category_l2: row.category_l2,
    category_l1_name: row.l1_name || row.category_l1,
    category_l2_name: row.l2_name || row.category_l2,
    tags: parseJson(row.tags_json, []),
    analysis: parseJson(row.analysis_json, {}),
    status: row.status,
    processing_mode: row.processing_mode || 'full',
    error: row.error || null,
    category_source: row.category_source,
    category_updated_at: row.category_updated_at,
    deleted_at: row.deleted_at,
    note_count: Number(row.note_count || 0),
    created_at: row.created_at,
    updated_at: row.updated_at,
    source: {
      type: row.source_type,
      url: row.source_url,
      author_name: row.author_name || '',
      author_handle: row.author_handle || '',
      published_at: row.published_at,
      language: row.language,
      captured_at: row.captured_at
    }
  };
  if (full) {
    entry.content = {
      title: row.capture_title || null,
      text: row.text || '',
      format: row.text_format === 'markdown' ? 'markdown' : 'plain',
      truncated: Boolean(row.truncated)
    };
    entry.links = parseJson(row.links_json, []);
    entry.quoted = parseJson(row.quoted_json, null);
    entry.media = parseJson(row.media_json, []);
    entry.thread = parseJson(row.thread_json, null);
    entry.markdown_path = row.markdown_path || null;
  }
  return entry;
}

function toId(value) {
  return String(value ?? '').trim();
}

function likePattern(value) {
  return `%${String(value).replace(/[\\%_]/g, '\\$&')}%`;
}

export function getCategory(key) {
  if (!key) return null;
  return getDb().prepare('SELECT * FROM categories WHERE key = ?').get(String(key)) || null;
}

function activeL1(key) {
  const row = getDb().prepare("SELECT * FROM categories WHERE key = ? AND level = 1 AND status = 'active'").get(String(key));
  return row || null;
}

function resolveL1(key) {
  return activeL1(key) ? String(key) : 'inbox';
}

function resolveL2(l1Key, nameOrKey) {
  const value = toId(nameOrKey);
  if (!value) return null;
  const db = getDb();
  const byKey = db
    .prepare("SELECT * FROM categories WHERE key = ? AND level = 2 AND status = 'active' AND parent_key = ?")
    .get(value, l1Key);
  if (byKey) return byKey.key;
  const byName = db
    .prepare("SELECT * FROM categories WHERE level = 2 AND status = 'active' AND parent_key = ? AND lower(name) = lower(?)")
    .get(l1Key, value);
  return byName ? byName.key : null;
}

export function getEntry(id) {
  const row = getDb().prepare(`${entrySelect(true)} ${ENTRY_FROM} WHERE e.id = ?`).get(String(id));
  if (!row) return null;
  const entry = rowToEntry(row, { full: true });
  entry.notes = listNotes(entry.id);
  entry.l1_summary = getCategorySummary(entry.category_l1);
  return entry;
}

export function listEntries(options = {}) {
  const db = getDb();
  const where = [];
  const params = [];
  const includeDeleted = Boolean(options.deleted);
  where.push(includeDeleted ? 'e.deleted_at IS NOT NULL' : 'e.deleted_at IS NULL');

  const agentId = toId(options.agentId);
  if (agentId && agentId !== 'all') {
    where.push('e.agent_id = ?');
    params.push(agentId);
  }

  const category = toId(options.category);
  if (category && category !== 'all') {
    const cat = getCategory(category);
    if (cat && cat.level === 2) {
      where.push('e.category_l2 = ?');
      params.push(category);
    } else {
      where.push('e.category_l1 = ?');
      params.push(category);
    }
  }

  const statuses = toId(options.status)
    .split(',')
    .map((value) => value.trim())
    .filter((value) => ['pending', 'processing', 'saved', 'classified', 'ready', 'failed'].includes(value));
  if (statuses.length === 1) {
    where.push('e.status = ?');
    params.push(statuses[0]);
  } else if (statuses.length > 1) {
    where.push(`e.status IN (${statuses.map(() => '?').join(', ')})`);
    params.push(...statuses);
  }

  const q = toId(options.q);
  if (q) {
    const pattern = likePattern(q);
    where.push(`(
      lower(COALESCE(e.title, '')) LIKE lower(?) ESCAPE '\\'
      OR lower(COALESCE(e.summary, '')) LIKE lower(?) ESCAPE '\\'
      OR lower(COALESCE(c.text, '')) LIKE lower(?) ESCAPE '\\'
      OR lower(COALESCE(e.tags_json, '')) LIKE lower(?) ESCAPE '\\'
      OR lower(COALESCE(c.author_name, '')) LIKE lower(?) ESCAPE '\\'
      OR lower(COALESCE(c.author_handle, '')) LIKE lower(?) ESCAPE '\\'
    )`);
    params.push(pattern, pattern, pattern, pattern, pattern, pattern);
  }

  const date = toId(options.date);
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    where.push("date(COALESCE(c.published_at, c.captured_at), 'localtime') = ?");
    params.push(date);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db
    .prepare(`SELECT COUNT(*) AS c ${ENTRY_FROM} ${whereSql}`)
    .get(...params).c;

  const sortMap = {
    oldest: 'COALESCE(c.published_at, c.captured_at) ASC',
    updated: 'e.updated_at DESC',
    newest: 'COALESCE(c.published_at, c.captured_at) DESC'
  };
  const order = sortMap[toId(options.sort)] || sortMap.newest;
  const limit = Math.min(100, Math.max(1, Number(options.limit) || 30));
  const offset = Math.max(0, Number(options.offset) || 0);

  const rows = db
    .prepare(`${entrySelect(false)} ${ENTRY_FROM} ${whereSql} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);

  return {
    items: rows.map((row) => rowToEntry(row)),
    total: Number(total || 0),
    limit,
    offset
  };
}

export function getStats(options = {}) {
  const db = getDb();
  const agentId = toId(options.agentId);
  const scoped = Boolean(agentId) && agentId !== 'all';
  const activeWhere = scoped ? 'deleted_at IS NULL AND agent_id = ?' : 'deleted_at IS NULL';
  const activeParams = scoped ? [agentId] : [];
  const statusRows = db
    .prepare(`SELECT status, COUNT(*) AS c FROM entries WHERE ${activeWhere} GROUP BY status`)
    .all(...activeParams);
  const byStatus = Object.fromEntries(statusRows.map((r) => [r.status, Number(r.c)]));
  const total = statusRows.reduce((sum, r) => sum + Number(r.c), 0);
  const deleted = db
    .prepare(`SELECT COUNT(*) AS c FROM entries WHERE deleted_at IS NOT NULL${scoped ? ' AND agent_id = ?' : ''}`)
    .get(...activeParams).c;
  const notes = db.prepare('SELECT COUNT(*) AS c FROM notes').get().c;
  const categories = db
    .prepare("SELECT level, COUNT(*) AS c FROM categories WHERE status = 'active' GROUP BY level")
    .all();
  const categoryCounts = Object.fromEntries(categories.map((r) => [String(r.level), Number(r.c)]));
  const pendingProposals = db.prepare("SELECT COUNT(*) AS c FROM proposals WHERE status = 'pending'").get().c;
  return {
    total: Number(total),
    deleted: Number(deleted),
    notes: Number(notes),
    byStatus: {
      pending: byStatus.pending || 0,
      processing: byStatus.processing || 0,
      saved: byStatus.saved || 0,
      classified: byStatus.classified || 0,
      ready: byStatus.ready || 0,
      failed: byStatus.failed || 0
    },
    inbox: db
      .prepare(`SELECT COUNT(*) AS c FROM entries WHERE ${activeWhere} AND category_l1 = 'inbox'`)
      .get(...activeParams).c,
    categories: { l1: categoryCounts['1'] || 0, l2: categoryCounts['2'] || 0 },
    pendingProposals: Number(pendingProposals)
  };
}

// 收件箱是全局视图：待处理条目和待审批提案跨所有专家汇总。
export function getInboxCounts() {
  const db = getDb();
  const entries = db
    .prepare(
      "SELECT COUNT(*) AS c FROM entries WHERE deleted_at IS NULL AND status IN ('pending', 'processing')"
    )
    .get().c;
  const proposals = db.prepare("SELECT COUNT(*) AS c FROM proposals WHERE status = 'pending'").get().c;
  return {
    entries: Number(entries),
    proposals: Number(proposals),
    total: Number(entries) + Number(proposals)
  };
}

export function getInbox(options = {}) {
  const db = getDb();
  const limit = Math.min(100, Math.max(1, Number(options.limit) || 50));
  const counts = getInboxCounts();
  const rows = db
    .prepare(`${entrySelect(false)} ${ENTRY_FROM}
      WHERE e.deleted_at IS NULL AND e.status IN ('pending', 'processing')
      ORDER BY COALESCE(c.published_at, c.captured_at) DESC LIMIT ?`)
    .all(limit);
  const byAgent = db
    .prepare(`SELECT agent_id, COUNT(*) AS c FROM entries
      WHERE deleted_at IS NULL AND status IN ('pending', 'processing')
      GROUP BY agent_id ORDER BY c DESC`)
    .all()
    .map((row) => ({ agent_id: row.agent_id || 'knowledge', count: Number(row.c) }));
  return {
    counts,
    entries: rows.map((row) => rowToEntry(row)),
    entriesTotal: counts.entries,
    byAgent,
    proposals: listProposals({ status: 'pending' })
  };
}

const TASK_PRIORITY_RANK = { high: 0, medium: 1, low: 2 };

function addDaysToDateKey(key, days) {
  const [year, month, day] = key.split('-').map(Number);
  return formatDateLocal(new Date(year, month - 1, day + days).toISOString());
}

function normalizeTaskDue(value) {
  const match = String(value || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return '';
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return '';
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function byDueThenPriority(a, b) {
  const byDue = String(a.due || '').localeCompare(String(b.due || ''));
  if (byDue) return byDue;
  return (TASK_PRIORITY_RANK[a.priority] ?? 1) - (TASK_PRIORITY_RANK[b.priority] ?? 1);
}

function byPriorityThenDue(a, b) {
  const byPriority = (TASK_PRIORITY_RANK[a.priority] ?? 1) - (TASK_PRIORITY_RANK[b.priority] ?? 1);
  if (byPriority) return byPriority;
  return String(a.due || '').localeCompare(String(b.due || ''));
}

function taskBriefSummary(counts, weekly) {
  const parts = [];
  if (counts.overdue) parts.push(`${counts.overdue} 项已逾期`);
  if (counts.today) parts.push(`${counts.today} 项今天到期`);
  if (weekly && counts.upcoming) parts.push(`${counts.upcoming} 项未来 7 天到期`);
  if (!counts.overdue && !counts.today && !(weekly && counts.upcoming)) {
    parts.push(weekly ? '未来 7 天没有到期的行动项' : '今天没有到期的行动项');
  }
  if (counts.unscheduled) parts.push(`${counts.unscheduled} 项待安排`);
  if (weekly && counts.later) parts.push(`${counts.later} 项更晚到期`);
  if (counts.done) parts.push(`近 7 天完成 ${counts.done} 项`);
  return `${parts.join('，')}。`;
}

function taskDoneKey(task) {
  return `${String(task?.title || '').trim().replace(/\s+/g, ' ')}\u0000${normalizeTaskDue(task?.due)}`;
}

function taskTitleKey(task) {
  return String(task?.title || '').trim().replace(/\s+/g, ' ');
}

// 任务简报 v0：只读汇总所有已整理任务条目里的行动项。不调用模型、不写数据库。
export function getTaskBrief(now = new Date()) {
  const db = getDb();
  const today = formatDateLocal(now.toISOString());
  const weekEnd = addDaysToDateKey(today, 6);
  const doneCutoff = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const rows = db
    .prepare(
      `SELECT id, title, analysis_json
        FROM entries
        WHERE agent_id = 'task' AND deleted_at IS NULL AND status = 'ready'
          AND analysis_json IS NOT NULL
        ORDER BY updated_at DESC`
    )
    .all();
  const allItems = [];
  for (const row of rows) {
    const analysis = parseJson(row.analysis_json, {});
    const tasks = Array.isArray(analysis.tasks) ? analysis.tasks : [];
    tasks.forEach((raw, index) => {
      const title = String(raw?.title || '').trim();
      if (!title) return;
      allItems.push({
        entry_id: row.id,
        entry_title: row.title || '',
        index,
        title: truncate(title, 160),
        due: normalizeTaskDue(raw?.due),
        priority: ['high', 'medium', 'low'].includes(raw?.priority) ? raw.priority : 'medium',
        next_action: truncate(String(raw?.next_action || ''), 300),
        done: Boolean(raw?.done),
        done_at: raw?.done_at || null
      });
    });
  }
  // 同一条行动项可能被多条记录重复提取；优先保留未完成的一条，否则保留最近更新的一条。
  const byKey = new Map();
  for (const item of allItems) {
    const key = `${item.title}\u0000${item.due}`;
    const existing = byKey.get(key);
    if (!existing || (existing.done && !item.done)) byKey.set(key, item);
  }
  const unique = [...byKey.values()];
  const items = unique.filter((item) => !item.done);
  const doneRecent = unique.filter(
    (item) => item.done && item.done_at && item.done_at >= doneCutoff
  ).length;

  const overdue = items.filter((item) => item.due && item.due < today).sort(byDueThenPriority);
  const todayItems = items.filter((item) => item.due === today).sort(byPriorityThenDue);
  const upcoming = items.filter((item) => item.due > today && item.due <= weekEnd).sort(byDueThenPriority);
  const unscheduled = items.filter((item) => !item.due).sort(byPriorityThenDue);
  const later = items.filter((item) => item.due > weekEnd).length;
  const top = (list) => list.slice(0, 8);
  const dayCounts = {
    overdue: overdue.length,
    today: todayItems.length,
    unscheduled: unscheduled.length,
    later,
    done: doneRecent,
    total: items.length
  };
  const weekCounts = { ...dayCounts, upcoming: upcoming.length };
  return {
    day: {
      date: today,
      counts: dayCounts,
      groups: { overdue: top(overdue), today: top(todayItems), unscheduled: top(unscheduled) },
      summary: taskBriefSummary(dayCounts, false)
    },
    week: {
      start: today,
      end: weekEnd,
      counts: weekCounts,
      groups: {
        overdue: top(overdue),
        today: top(todayItems),
        upcoming: top(upcoming),
        unscheduled: top(unscheduled)
      },
      summary: taskBriefSummary(weekCounts, true)
    }
  };
}

const IDEA_STAGE_ORDER = [
  ['actionable', '可以行动'],
  ['validating', '验证中'],
  ['exploring', '发散中'],
  ['seed', '种子']
];

// 想法跟进 v0：只读汇总已整理想法的阶段、下一步和问题，不调用模型、不写数据库。
export function getIdeaFollowUps() {
  const rows = getDb()
    .prepare(
      `SELECT id, title, summary, analysis_json, updated_at
        FROM entries
        WHERE agent_id = 'idea' AND deleted_at IS NULL AND status = 'ready'
          AND analysis_json IS NOT NULL
        ORDER BY updated_at DESC`
    )
    .all();
  const now = new Date().toISOString();
  const groups = IDEA_STAGE_ORDER.map(([stage, label]) => ({ stage, label, count: 0, items: [] }));
  const byStage = new Map(groups.map((group) => [group.stage, group]));
  const hiddenItems = [];
  let hidden = 0;
  for (const row of rows) {
    const analysis = parseJson(row.analysis_json, {});
    const followUp = analysis.follow_up && typeof analysis.follow_up === 'object' ? analysis.follow_up : {};
    if (followUp.archived || (followUp.snoozed_until && followUp.snoozed_until > now)) {
      hidden += 1;
      if (hiddenItems.length < 8) {
        hiddenItems.push({
          entry_id: row.id,
          title: truncate(row.title || '未命名想法', 160),
          paused: followUp.archived ? 'archived' : 'snoozed',
          snoozed_until: followUp.snoozed_until || null
        });
      }
      continue;
    }
    const stage = byStage.has(analysis.stage) ? analysis.stage : 'seed';
    const group = byStage.get(stage);
    group.count += 1;
    if (group.items.length >= 8) continue;
    group.items.push({
      entry_id: row.id,
      title: truncate(row.title || '未命名想法', 160),
      summary: truncate(row.summary || '', 240),
      next_steps: (Array.isArray(analysis.next_steps) ? analysis.next_steps : [])
        .map((value) => truncate(String(value || '').trim(), 300))
        .filter(Boolean)
        .slice(0, 3),
      questions: (Array.isArray(analysis.questions) ? analysis.questions : [])
        .map((value) => truncate(String(value || '').trim(), 300))
        .filter(Boolean)
        .slice(0, 2),
      converted_task_id: followUp.converted_task_id || null,
      updated_at: row.updated_at
    });
  }
  const counts = {
    total: groups.reduce((sum, group) => sum + group.count, 0),
    hidden,
    ...Object.fromEntries(groups.map((group) => [group.stage, group.count]))
  };
  const parts = groups
    .filter((group) => group.count)
    .map((group) => `${group.count} 个${group.label}`);
  const summary = counts.total
    ? `共 ${counts.total} 个想法：${parts.join('，')}${hidden ? `；另有 ${hidden} 个已暂缓或归档` : ''}。`
    : hidden
      ? `另有 ${hidden} 个想法已暂缓或归档。`
      : '还没有需要跟进的想法。';
  return {
    counts,
    groups,
    hidden_items: hiddenItems,
    summary
  };
}

// 想法跟进处理 v0：暂缓、归档或恢复想法，只写 analysis_json，不调用模型。
export function setIdeaFollowUp(id, action, { days = 7 } = {}) {
  const entry = getEntry(id);
  if (!entry || entry.deleted_at) return null;
  if (entry.agent_id !== 'idea') {
    const err = new Error('只有想法条目可以调整跟进状态');
    err.code = 'not_idea';
    throw err;
  }
  if (entry.status !== 'ready') {
    const err = new Error('想法正在整理，请稍后再试');
    err.code = 'not_ready';
    throw err;
  }
  const normalized = String(action || '');
  if (!['snooze', 'archive', 'restore'].includes(normalized)) {
    const err = new Error('未知的跟进操作');
    err.code = 'bad_action';
    throw err;
  }
  const now = nowIso();
  const previous =
    entry.analysis?.follow_up && typeof entry.analysis.follow_up === 'object'
      ? entry.analysis.follow_up
      : {};
  let followUp;
  if (normalized === 'snooze') {
    const span = Math.min(Math.max(Number(days) || 7, 1), 30);
    followUp = {
      archived: false,
      snoozed_until: new Date(Date.now() + span * 24 * 60 * 60 * 1000).toISOString(),
      updated_at: now
    };
  } else {
    followUp = {
      archived: normalized === 'archive',
      snoozed_until: null,
      updated_at: now
    };
  }
  if (previous.converted_task_id) followUp.converted_task_id = previous.converted_task_id;
  const analysis = entry.analysis && typeof entry.analysis === 'object' ? entry.analysis : {};
  tx(() => {
    getDb()
      .prepare('UPDATE entries SET analysis_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify({ ...analysis, follow_up: followUp }), now, String(id));
    recordEvent({
      entryId: String(id),
      type: 'idea_follow_up',
      actor: 'user',
      payload: { action: normalized, snoozed_until: followUp.snoozed_until }
    });
  });
  return getEntry(id);
}

// 想法转任务 v0：把新任务条目的 id 记在想法上，只写 analysis_json，不调用模型。
export function markIdeaConvertedTask(id, taskEntryId) {
  const entry = getEntry(id);
  if (!entry) return null;
  const now = nowIso();
  const analysis = entry.analysis && typeof entry.analysis === 'object' ? entry.analysis : {};
  const followUp =
    analysis.follow_up && typeof analysis.follow_up === 'object' ? { ...analysis.follow_up } : {};
  followUp.converted_task_id = String(taskEntryId);
  followUp.updated_at = now;
  tx(() => {
    getDb()
      .prepare('UPDATE entries SET analysis_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify({ ...analysis, follow_up: followUp }), now, String(id));
    recordEvent({
      entryId: String(id),
      type: 'idea_convert',
      actor: 'user',
      payload: { task_entry_id: String(taskEntryId) }
    });
  });
  return getEntry(id);
}

const HEALTH_METRIC_ORDER = [
  ['sleep', '睡眠', '小时', 1],
  ['weight', '体重', 'kg', 1],
  ['exercise', '运动', '分钟', 0],
  ['distance', '距离', '公里', 1],
  ['steps', '步数', '步', 0],
  ['heart_rate', '心率', 'bpm', 0]
];

function roundMetric(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function healthMetricSummary(metric) {
  if (metric.type === 'weight') {
    const change =
      metric.change == null || metric.change === 0
        ? ''
        : `，较上次 ${metric.change > 0 ? '+' : ''}${metric.change} ${metric.unit}`;
    return `${metric.label} ${metric.latest} ${metric.unit}${change}`;
  }
  if (metric.type === 'exercise' || metric.type === 'steps' || metric.type === 'distance') {
    return `${metric.label}共 ${metric.total} ${metric.unit}`;
  }
  return `${metric.label}平均 ${metric.average} ${metric.unit}`;
}

// 健康趋势 v0：只在本机汇总最近 30 天的健康指标，不调用模型、不发送原文。
export function getHealthTrends() {
  const monthSince = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const weekSince = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const rows = getDb()
    .prepare(
      `SELECT id, analysis_json, created_at
        FROM entries
        WHERE agent_id = 'health' AND deleted_at IS NULL AND status = 'ready'
          AND analysis_json IS NOT NULL AND created_at >= ?
        ORDER BY created_at ASC`
    )
    .all(monthSince);
  const points = [];
  for (const row of rows) {
    const analysis = parseJson(row.analysis_json, {});
    for (const metric of Array.isArray(analysis.metrics) ? analysis.metrics : []) {
      const value = Number(metric?.value);
      if (!metric?.type || !Number.isFinite(value)) continue;
      points.push({ type: String(metric.type), value, at: row.created_at, entry_id: row.id });
    }
  }
  const build = (list, days, since) => {
    const entryIds = new Set(list.map((point) => point.entry_id));
    const metrics = [];
    for (const [type, label, unit, digits] of HEALTH_METRIC_ORDER) {
      const values = list.filter((point) => point.type === type);
      if (!values.length) continue;
      const numbers = values.map((point) => point.value);
      const latest = values[values.length - 1];
      const metric = {
        type,
        label,
        unit,
        count: values.length,
        average: roundMetric(numbers.reduce((sum, value) => sum + value, 0) / numbers.length, digits),
        latest: roundMetric(latest.value, digits),
        latest_entry_id: latest.entry_id,
        latest_at: latest.at
      };
      if (type === 'exercise' || type === 'steps' || type === 'distance') {
        metric.total = roundMetric(numbers.reduce((sum, value) => sum + value, 0), digits);
      }
      if (type === 'weight') {
        metric.change =
          values.length >= 2 ? roundMetric(latest.value - values[values.length - 2].value, 1) : null;
      }
      metrics.push(metric);
    }
    return { days, since, entries: entryIds.size, metrics };
  };
  const week = build(points.filter((point) => point.at >= weekSince), 7, weekSince);
  const month = build(points, 30, monthSince);
  return {
    local_only: true,
    week,
    month,
    summary: week.metrics.length
      ? `近 7 天有 ${week.entries} 条健康记录：${week.metrics.map(healthMetricSummary).join('，')}。`
      : '近 7 天还没有可统计的健康记录。'
  };
}

// 路由校准 v0：只读汇总自动路由、同分确认和改派事件，供之后调整规则，不自动修改规则。
export function getRoutingStats({ days = 30 } = {}) {
  const windowDays = Math.min(Math.max(Number(days) || 30, 1), 90);
  const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString();
  const db = getDb();
  const routeRows = db
    .prepare("SELECT entry_id, payload_json FROM events WHERE type = 'route' AND created_at >= ? ORDER BY id ASC")
    .all(since);
  const routedByEntry = new Map();
  for (const row of routeRows) {
    const payload = parseJson(row.payload_json, {});
    if (!row.entry_id || !payload.agent_id) continue;
    routedByEntry.set(String(row.entry_id), String(payload.agent_id));
  }
  const routeProposals = db
    .prepare("SELECT payload_json, status FROM proposals WHERE type = 'route_choice' AND created_at >= ?")
    .all(since)
    .map((row) => ({ payload: parseJson(row.payload_json, {}), status: row.status }));
  const ambiguousEntries = new Set(
    routeProposals.map((item) => String(item.payload.entry_id || '')).filter(Boolean)
  );
  const proposalCounts = { total: routeProposals.length, pending: 0, approved: 0, rejected: 0 };
  for (const item of routeProposals) {
    if (item.status === 'pending' || item.status === 'approved' || item.status === 'rejected') {
      proposalCounts[item.status] += 1;
    }
  }
  const reassignRows = db
    .prepare("SELECT entry_id, payload_json FROM events WHERE type = 'reassign' AND created_at >= ? ORDER BY id ASC")
    .all(since);
  const changedEntries = new Set();
  const changedByAgent = new Map();
  for (const row of reassignRows) {
    const entryId = String(row.entry_id || '');
    const routedAgent = routedByEntry.get(entryId);
    if (!routedAgent) continue;
    const payload = parseJson(row.payload_json, {});
    if (payload.from !== routedAgent || !payload.to || payload.to === payload.from) continue;
    changedEntries.add(entryId);
    if (!changedByAgent.has(payload.from)) changedByAgent.set(payload.from, new Set());
    changedByAgent.get(payload.from).add(entryId);
  }
  const byAgent = new Map();
  for (const agentId of routedByEntry.values()) {
    const row = byAgent.get(agentId) || { agent_id: agentId, count: 0, changed: 0 };
    row.count += 1;
    byAgent.set(agentId, row);
  }
  for (const [agentId, entries] of changedByAgent) {
    const row = byAgent.get(agentId);
    if (row) row.changed = entries.size;
  }
  const agents = [...byAgent.values()].sort(
    (a, b) => b.count - a.count || a.agent_id.localeCompare(b.agent_id)
  );
  const total = routedByEntry.size;
  return {
    days: windowDays,
    since,
    total,
    ambiguous: ambiguousEntries.size,
    changed: changedEntries.size,
    proposals: proposalCounts,
    agents,
    summary: total
      ? `近 ${windowDays} 天有 ${total} 次自动路由，其中 ${ambiguousEntries.size} 次需要确认，${changedEntries.size} 条后来换了专家。`
      : `近 ${windowDays} 天还没有自动路由记录。`
  };
}

export function getAssistantOverview() {
  const db = getDb();
  const inbox = getInbox({ limit: 5 });
  const cases = listCases({ status: 'open' });
  const runs = listAgentRuns({ limit: 5 });
  const stats = getStats();
  const today = formatDateLocal(new Date().toISOString());
  const todayCount = db
    .prepare("SELECT COUNT(*) AS c FROM entries WHERE deleted_at IS NULL AND date(created_at, 'localtime') = ?")
    .get(today).c;
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const runs7d = db.prepare('SELECT COUNT(*) AS c FROM agent_runs WHERE started_at >= ?').get(since).c;
  return {
    counts: {
      inbox: inbox.counts.entries,
      proposals: inbox.counts.proposals,
      pending: inbox.counts.total,
      cases: cases.length,
      casesEmpty: cases.filter((item) => item.entry_count === 0).length,
      casesStale: cases.filter((item) => item.updated_at < since).length,
      today: Number(todayCount),
      runs7d: Number(runs7d),
      failed: stats.byStatus.failed || 0
    },
    inbox: inbox.entries,
    tasks: getTaskBrief(),
    ideas: getIdeaFollowUps(),
    health: getHealthTrends(),
    cases: cases.slice(0, 5),
    runs: runs.items,
    recent: listEntries({ limit: 5, sort: 'updated' }).items,
    review: getAssistantReview()
  };
}

// 每周回顾 v0：只在本机汇总最近一段时间的完成、想法、案例和健康变化，不调用模型、不写数据库。
export function getAssistantReview({ days = 7, now = new Date() } = {}) {
  const db = getDb();
  const windowDays = Math.min(30, Math.max(1, Math.round(Number(days) || 7)));
  const since = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000).toISOString();
  const previousSince = new Date(
    now.getTime() - 2 * windowDays * 24 * 60 * 60 * 1000
  ).toISOString();
  const until = now.toISOString();

  // 完成的任务：与任务简报使用相同的去重键，只保留窗口内勾选完成的行动项。
  // 同时汇总未完成行动项，供下周建议判断逾期数量。
  const completedByKey = new Map();
  const previousCompletedByKey = new Map();
  const openByKey = new Map();
  const today = formatDateLocal(now.toISOString());
  const taskRows = db
    .prepare(
      `SELECT id, title, analysis_json
        FROM entries
        WHERE agent_id = 'task' AND deleted_at IS NULL AND status = 'ready'
          AND analysis_json IS NOT NULL`
    )
    .all();
  for (const row of taskRows) {
    const analysis = parseJson(row.analysis_json, {});
    for (const raw of Array.isArray(analysis.tasks) ? analysis.tasks : []) {
      const title = truncate(String(raw?.title || '').trim(), 160);
      if (!title) continue;
      const due = normalizeTaskDue(raw?.due);
      if (!raw?.done) {
        const openKey = taskDoneKey(raw);
        if (!openByKey.has(openKey)) openByKey.set(openKey, { entry_id: row.id, title, due });
        continue;
      }
      if (!raw?.done_at) continue;
      const doneAt = String(raw.done_at);
      if (doneAt < previousSince) continue;
      const key = taskDoneKey(raw);
      if (doneAt < since) {
        const previous = previousCompletedByKey.get(key);
        if (!previous || previous < doneAt) previousCompletedByKey.set(key, doneAt);
        continue;
      }
      const existing = completedByKey.get(key);
      if (existing && existing.done_at >= doneAt) continue;
      completedByKey.set(key, {
        entry_id: row.id,
        entry_title: row.title || '',
        title,
        due,
        priority: ['high', 'medium', 'low'].includes(raw?.priority) ? raw.priority : 'medium',
        done_at: doneAt
      });
    }
  }
  const completed = [...completedByKey.values()].sort((a, b) =>
    String(b.done_at).localeCompare(String(a.done_at))
  );
  const tasksOverdue = [...openByKey.values()].filter(
    (item) => item.due && item.due < today
  ).length;

  const ideaRows = db
    .prepare(
      `SELECT id, title, summary, analysis_json, created_at
        FROM entries
        WHERE agent_id = 'idea' AND deleted_at IS NULL
          AND created_at >= ? AND created_at < ?
        ORDER BY created_at DESC`
    )
    .all(previousSince, until);
  const currentIdeaRows = ideaRows.filter((row) => row.created_at >= since);
  const previousIdeaCount = ideaRows.length - currentIdeaRows.length;
  const ideas = currentIdeaRows.map((row) => {
    const analysis = parseJson(row.analysis_json, {});
    const stage = IDEA_STAGE_ORDER.find(([key]) => key === analysis.stage);
    return {
      entry_id: row.id,
      title: truncate(row.title || '未命名想法', 160),
      summary: truncate(String(row.summary || ''), 200),
      stage: stage ? stage[0] : null,
      stage_label: stage ? stage[1] : '',
      created_at: row.created_at
    };
  });

  const cases = db
    .prepare(`${CASE_SELECT} WHERE ca.updated_at >= ? ORDER BY ca.updated_at DESC LIMIT 12`)
    .all(since)
    .map(caseRow);
  const caseCreated = db.prepare('SELECT COUNT(*) AS c FROM cases WHERE created_at >= ?').get(since).c;
  const caseUpdated = db.prepare('SELECT COUNT(*) AS c FROM cases WHERE updated_at >= ?').get(since).c;
  const previousCaseUpdated = db
    .prepare('SELECT COUNT(*) AS c FROM cases WHERE updated_at >= ? AND updated_at < ?')
    .get(previousSince, since).c;
  const notesCount = db
    .prepare('SELECT COUNT(*) AS c FROM case_notes WHERE created_at >= ?')
    .get(since).c;
  const artifactsCount = db
    .prepare('SELECT COUNT(*) AS c FROM case_artifacts WHERE created_at >= ?')
    .get(since).c;

  const entryCount = db
    .prepare('SELECT COUNT(*) AS c FROM entries WHERE deleted_at IS NULL AND created_at >= ?')
    .get(since).c;
  const previousEntryCount = db
    .prepare(
      'SELECT COUNT(*) AS c FROM entries WHERE deleted_at IS NULL AND created_at >= ? AND created_at < ?'
    )
    .get(previousSince, since).c;
  const runCount = db
    .prepare('SELECT COUNT(*) AS c FROM agent_runs WHERE started_at >= ?')
    .get(since).c;
  const failedRuns = db
    .prepare("SELECT COUNT(*) AS c FROM agent_runs WHERE started_at >= ? AND status = 'failed'")
    .get(since).c;

  const trends = getHealthTrends();
  const healthPeriod = windowDays <= 7 ? trends.week : trends.month;
  const healthSummary = healthPeriod.metrics.length
    ? `近 ${healthPeriod.days} 天有 ${healthPeriod.entries} 条健康记录：${healthPeriod.metrics
        .map(healthMetricSummary)
        .join('，')}。`
    : `近 ${healthPeriod.days} 天还没有可统计的健康记录。`;

  const ideaFollowUps = getIdeaFollowUps();
  const staleSince = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const staleCases = db
    .prepare("SELECT COUNT(*) AS c FROM cases WHERE status = 'open' AND updated_at < ?")
    .get(staleSince).c;
  const followups = {
    tasks_overdue: tasksOverdue,
    ideas_actionable: Number(ideaFollowUps.counts?.actionable || 0),
    cases_stale: Number(staleCases)
  };

  return {
    local_only: true,
    days: windowDays,
    since,
    generated_at: now.toISOString(),
    entries: { count: Number(entryCount) },
    tasks: { completed_count: completed.length, items: completed.slice(0, 20) },
    ideas: { count: ideas.length, items: ideas.slice(0, 20) },
    cases: {
      created_count: Number(caseCreated),
      updated_count: Number(caseUpdated),
      notes_count: Number(notesCount),
      artifacts_count: Number(artifactsCount),
      items: cases.map((item) => ({ ...item, is_new: item.created_at >= since }))
    },
    health: {
      days: healthPeriod.days,
      entries: healthPeriod.entries,
      metrics: healthPeriod.metrics,
      summary: healthSummary
    },
    compare: {
      days: windowDays,
      since: previousSince,
      entries: Number(entryCount) - Number(previousEntryCount),
      tasks_completed: completed.length - previousCompletedByKey.size,
      ideas: ideas.length - previousIdeaCount,
      cases_updated: Number(caseUpdated) - Number(previousCaseUpdated)
    },
    followups,
    next_steps: buildReviewNextSteps(followups),
    runs: { count: Number(runCount), failed: Number(failedRuns) }
  };
}

/* Cases */

const CASE_SELECT = `
  SELECT ca.*,
    (SELECT COUNT(*) FROM case_entries ce
      JOIN entries e ON e.id = ce.entry_id
      WHERE ce.case_id = ca.id AND e.deleted_at IS NULL) AS entry_count,
    (SELECT GROUP_CONCAT(DISTINCT e.agent_id) FROM case_entries ce
      JOIN entries e ON e.id = ce.entry_id
      WHERE ce.case_id = ca.id AND e.deleted_at IS NULL) AS agent_ids
  FROM cases ca
`;

function caseRow(row) {
  if (!row) return null;
  const agentIds = row.agent_ids
    ? String(row.agent_ids)
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)
    : [];
  return {
    id: row.id,
    title: row.title,
    question: row.question || '',
    conclusion: row.conclusion || '',
    status: row.status,
    entry_count: Number(row.entry_count || 0),
    agent_ids: agentIds,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

export function listCases({ status = '' } = {}) {
  const db = getDb();
  if (status) {
    return db
      .prepare(`${CASE_SELECT} WHERE ca.status = ? ORDER BY ca.updated_at DESC`)
      .all(String(status))
      .map(caseRow);
  }
  return db.prepare(`${CASE_SELECT} ORDER BY ca.updated_at DESC`).all().map(caseRow);
}

// 全局本地搜索 v0：条目（全部专家）、案例和案例笔记，只读、不调用模型。
export function searchLocal({ q, limit = 20 } = {}) {
  const term = toId(q);
  const max = Math.min(50, Math.max(1, Number(limit) || 20));
  if (!term) {
    return { q: '', entries: [], entries_total: 0, cases: [], case_notes: [] };
  }
  const pattern = likePattern(term);
  const db = getDb();
  const entryResult = listEntries({ q: term, limit: max });
  const cases = db
    .prepare(
      `${CASE_SELECT}
        WHERE lower(ca.title) LIKE lower(?) ESCAPE '\\'
          OR lower(ca.question) LIKE lower(?) ESCAPE '\\'
          OR lower(ca.conclusion) LIKE lower(?) ESCAPE '\\'
        ORDER BY ca.updated_at DESC LIMIT 10`
    )
    .all(pattern, pattern, pattern)
    .map(caseRow);
  const caseNotes = db
    .prepare(
      `SELECT cn.id, cn.case_id, cn.body, cn.created_at, ca.title AS case_title, ca.status AS case_status
        FROM case_notes cn
        JOIN cases ca ON ca.id = cn.case_id
        WHERE lower(cn.body) LIKE lower(?) ESCAPE '\\'
        ORDER BY cn.updated_at DESC, cn.id DESC LIMIT 10`
    )
    .all(pattern);
  return {
    q: term,
    entries: entryResult.items,
    entries_total: entryResult.total,
    cases,
    case_notes: caseNotes
  };
}

export function getCase(id) {
  const db = getDb();
  const row = db.prepare(`${CASE_SELECT} WHERE ca.id = ?`).get(String(id));
  if (!row) return null;
  const rows = db
    .prepare(
      `${entrySelect(false, 'ce.added_at AS case_added_at')} ${ENTRY_FROM}
        JOIN case_entries ce ON ce.entry_id = e.id
        WHERE ce.case_id = ? AND e.deleted_at IS NULL
        ORDER BY ce.added_at DESC`
    )
    .all(String(id));
  const item = {
    ...caseRow(row),
    entries: rows.map((entry) => ({
      ...rowToEntry(entry),
      added_at: entry.case_added_at || entry.updated_at
    })),
    notes: listCaseNotes(id),
    artifact: getLatestCaseArtifact(id)
  };
  return { ...item, progress: buildCaseProgress(item) };
}

export function createCase({ title, question = '' }) {
  const cleanTitle = truncate(String(title || '').trim(), 120);
  if (!cleanTitle) return null;
  const id = randomKey('case');
  const now = nowIso();
  getDb()
    .prepare(
      'INSERT INTO cases (id, title, question, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(id, cleanTitle, truncate(String(question || '').trim(), 500), 'open', now, now);
  return getCase(id);
}

export function updateCase(id, { title, question, conclusion, status } = {}) {
  const db = getDb();
  const current = db.prepare('SELECT * FROM cases WHERE id = ?').get(String(id));
  if (!current) return null;
  const nextTitle = title === undefined ? current.title : truncate(String(title).trim(), 120);
  if (!nextTitle) {
    throw Object.assign(new Error('案例标题不能为空'), { code: 'bad_request' });
  }
  const nextQuestion = question === undefined ? current.question : truncate(String(question).trim(), 500);
  const nextConclusion =
    conclusion === undefined ? current.conclusion || '' : truncate(String(conclusion).trim(), 2000);
  const nextStatus = status === undefined ? current.status : String(status);
  if (!['open', 'archived'].includes(nextStatus)) {
    throw Object.assign(new Error('案例状态无效'), { code: 'bad_request' });
  }
  db.prepare(
    'UPDATE cases SET title = ?, question = ?, conclusion = ?, status = ?, updated_at = ? WHERE id = ?'
  ).run(nextTitle, nextQuestion, nextConclusion, nextStatus, nowIso(), String(id));
  return getCase(id);
}

export function deleteCase(id) {
  const result = getDb().prepare('DELETE FROM cases WHERE id = ?').run(String(id));
  return Number(result.changes) > 0;
}

export function addEntryToCase(caseId, entryId) {
  const db = getDb();
  const item = db.prepare('SELECT id FROM cases WHERE id = ?').get(String(caseId));
  if (!item) return null;
  const entry = getEntry(entryId);
  if (!entry || entry.deleted_at) {
    throw Object.assign(new Error('条目不存在或已删除'), { code: 'entry_not_found' });
  }
  const now = nowIso();
  const result = db
    .prepare('INSERT OR IGNORE INTO case_entries (case_id, entry_id, added_at) VALUES (?, ?, ?)')
    .run(String(caseId), String(entryId), now);
  if (Number(result.changes)) {
    db.prepare('UPDATE cases SET updated_at = ? WHERE id = ?').run(now, String(caseId));
  }
  return getCase(caseId);
}

export function removeEntryFromCase(caseId, entryId) {
  const db = getDb();
  const result = db
    .prepare('DELETE FROM case_entries WHERE case_id = ? AND entry_id = ?')
    .run(String(caseId), String(entryId));
  if (Number(result.changes)) {
    db.prepare('UPDATE cases SET updated_at = ? WHERE id = ?').run(nowIso(), String(caseId));
  }
  return Number(result.changes) > 0;
}

export function listEntryCases(entryId) {
  return getDb()
    .prepare(
      `SELECT ca.id, ca.title, ca.status FROM cases ca
        JOIN case_entries ce ON ce.case_id = ca.id
        WHERE ce.entry_id = ?
        ORDER BY ca.updated_at DESC`
    )
    .all(String(entryId));
}

/* Case notes: user-authored context that stays local and never enters model prompts. */

export function listCaseNotes(caseId) {
  return getDb()
    .prepare('SELECT * FROM case_notes WHERE case_id = ? ORDER BY created_at ASC, id ASC')
    .all(String(caseId));
}

export function addCaseNote(caseId, body, actor = 'user') {
  const text = String(body || '').trim();
  if (!text) {
    const err = new Error('笔记内容不能为空');
    err.code = 'empty_note';
    throw err;
  }
  const db = getDb();
  if (!db.prepare('SELECT id FROM cases WHERE id = ?').get(String(caseId))) return null;
  const now = nowIso();
  const result = db
    .prepare('INSERT INTO case_notes (case_id, body, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(String(caseId), truncate(text, 20000), now, now);
  db.prepare('UPDATE cases SET updated_at = ? WHERE id = ?').run(now, String(caseId));
  recordEvent({
    type: 'case_note',
    actor,
    payload: { case_id: String(caseId), note_id: Number(result.lastInsertRowid) }
  });
  return db.prepare('SELECT * FROM case_notes WHERE id = ?').get(result.lastInsertRowid);
}

export function updateCaseNote(caseId, noteId, body, actor = 'user') {
  const text = String(body || '').trim();
  if (!text) {
    const err = new Error('笔记内容不能为空');
    err.code = 'empty_note';
    throw err;
  }
  const db = getDb();
  const note = db
    .prepare('SELECT * FROM case_notes WHERE id = ? AND case_id = ?')
    .get(Number(noteId), String(caseId));
  if (!note) return null;
  const now = nowIso();
  db.prepare('UPDATE case_notes SET body = ?, updated_at = ? WHERE id = ?').run(
    truncate(text, 20000),
    now,
    Number(noteId)
  );
  db.prepare('UPDATE cases SET updated_at = ? WHERE id = ?').run(now, String(caseId));
  recordEvent({
    type: 'case_note_edit',
    actor,
    payload: { case_id: String(caseId), note_id: Number(noteId) }
  });
  return db.prepare('SELECT * FROM case_notes WHERE id = ?').get(Number(noteId));
}

export function deleteCaseNote(caseId, noteId, actor = 'user') {
  const db = getDb();
  const note = db
    .prepare('SELECT * FROM case_notes WHERE id = ? AND case_id = ?')
    .get(Number(noteId), String(caseId));
  if (!note) return false;
  db.prepare('DELETE FROM case_notes WHERE id = ?').run(Number(noteId));
  db.prepare('UPDATE cases SET updated_at = ? WHERE id = ?').run(nowIso(), String(caseId));
  recordEvent({
    type: 'case_note_delete',
    actor,
    payload: { case_id: String(caseId), note_id: Number(noteId) }
  });
  return true;
}

function caseArtifactRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    case_id: row.case_id,
    kind: row.kind,
    content: parseJson(row.content_json, {}),
    prompt_version: row.prompt_version || '',
    model: row.model || '',
    created_at: row.created_at
  };
}

export function getCaseArtifact(id) {
  const row = getDb().prepare('SELECT * FROM case_artifacts WHERE id = ?').get(String(id));
  return caseArtifactRow(row);
}

export function getLatestCaseArtifact(caseId) {
  const row = getDb()
    .prepare('SELECT * FROM case_artifacts WHERE case_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get(String(caseId));
  return caseArtifactRow(row);
}

export function createCaseArtifact({ caseId, kind = 'brief', content, promptVersion = '', model = '' }) {
  const db = getDb();
  if (!db.prepare('SELECT id FROM cases WHERE id = ?').get(String(caseId))) return null;
  const id = randomKey('artifact');
  db.prepare(
    'INSERT INTO case_artifacts (id, case_id, kind, content_json, prompt_version, model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(
    id,
    String(caseId),
    String(kind),
    JSON.stringify(content || {}),
    String(promptVersion),
    String(model),
    nowIso()
  );
  return getCaseArtifact(id);
}

function parseAgent(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    domain: row.domain,
    description: row.description || '',
    enabled: Boolean(row.enabled),
    scope: parseJson(row.scope_json, {}),
    input_schema: parseJson(row.input_schema_json, {}),
    output_schema: parseJson(row.output_schema_json, {}),
    escalation: parseJson(row.escalation_json, {}),
    prompt_version: row.prompt_version || '',
    sort_order: Number(row.sort_order || 0),
    run_count: Number(row.run_count || 0),
    last_run_at: row.last_run_at || null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

export function listAgents() {
  return getDb()
    .prepare(`
      SELECT a.*,
        (SELECT COUNT(*) FROM agent_runs r WHERE r.agent_id = a.id) AS run_count,
        (SELECT MAX(r.started_at) FROM agent_runs r WHERE r.agent_id = a.id) AS last_run_at
      FROM agents a
      ORDER BY a.sort_order ASC, a.id ASC
    `)
    .all()
    .map(parseAgent);
}

export function getAgent(id) {
  return parseAgent(getDb().prepare('SELECT * FROM agents WHERE id = ?').get(String(id)));
}

function parseAgentRun(row) {
  if (!row) return null;
  return {
    id: row.id,
    entry_id: row.entry_id,
    entry_title: row.entry_title || '',
    agent_id: row.agent_id,
    task: row.task,
    status: row.status,
    input_summary: row.input_summary || '',
    output: parseJson(row.output_json, null),
    error: row.error || null,
    model: row.model || '',
    prompt_version: row.prompt_version || '',
    started_at: row.started_at,
    finished_at: row.finished_at || null,
    duration_ms:
      row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms)
  };
}

export function listAgentRuns(options = {}) {
  const db = getDb();
  const where = [];
  const params = [];
  const entryId = toId(options.entryId);
  if (entryId) {
    where.push('r.entry_id = ?');
    params.push(entryId);
  }
  const agentId = toId(options.agentId);
  if (agentId) {
    where.push('r.agent_id = ?');
    params.push(agentId);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS c FROM agent_runs r ${whereSql}`).get(...params).c;
  const limit = Math.min(100, Math.max(1, Number(options.limit) || 20));
  const offset = Math.max(0, Number(options.offset) || 0);
  const rows = db
    .prepare(`
      SELECT r.*, e.title AS entry_title
      FROM agent_runs r
      LEFT JOIN entries e ON e.id = r.entry_id
      ${whereSql}
      ORDER BY r.started_at DESC, r.rowid DESC
      LIMIT ? OFFSET ?
    `)
    .all(...params, limit, offset);
  return {
    items: rows.map(parseAgentRun),
    total: Number(total || 0),
    limit,
    offset
  };
}

export function getAgentRun(id) {
  const row = getDb()
    .prepare(`
      SELECT r.*, e.title AS entry_title
      FROM agent_runs r
      LEFT JOIN entries e ON e.id = r.entry_id
      WHERE r.id = ?
    `)
    .get(String(id));
  return parseAgentRun(row);
}

export function createAgentRun({
  entryId,
  agentId = 'knowledge',
  task,
  inputSummary = '',
  model = '',
  promptVersion = ''
}) {
  const id = randomKey('run');
  const now = nowIso();
  getDb()
    .prepare(`
      INSERT INTO agent_runs
        (id, entry_id, agent_id, task, status, input_summary, output_json,
         error, model, prompt_version, started_at, finished_at, duration_ms)
      VALUES (?, ?, ?, ?, 'running', ?, NULL, NULL, ?, ?, ?, NULL, NULL)
    `)
    .run(
      id,
      String(entryId),
      String(agentId),
      String(task),
      truncate(inputSummary, 200),
      String(model || ''),
      String(promptVersion || ''),
      now
    );
  return getAgentRun(id);
}

export function finishAgentRun(id, { status = 'done', error = null, output = null, durationMs = null } = {}) {
  const duration =
    durationMs === null || durationMs === undefined ? null : Math.max(0, Math.round(Number(durationMs) || 0));
  getDb()
    .prepare(`
      UPDATE agent_runs
      SET status = ?, error = ?, output_json = ?, duration_ms = ?, finished_at = ?
      WHERE id = ? AND status = 'running'
    `)
    .run(
      String(status),
      error ? truncate(error, 500) : null,
      output === null || output === undefined ? null : JSON.stringify(output),
      duration,
      nowIso(),
      String(id)
    );
  return getAgentRun(id);
}

export function markInterruptedAgentRuns() {
  const result = getDb()
    .prepare(`
      UPDATE agent_runs
      SET status = 'failed', error = ?, finished_at = ?
      WHERE status = 'running'
    `)
    .run('服务重启，运行已中断', nowIso());
  return Number(result.changes || 0);
}

export function createEntryFromCapture(capture, mode = 'full', agentId = 'knowledge') {
  const db = getDb();
  const now = nowIso();
  const title = capture.content.title || firstLine(capture.content.text);
  const processingMode = ['save', 'classify', 'full'].includes(mode) ? mode : 'full';
  const status = processingMode === 'save' ? 'saved' : 'pending';
  db.prepare(`
    INSERT OR IGNORE INTO entries
      (id, agent_id, title, summary, category_l1, category_l2, tags_json, analysis_json,
       status, processing_mode, error, category_source, category_updated_at,
       deleted_at, created_at, updated_at)
    VALUES (?, ?, ?, '', 'inbox', NULL, '[]', NULL, ?, ?, NULL, 'auto', NULL, NULL, ?, ?)
  `).run(capture.id, agentId || 'knowledge', title, status, processingMode, now, now);
}

function firstLine(text) {
  const lines = String(text || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (/^!\[[^\]]*\]\([^)]*\)$/.test(line) || /^```/.test(line) || /^---+$/.test(line)) continue;
    const cleaned = line
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/^#{1,6}\s+/, '')
      .replace(/^>\s?/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/^\d+[.)]\s+/, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .trim();
    if (cleaned) return truncate(cleaned, 120);
  }
  return '';
}

export function setEntryProcessing(id) {
  const result = getDb()
    .prepare("UPDATE entries SET status = 'processing', error = NULL, updated_at = ? WHERE id = ? AND deleted_at IS NULL AND status = 'pending'")
    .run(nowIso(), String(id));
  return Number(result.changes) > 0;
}

export function applyEntryAnalysis(id, analysis, options = {}) {
  const db = getDb();
  const current = db
    .prepare('SELECT e.*, c.title AS capture_title, c.text AS capture_text FROM entries e JOIN captures c ON c.id = e.id WHERE e.id = ?')
    .get(String(id));
  if (!current) throw new Error('条目不存在');
  if (current.deleted_at) return null;

  const l1 = resolveL1(analysis.category_l1);
  const l2 = resolveL2(l1, analysis.category_l2);
  const categoryMode = options.categoryMode || (current.category_source === 'manual' ? 'respect' : 'force');
  let nextL1 = l1;
  let nextL2 = l2;
  if (categoryMode === 'keep') {
    nextL1 = current.category_l1;
    nextL2 = current.category_l2;
  } else if (categoryMode === 'respect' && current.category_source === 'manual') {
    nextL1 = current.category_l1;
    nextL2 = current.category_l2;
  }

  const changed = nextL1 !== current.category_l1 || (nextL2 || null) !== (current.category_l2 || null);
  const manualOverride = changed && current.category_source === 'manual';
  const now = nowIso();
  const title = truncate(analysis.title || current.title || current.capture_title || firstLine(current.capture_text), 160);
  const analysisJson = JSON.stringify({
    key_points: Array.isArray(analysis.key_points) ? analysis.key_points : [],
    content_type: analysis.content_type || 'other',
    language: analysis.language || ''
  });
  const actor = options.actor === 'user' ? 'user' : 'agent';

  tx(() => {
    db.prepare(`
      UPDATE entries SET
        title = ?, summary = ?,
        category_l1 = ?, category_l2 = ?,
        category_source = ?, category_updated_at = ?,
        tags_json = ?, analysis_json = ?,
        status = 'ready', processing_mode = 'full', error = NULL, updated_at = ?
      WHERE id = ?
    `).run(
      title,
      truncate(analysis.summary || '', 800),
      nextL1,
      nextL2,
      changed ? 'auto' : current.category_source,
      changed ? now : current.category_updated_at,
      JSON.stringify(Array.isArray(analysis.tags) ? analysis.tags.slice(0, 8) : []),
      analysisJson,
      now,
      String(id)
    );
    recordEvent({
      entryId: String(id),
      type: 'analyze',
      actor,
      payload: {
        category: { l1: nextL1, l2: nextL2 },
        confidence: options.confidence ?? null,
        reason: options.reason || ''
      },
      batchId: options.batchId || null
    });
    if (changed) {
      recordEvent({
        entryId: String(id),
        type: 'move',
        actor,
        payload: {
          from: { l1: current.category_l1, l2: current.category_l2 },
          to: { l1: nextL1, l2: nextL2 },
          reason: options.reason || '重新分析',
          confidence: options.confidence ?? null,
          manual_override: manualOverride
        },
        batchId: options.batchId || null
      });
    }
  });
  return getEntry(id);
}

// 想法教练不写知识分类，只保存梳理结果；分类字段保持创建时的值。
export function applyIdeaAnalysis(id, result) {
  const db = getDb();
  const current = db
    .prepare('SELECT e.*, c.title AS capture_title, c.text AS capture_text FROM entries e JOIN captures c ON c.id = e.id WHERE e.id = ?')
    .get(String(id));
  if (!current) throw new Error('条目不存在');
  if (current.deleted_at) return null;

  const now = nowIso();
  const previous = parseJson(current.analysis_json, {});
  const followUp =
    previous.follow_up && typeof previous.follow_up === 'object' ? previous.follow_up : null;
  const title = truncate(result.title || current.title || current.capture_title || firstLine(current.capture_text), 160);
  const payload = {
    refined_statement: result.refined_statement || '',
    assumptions: Array.isArray(result.assumptions) ? result.assumptions.slice(0, 8) : [],
    questions: Array.isArray(result.questions) ? result.questions.slice(0, 8) : [],
    next_steps: Array.isArray(result.next_steps) ? result.next_steps.slice(0, 8) : [],
    stage: result.stage || 'seed'
  };
  if (followUp) payload.follow_up = followUp;
  const analysisJson = JSON.stringify(payload);

  tx(() => {
    db.prepare(`
      UPDATE entries SET
        title = ?, summary = ?, tags_json = ?, analysis_json = ?,
        status = 'ready', processing_mode = 'full', error = NULL, updated_at = ?
      WHERE id = ?
    `).run(
      title,
      truncate(result.summary || '', 800),
      JSON.stringify(Array.isArray(result.tags) ? result.tags.slice(0, 8) : []),
      analysisJson,
      now,
      String(id)
    );
    recordEvent({
      entryId: String(id),
      type: 'analyze',
      actor: 'agent',
      payload: { agent_id: 'idea', stage: result.stage || 'seed' }
    });
  });
  return getEntry(id);
}

// 任务回顾只保存提取出的行动项和回顾，不写知识分类。
export function applyTaskAnalysis(id, result) {
  const db = getDb();
  const current = db
    .prepare('SELECT e.*, c.title AS capture_title, c.text AS capture_text FROM entries e JOIN captures c ON c.id = e.id WHERE e.id = ?')
    .get(String(id));
  if (!current) throw new Error('条目不存在');
  if (current.deleted_at) return null;

  const now = nowIso();
  const previous = parseJson(current.analysis_json, {});
  const doneAtByKey = new Map();
  const editedByTitle = new Map();
  for (const task of Array.isArray(previous.tasks) ? previous.tasks : []) {
    if (task?.edited_at) {
      const titleKey = taskTitleKey(task);
      const existing = editedByTitle.get(titleKey);
      if (!existing || String(task.edited_at) > String(existing.edited_at)) {
        editedByTitle.set(titleKey, task);
      }
    }
    if (!task?.done) continue;
    doneAtByKey.set(taskDoneKey(task), task.done_at || now);
  }
  const title = truncate(result.title || current.title || current.capture_title || firstLine(current.capture_text), 160);
  const tasks = (Array.isArray(result.tasks) ? result.tasks : [])
    .slice(0, 10)
    .map((task) => {
      const item = {
        title: truncate(String(task?.title || ''), 160),
        due: truncate(String(task?.due || ''), 40),
        priority: ['high', 'medium', 'low'].includes(task?.priority) ? task.priority : 'medium',
        next_action: truncate(String(task?.next_action || ''), 300)
      };
      const override = editedByTitle.get(taskTitleKey(item));
      if (override) {
        // 用户手动改过截止日期/优先级：重新整理后保留改动和这条行动项的完成状态。
        return {
          ...item,
          due: truncate(String(override.due || ''), 40),
          priority: ['high', 'medium', 'low'].includes(override.priority)
            ? override.priority
            : item.priority,
          edited_at: override.edited_at,
          done: Boolean(override.done),
          done_at: override.done_at || null
        };
      }
      const doneAt = doneAtByKey.get(taskDoneKey(item)) || null;
      return { ...item, done: Boolean(doneAt), done_at: doneAt };
    })
    .filter((task) => task.title);
  const analysisJson = JSON.stringify({
    tasks,
    review_summary: truncate(result.review_summary || '', 800)
  });

  tx(() => {
    db.prepare(`
      UPDATE entries SET
        title = ?, summary = ?, tags_json = ?, analysis_json = ?,
        status = 'ready', processing_mode = 'full', error = NULL, updated_at = ?
      WHERE id = ?
    `).run(
      title,
      truncate(result.summary || '', 800),
      JSON.stringify(Array.isArray(result.tags) ? result.tags.slice(0, 8) : []),
      analysisJson,
      now,
      String(id)
    );
    recordEvent({
      entryId: String(id),
      type: 'analyze',
      actor: 'agent',
      payload: { agent_id: 'task', task_count: tasks.length }
    });
  });
  return getEntry(id);
}

// 任务完成 v0：用户手动勾选行动项，只更新 analysis_json，不调用模型。
export function setTaskDone(id, index, done = true) {
  const entry = getEntry(id);
  if (!entry || entry.deleted_at) return null;
  if (entry.agent_id !== 'task') {
    const err = new Error('只有任务条目可以勾选行动项');
    err.code = 'not_task';
    throw err;
  }
  if (entry.status !== 'ready') {
    const err = new Error('任务正在整理，请稍后再试');
    err.code = 'not_ready';
    throw err;
  }
  const analysis = entry.analysis && typeof entry.analysis === 'object' ? entry.analysis : {};
  const tasks = Array.isArray(analysis.tasks) ? analysis.tasks : [];
  const taskIndex = Number(index);
  if (!Number.isInteger(taskIndex) || taskIndex < 0 || taskIndex >= tasks.length) {
    const err = new Error('行动项不存在');
    err.code = 'bad_task_index';
    throw err;
  }
  const completed = Boolean(done);
  const now = nowIso();
  const nextTasks = tasks.map((task, current) =>
    current === taskIndex ? { ...task, done: completed, done_at: completed ? now : null } : task
  );
  tx(() => {
    getDb()
      .prepare('UPDATE entries SET analysis_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify({ ...analysis, tasks: nextTasks }), now, String(id));
    recordEvent({
      entryId: String(id),
      type: completed ? 'task_done' : 'task_reopen',
      actor: 'user',
      payload: { index: taskIndex, title: truncate(String(tasks[taskIndex]?.title || ''), 160) }
    });
  });
  return getEntry(id);
}

// 任务编辑 v0：用户手动调整行动项的截止日期和优先级，只更新 analysis_json，不调用模型。
export function setTaskUpdate(id, index, { due, priority } = {}) {
  const entry = getEntry(id);
  if (!entry || entry.deleted_at) return null;
  if (entry.agent_id !== 'task') {
    const err = new Error('只有任务条目可以编辑行动项');
    err.code = 'not_task';
    throw err;
  }
  if (entry.status !== 'ready') {
    const err = new Error('任务正在整理，请稍后再试');
    err.code = 'not_ready';
    throw err;
  }
  const analysis = entry.analysis && typeof entry.analysis === 'object' ? entry.analysis : {};
  const tasks = Array.isArray(analysis.tasks) ? analysis.tasks : [];
  const taskIndex = Number(index);
  if (!Number.isInteger(taskIndex) || taskIndex < 0 || taskIndex >= tasks.length) {
    const err = new Error('行动项不存在');
    err.code = 'bad_task_index';
    throw err;
  }
  const next = { ...tasks[taskIndex] };
  let changed = false;
  if (due !== undefined) {
    const raw = String(due ?? '').trim();
    const normalized = normalizeTaskDue(raw);
    if (raw && !normalized) {
      const err = new Error('截止日期格式应为 YYYY-MM-DD');
      err.code = 'bad_due';
      throw err;
    }
    next.due = normalized;
    changed = true;
  }
  if (priority !== undefined) {
    if (!['high', 'medium', 'low'].includes(priority)) {
      const err = new Error('未知的优先级');
      err.code = 'bad_priority';
      throw err;
    }
    next.priority = priority;
    changed = true;
  }
  if (!changed) {
    const err = new Error('没有可保存的修改');
    err.code = 'no_fields';
    throw err;
  }
  const now = nowIso();
  next.edited_at = now;
  const nextTasks = tasks.map((task, current) => (current === taskIndex ? next : task));
  tx(() => {
    getDb()
      .prepare('UPDATE entries SET analysis_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify({ ...analysis, tasks: nextTasks }), now, String(id));
    recordEvent({
      entryId: String(id),
      type: 'task_update',
      actor: 'user',
      payload: {
        index: taskIndex,
        title: truncate(String(next.title || ''), 160),
        due: next.due,
        priority: next.priority
      }
    });
  });
  return getEntry(id);
}

// 健康助手 v0 只保存本地识别出的指标；不覆盖标题，也不写知识分类。
export function applyHealthAnalysis(id, result) {
  const db = getDb();
  const current = db
    .prepare('SELECT e.*, c.title AS capture_title, c.text AS capture_text FROM entries e JOIN captures c ON c.id = e.id WHERE e.id = ?')
    .get(String(id));
  if (!current) throw new Error('条目不存在');
  if (current.deleted_at) return null;

  const now = nowIso();
  const metrics = (Array.isArray(result.metrics) ? result.metrics : [])
    .slice(0, 12)
    .filter((metric) => metric && metric.type && Number.isFinite(Number(metric.value)))
    .map((metric) => ({
      type: String(metric.type),
      label: String(metric.label || metric.type),
      value: Number(metric.value),
      unit: String(metric.unit || '')
    }));
  const tags = metrics.length
    ? [...new Set(['健康', ...metrics.map((metric) => metric.label)])].slice(0, 8)
    : ['健康'];
  const summary = truncate(result.summary || '', 800);
  const title = truncate(current.title || current.capture_title || firstLine(current.capture_text), 160);
  const analysisJson = JSON.stringify({ metrics, local_only: true });

  tx(() => {
    db.prepare(`
      UPDATE entries SET
        title = ?, summary = ?, tags_json = ?, analysis_json = ?,
        status = 'ready', processing_mode = 'full', error = NULL, updated_at = ?
      WHERE id = ?
    `).run(title, summary, JSON.stringify(tags), analysisJson, now, String(id));
    recordEvent({
      entryId: String(id),
      type: 'analyze',
      actor: 'agent',
      payload: { agent_id: 'health', metric_count: metrics.length, local_only: true }
    });
  });
  return getEntry(id);
}

export function applyEntryClassification(id, result) {
  const db = getDb();
  const current = db
    .prepare('SELECT e.*, c.title AS capture_title, c.text AS capture_text FROM entries e JOIN captures c ON c.id = e.id WHERE e.id = ?')
    .get(String(id));
  if (!current) throw new Error('条目不存在');
  if (current.deleted_at) return null;

  const l1 = resolveL1(result.category_l1);
  const l2 = resolveL2(l1, result.category_l2);
  const keepManual = current.category_source === 'manual';
  const nextL1 = keepManual ? current.category_l1 : l1;
  const nextL2 = keepManual ? current.category_l2 : l2;
  const changed = nextL1 !== current.category_l1 || (nextL2 || null) !== (current.category_l2 || null);
  const now = nowIso();
  const title = truncate(result.title || current.title || current.capture_title || firstLine(current.capture_text), 160);
  // Re-running the lightweight mode on an already analyzed entry must not
  // throw away its summary and key points.
  const keepAnalysis = current.status === 'ready' || Boolean(current.summary);
  const existingAnalysis = parseJson(current.analysis_json, {});
  const analysisJson = keepAnalysis
    ? JSON.stringify({
        ...existingAnalysis,
        content_type: result.content_type || existingAnalysis.content_type || '',
        language: result.language || existingAnalysis.language || ''
      })
    : JSON.stringify({
        key_points: [],
        content_type: result.content_type || '',
        language: result.language || ''
      });

  tx(() => {
    db.prepare(`
      UPDATE entries SET
        title = ?, category_l1 = ?, category_l2 = ?, tags_json = ?,
        analysis_json = ?, status = ?, processing_mode = ?,
        category_source = ?, category_updated_at = ?, error = NULL, updated_at = ?
      WHERE id = ?
    `).run(
      title,
      nextL1,
      nextL2,
      JSON.stringify(Array.isArray(result.tags) ? result.tags.slice(0, 8) : []),
      analysisJson,
      keepAnalysis ? 'ready' : 'classified',
      keepAnalysis ? 'full' : 'classify',
      keepManual ? 'manual' : 'auto',
      changed ? now : current.category_updated_at,
      now,
      String(id)
    );
    recordEvent({
      entryId: String(id),
      type: 'classify',
      actor: 'agent',
      payload: { from: { l1: current.category_l1, l2: current.category_l2 }, to: { l1: nextL1, l2: nextL2 } }
    });
  });
  return getEntry(id);
}

export function setEntrySaved(id) {
  getDb()
    .prepare("UPDATE entries SET status = 'saved', processing_mode = 'save', error = NULL, updated_at = ? WHERE id = ?")
    .run(nowIso(), String(id));
}

export function updateEntryMode(id, mode) {
  if (!['save', 'classify', 'full'].includes(mode)) {
    const err = new Error('处理方式必须是 save、classify 或 full');
    err.code = 'bad_mode';
    throw err;
  }
  const entry = getEntry(id);
  if (!entry || entry.deleted_at) {
    const err = new Error('条目不存在或在回收站');
    err.code = 'not_found';
    throw err;
  }
  const status = mode === 'save' ? 'saved' : 'pending';
  getDb()
    .prepare('UPDATE entries SET processing_mode = ?, status = ?, error = NULL, updated_at = ? WHERE id = ?')
    .run(mode, status, nowIso(), String(id));
  return getEntry(id);
}

export function upgradeEntryMode(id, mode) {
  const rank = { save: 0, classify: 1, full: 2 };
  if (!(mode in rank)) return false;
  const entry = getEntry(id);
  if (!entry || entry.deleted_at) return false;
  if (rank[mode] <= rank[entry.processing_mode || 'full']) return false;
  if (!['saved', 'classified', 'failed', 'pending'].includes(entry.status)) return false;
  updateEntryMode(id, mode);
  return true;
}

export function reassignEntry(id, agentId, { actor = 'user' } = {}) {
  const db = getDb();
  const entry = getEntry(id);
  if (!entry) {
    const err = new Error('条目不存在');
    err.code = 'not_found';
    throw err;
  }
  if (entry.deleted_at) {
    const err = new Error('条目在回收站中，无法改派');
    err.code = 'deleted';
    throw err;
  }
  const from = entry.agent_id || 'knowledge';
  const to = String(agentId || '').trim();
  if (from === to) return { entry, changed: false };
  const mode = entry.processing_mode === 'save' ? 'full' : entry.processing_mode || 'full';
  const now = nowIso();
  tx(() => {
    db.prepare(`
      UPDATE entries SET
        agent_id = ?, category_l1 = 'inbox', category_l2 = NULL, category_source = 'auto',
        category_updated_at = NULL, tags_json = '[]', analysis_json = NULL, summary = '',
        status = 'pending', processing_mode = ?, error = NULL, updated_at = ?
      WHERE id = ?
    `).run(to, mode, now, String(id));
    recordEvent({
      entryId: String(id),
      type: 'reassign',
      actor,
      payload: { from, to, mode }
    });
    // 改派后旧专家的问题不再适用。
    rejectPendingEntryQuestions(id);
  });
  return { entry: getEntry(id), changed: true };
}

export function prepareEntryForRetry(id, mode) {
  const entry = getEntry(id);
  if (!entry || entry.deleted_at || entry.status === 'processing') return false;
  if (mode === 'save') return false;
  updateEntryMode(id, mode);
  return true;
}

export function setEntryFailed(id, message) {
  getDb()
    .prepare("UPDATE entries SET status = 'failed', error = ?, updated_at = ? WHERE id = ?")
    .run(truncate(message || '分析失败', 500), nowIso(), String(id));
}

export function retryEntry(id) {
  const result = getDb()
    .prepare("UPDATE entries SET status = 'pending', error = NULL, updated_at = ? WHERE id = ? AND deleted_at IS NULL")
    .run(nowIso(), String(id));
  return Number(result.changes) > 0;
}

export function moveEntry(id, options = {}) {
  const db = getDb();
  const current = db
    .prepare(`${entrySelect(false)} ${ENTRY_FROM} WHERE e.id = ?`)
    .get(String(id));
  if (!current) {
    const err = new Error('条目不存在');
    err.code = 'not_found';
    throw err;
  }
  if (current.deleted_at) {
    const err = new Error('条目已在回收站');
    err.code = 'deleted';
    throw err;
  }

  let l1 = toId(options.category_l1) || current.category_l1;
  let l2 = null;
  if (options.category_l2 !== undefined && options.category_l2 !== null && toId(options.category_l2)) {
    const input = toId(options.category_l2);
    const cat = getCategory(input);
    if (cat && cat.level === 2 && cat.status === 'active') {
      l1 = cat.parent_key;
      l2 = cat.key;
    } else {
      l2 = resolveL2(l1, input);
      if (!l2) {
        const err = new Error('二级分类不存在或不属于该一级分类');
        err.code = 'bad_category';
        throw err;
      }
    }
  } else if (!activeL1(l1)) {
    const err = new Error('一级分类不存在');
    err.code = 'bad_category';
    throw err;
  }

  if (!activeL1(l1)) {
    const err = new Error('一级分类不存在');
    err.code = 'bad_category';
    throw err;
  }

  const actor = options.actor === 'agent' ? 'agent' : 'user';
  const now = nowIso();
  const source = actor === 'user' ? 'manual' : 'auto';
  const from = { l1: current.category_l1, l2: current.category_l2, l1_name: current.l1_name, l2_name: current.l2_name };
  const toCat = getCategory(l1);
  const toL2Cat = l2 ? getCategory(l2) : null;
  const to = { l1, l2, l1_name: toCat ? toCat.name : l1, l2_name: toL2Cat ? toL2Cat.name : null };

  tx(() => {
    db.prepare(`
      UPDATE entries SET category_l1 = ?, category_l2 = ?, category_source = ?,
        category_updated_at = ?, updated_at = ?
      WHERE id = ?
    `).run(l1, l2, source, now, now, String(id));
    recordEvent({
      entryId: String(id),
      type: 'move',
      actor,
      payload: {
        from,
        to,
        reason: options.reason || '',
        confidence: options.confidence ?? null,
        manual_override: current.category_source === 'manual' && actor === 'agent'
      },
      batchId: options.batchId || null
    });
  });
  return getEntry(id);
}

export function softDeleteEntry(id, actor = 'user') {
  const now = nowIso();
  const result = getDb()
    .prepare(`
      UPDATE entries
      SET deleted_at = ?,
        status = CASE WHEN status = 'processing' THEN 'pending' ELSE status END,
        error = CASE WHEN status = 'processing' THEN NULL ELSE error END,
        updated_at = ?
      WHERE id = ? AND deleted_at IS NULL
    `)
    .run(now, now, String(id));
  if (Number(result.changes) > 0) {
    recordEvent({ entryId: String(id), type: 'delete', actor, payload: {} });
  }
  return Number(result.changes) > 0;
}

export function restoreEntry(id, actor = 'user') {
  const now = nowIso();
  const result = getDb()
    .prepare(`
      UPDATE entries
      SET deleted_at = NULL,
        status = CASE WHEN status = 'processing' THEN 'pending' ELSE status END,
        error = CASE WHEN status = 'processing' THEN NULL ELSE error END,
        updated_at = ?
      WHERE id = ? AND deleted_at IS NOT NULL
    `)
    .run(now, String(id));
  if (Number(result.changes) > 0) {
    recordEvent({ entryId: String(id), type: 'restore', actor, payload: {} });
  }
  return Number(result.changes) > 0;
}

export function listNotes(entryId) {
  return getDb()
    .prepare('SELECT * FROM notes WHERE entry_id = ? ORDER BY created_at ASC, id ASC')
    .all(String(entryId));
}

export function addNote(entryId, body, actor = 'user') {
  const text = String(body || '').trim();
  if (!text) {
    const err = new Error('想法内容不能为空');
    err.code = 'empty_note';
    throw err;
  }
  const now = nowIso();
  const result = getDb()
    .prepare('INSERT INTO notes (entry_id, body, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(String(entryId), truncate(text, 20000), now, now);
  recordEvent({ entryId: String(entryId), type: 'note', actor, payload: { note_id: Number(result.lastInsertRowid) } });
  return getDb().prepare('SELECT * FROM notes WHERE id = ?').get(result.lastInsertRowid);
}

export function updateNote(noteId, body, actor = 'user') {
  const text = String(body || '').trim();
  if (!text) {
    const err = new Error('想法内容不能为空');
    err.code = 'empty_note';
    throw err;
  }
  const note = getDb().prepare('SELECT * FROM notes WHERE id = ?').get(Number(noteId));
  if (!note) return null;
  getDb()
    .prepare('UPDATE notes SET body = ?, updated_at = ? WHERE id = ?')
    .run(truncate(text, 20000), nowIso(), Number(noteId));
  recordEvent({ entryId: note.entry_id, type: 'note_edit', actor, payload: { note_id: Number(noteId) } });
  return getDb().prepare('SELECT * FROM notes WHERE id = ?').get(Number(noteId));
}

export function deleteNote(noteId, actor = 'user') {
  const note = getDb().prepare('SELECT * FROM notes WHERE id = ?').get(Number(noteId));
  if (!note) return false;
  getDb().prepare('DELETE FROM notes WHERE id = ?').run(Number(noteId));
  recordEvent({ entryId: note.entry_id, type: 'note_delete', actor, payload: { note_id: Number(noteId) } });
  return true;
}

export function getNote(noteId) {
  return getDb().prepare('SELECT * FROM notes WHERE id = ?').get(Number(noteId)) || null;
}

function captureJsonPath(id, capturedAt) {
  const date = formatDateLocal(capturedAt) || formatDateLocal(nowIso());
  return path.join(capturesDir(), date, `${safeFileId(id)}.json`);
}

/**
 * Record an uploaded image before it is attached to an entry.
 */
export function createUpload({ id, fileName, mime, size }) {
  const db = getDb();
  db.prepare(`
    INSERT INTO uploads (id, entry_id, file_name, mime, size, created_at)
    VALUES (?, NULL, ?, ?, ?, ?)
  `).run(String(id), String(fileName), String(mime), Number(size) || 0, nowIso());
  return { id: String(id), fileName: String(fileName), mime: String(mime), size: Number(size) || 0 };
}

export function attachUploads(entryId, ids = []) {
  const uploadIds = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))];
  if (!uploadIds.length) return 0;
  const db = getDb();
  const placeholders = uploadIds.map(() => '?').join(',');
  const result = db.prepare(`
    UPDATE uploads SET entry_id = ?
    WHERE id IN (${placeholders}) AND (entry_id IS NULL OR entry_id = ?)
  `).run(String(entryId), ...uploadIds, String(entryId));
  return Number(result.changes || 0);
}

export function deleteUploadsForEntry(entryId) {
  const db = getDb();
  const rows = db.prepare('SELECT file_name FROM uploads WHERE entry_id = ?').all(String(entryId));
  db.prepare('DELETE FROM uploads WHERE entry_id = ?').run(String(entryId));
  return rows.map((row) => row.file_name);
}

export function cleanupOrphanUploads(maxAgeMs = 24 * 60 * 60 * 1000) {
  const db = getDb();
  const cutoff = new Date(Date.now() - Math.max(0, Number(maxAgeMs) || 0)).toISOString();
  const rows = db.prepare(`
    SELECT id, file_name FROM uploads
    WHERE entry_id IS NULL AND created_at < ?
  `).all(cutoff);
  if (!rows.length) return 0;
  tx(() => {
    for (const row of rows) db.prepare('DELETE FROM uploads WHERE id = ?').run(row.id);
  });
  let removed = 0;
  for (const row of rows) {
    try {
      fs.rmSync(path.join(uploadsDir(), row.file_name), { force: true });
      removed += 1;
    } catch {
      // 文件已不存在时忽略。
    }
  }
  return removed;
}

/**
 * Permanently delete an entry from the recycle bin.
 * Removes the database rows, the raw capture JSON, uploaded images and every exported Markdown file.
 */
export function purgeEntry(id, { actor = 'user' } = {}) {
  const db = getDb();
  const row = db.prepare(`
    SELECT e.id, e.markdown_path, e.deleted_at, c.captured_at
    FROM entries e JOIN captures c ON c.id = e.id
    WHERE e.id = ?
  `).get(String(id));
  if (!row) return null;
  if (!row.deleted_at) {
    const err = new Error('条目还在知识库中，请先删除到回收站');
    err.code = 'not_in_trash';
    throw err;
  }
  const rawPath = captureJsonPath(row.id, row.captured_at);
  const uploadFiles = db.prepare('SELECT file_name FROM uploads WHERE entry_id = ?').all(String(id)).map((item) => item.file_name);
  const removed = {};
  tx(() => {
    removed.notes = Number(db.prepare('DELETE FROM notes WHERE entry_id = ?').run(String(id)).changes || 0);
    removed.events = Number(db.prepare('DELETE FROM events WHERE entry_id = ?').run(String(id)).changes || 0);
    removed.uploads = Number(db.prepare('DELETE FROM uploads WHERE entry_id = ?').run(String(id)).changes || 0);
    const pendingRoutes = db
      .prepare(
        "SELECT id, payload_json FROM proposals WHERE type IN ('route_choice', 'agent_question') AND status = 'pending'"
      )
      .all()
      .filter((proposal) => parseJson(proposal.payload_json, {}).entry_id === String(id));
    for (const proposal of pendingRoutes) {
      db.prepare("UPDATE proposals SET status = 'rejected', resolved_at = ? WHERE id = ?").run(nowIso(), proposal.id);
    }
    removed.proposals = pendingRoutes.length;
    db.prepare('DELETE FROM entries WHERE id = ?').run(String(id));
    removed.captures = Number(db.prepare('DELETE FROM captures WHERE id = ?').run(String(id)).changes || 0);
  });
  removed.files = 0;
  const files = [
    row.markdown_path,
    rawPath,
    ...uploadFiles.map((fileName) => path.join(uploadsDir(), fileName))
  ];
  for (const file of files) {
    if (!file) continue;
    try {
      if (!fs.existsSync(file)) continue;
      fs.rmSync(file, { force: true });
      removed.files += 1;
    } catch {
      // 文件已不存在时忽略，数据库记录已经清理。
    }
  }
  return { ok: true, id: String(id), actor, removed };
}

export function getActivity({ year = null, days = 365 } = {}) {
  const db = getDb();
  const today = new Date();
  let start;
  let end;
  let scopeYear = null;
  const parsedYear = Number(year);
  if (Number.isInteger(parsedYear) && parsedYear >= 2000 && parsedYear <= 2100) {
    scopeYear = parsedYear;
    start = `${parsedYear}-01-01`;
    end = `${parsedYear}-12-31`;
  } else {
    const span = Math.min(3660, Math.max(1, Number(days) || 365));
    const from = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (span - 1));
    start = formatDateLocal(from.toISOString());
    end = formatDateLocal(today.toISOString());
  }

  const map = new Map();
  const ensure = (date) => {
    if (!map.has(date)) {
      map.set(date, { date, added: 0, notes: 0, moves: 0, weekly: 0, analyzed: 0 });
    }
    return map.get(date);
  };
  const collect = (rows, key) => {
    for (const row of rows) {
      if (!row.d) continue;
      ensure(row.d)[key] = Number(row.c || 0);
    }
  };

  collect(
    db.prepare(`
      SELECT date(received_at, 'localtime') AS d, COUNT(*) AS c
      FROM captures
      WHERE date(received_at, 'localtime') BETWEEN ? AND ?
      GROUP BY d
    `).all(start, end),
    'added'
  );
  collect(
    db.prepare(`
      SELECT date(created_at, 'localtime') AS d, COUNT(*) AS c
      FROM notes
      WHERE date(created_at, 'localtime') BETWEEN ? AND ?
      GROUP BY d
    `).all(start, end),
    'notes'
  );
  collect(
    db.prepare(`
      SELECT date(created_at, 'localtime') AS d, COUNT(*) AS c
      FROM events
      WHERE type = 'move' AND actor = 'user'
        AND date(created_at, 'localtime') BETWEEN ? AND ?
      GROUP BY d
    `).all(start, end),
    'moves'
  );
  collect(
    db.prepare(`
      SELECT date(finished_at, 'localtime') AS d, COUNT(*) AS c
      FROM weekly_runs
      WHERE status = 'completed' AND finished_at IS NOT NULL
        AND date(finished_at, 'localtime') BETWEEN ? AND ?
      GROUP BY d
    `).all(start, end),
    'weekly'
  );
  collect(
    db.prepare(`
      SELECT date(created_at, 'localtime') AS d, COUNT(*) AS c
      FROM events
      WHERE type = 'analyze'
        AND date(created_at, 'localtime') BETWEEN ? AND ?
      GROUP BY d
    `).all(start, end),
    'analyzed'
  );

  const list = [...map.values()]
    .map((item) => ({ ...item, total: item.added + item.notes + item.moves + item.weekly }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const totals = list.reduce(
    (sum, item) => {
      sum.added += item.added;
      sum.notes += item.notes;
      sum.moves += item.moves;
      sum.weekly += item.weekly;
      sum.analyzed += item.analyzed;
      sum.total += item.total;
      return sum;
    },
    { added: 0, notes: 0, moves: 0, weekly: 0, analyzed: 0, total: 0 }
  );
  const yearRows = db.prepare(`
    SELECT DISTINCT y FROM (
      SELECT strftime('%Y', received_at, 'localtime') AS y FROM captures
      UNION ALL
      SELECT strftime('%Y', created_at, 'localtime') AS y FROM notes
      UNION ALL
      SELECT strftime('%Y', created_at, 'localtime') AS y FROM events
      UNION ALL
      SELECT strftime('%Y', finished_at, 'localtime') AS y
      FROM weekly_runs WHERE finished_at IS NOT NULL
    )
    WHERE y IS NOT NULL
    ORDER BY y DESC
  `).all();
  const years = [
    ...new Set(
      yearRows
        .map((row) => Number(row.y))
        .filter((value) => Number.isInteger(value) && value >= 2000 && value <= 2100)
    )
  ];
  const currentYear = today.getFullYear();
  if (!years.includes(currentYear)) years.unshift(currentYear);

  return {
    start,
    end,
    year: scopeYear,
    years,
    days: list.filter((item) => item.total > 0 || item.analyzed > 0),
    totals,
    activeDays: list.filter((item) => item.total > 0).length
  };
}

export function buildCategoryTree(options = {}) {
  const db = getDb();
  const includeArchived = Boolean(options.includeArchived);
  const includeProposed = Boolean(options.includeProposed);
  const statuses = ["'active'"];
  if (includeArchived) statuses.push("'archived'");
  if (includeProposed) statuses.push("'proposed'");
  const rows = db
    .prepare(`SELECT * FROM categories WHERE status IN (${statuses.join(',')}) ORDER BY level ASC, sort_order ASC, name ASC`)
    .all();
  const countRows = db
    .prepare("SELECT category_l1, category_l2, COUNT(*) AS c FROM entries WHERE deleted_at IS NULL AND agent_id = 'knowledge' GROUP BY category_l1, category_l2")
    .all();
  const l1Total = new Map();
  const l2Count = new Map();
  for (const row of countRows) {
    l1Total.set(row.category_l1, (l1Total.get(row.category_l1) || 0) + Number(row.c));
    if (row.category_l2) l2Count.set(row.category_l2, (l2Count.get(row.category_l2) || 0) + Number(row.c));
  }

  const l1Rows = rows.filter((r) => r.level === 1);
  const l2Rows = rows.filter((r) => r.level === 2);
  const children = new Map();
  for (const row of l2Rows) {
    if (!children.has(row.parent_key)) children.set(row.parent_key, []);
    children.get(row.parent_key).push({
      ...row,
      count: l2Count.get(row.key) || 0
    });
  }
  return l1Rows.map((row) => ({
    ...row,
    count: l1Total.get(row.key) || 0,
    children: children.get(row.key) || []
  }));
}

export function listAllCategories(options = {}) {
  const statuses = options.statuses || ['active', 'archived', 'proposed'];
  const placeholders = statuses.map(() => '?').join(',');
  return getDb()
    .prepare(`SELECT * FROM categories WHERE status IN (${placeholders}) ORDER BY level, sort_order, name`)
    .all(...statuses);
}

function duplicateCategoryName(level, parentKey, name, excludeKey = null) {
  const db = getDb();
  const row = db
    .prepare(`
      SELECT key FROM categories
      WHERE level = ? AND IFNULL(parent_key, '') = IFNULL(?, '')
        AND lower(name) = lower(?) AND status != 'archived' AND key != ?
    `)
    .get(Number(level), parentKey || null, String(name).trim(), excludeKey || '');
  return Boolean(row);
}

export function createCategory({ level, parentKey = null, name, description = '', createdBy = 'user', status = 'active', key = null, fixed = false, batchId = null }) {
  const db = getDb();
  const lvl = Number(level);
  const cleanName = String(name || '').trim();
  if (lvl !== 1 && lvl !== 2) {
    const err = new Error('分类层级必须是 1 或 2');
    err.code = 'bad_category';
    throw err;
  }
  if (!cleanName || cleanName.length > 40) {
    const err = new Error('分类名称应为 1-40 个字符');
    err.code = 'bad_category';
    throw err;
  }
  if (lvl === 2) {
    if (!parentKey || !activeL1(parentKey)) {
      const err = new Error('二级分类必须挂在一个启用的一级分类下');
      err.code = 'bad_category';
      throw err;
    }
  } else if (parentKey) {
    const err = new Error('一级分类不能有父分类');
    err.code = 'bad_category';
    throw err;
  }
  if (duplicateCategoryName(lvl, parentKey, cleanName)) {
    const err = new Error('同级下已有同名分类');
    err.code = 'duplicate_category';
    throw err;
  }
  const categoryKey = key || randomKey(lvl === 1 ? 'l1' : 'l2');
  const now = nowIso();
  const sortRow = db
    .prepare('SELECT MAX(sort_order) AS m FROM categories WHERE level = ? AND IFNULL(parent_key, \'\') = IFNULL(?, \'\')')
    .get(lvl, parentKey || null);
  db.prepare(`
    INSERT INTO categories
      (key, level, parent_key, name, description, status, created_by, fixed, sort_order, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    categoryKey,
    lvl,
    lvl === 2 ? parentKey : null,
    cleanName,
    String(description || ''),
    status,
    createdBy,
    fixed ? 1 : 0,
    Number(sortRow.m || 0) + 1,
    now,
    now
  );
  recordEvent({
    categoryKey,
    type: 'category_create',
    actor: createdBy,
    payload: { name: cleanName, level: lvl, fixed: Boolean(fixed) },
    batchId
  });
  return getCategory(categoryKey);
}

export function renameCategory(key, name, description, { actor = 'user', batchId = null } = {}) {
  const db = getDb();
  const category = getCategory(key);
  if (!category || category.status === 'archived') {
    const err = new Error('分类不存在');
    err.code = 'bad_category';
    throw err;
  }
  const cleanName = String(name || '').trim();
  if (!cleanName || cleanName.length > 40) {
    const err = new Error('分类名称应为 1-40 个字符');
    err.code = 'bad_category';
    throw err;
  }
  if (actor === 'agent' && category.fixed) {
    const err = new Error('固定分类只能由用户修改');
    err.code = 'fixed_category';
    throw err;
  }
  if (duplicateCategoryName(category.level, category.parent_key, cleanName, key)) {
    const err = new Error('同级下已有同名分类');
    err.code = 'duplicate_category';
    throw err;
  }
  db.prepare('UPDATE categories SET name = ?, description = ?, updated_at = ? WHERE key = ?')
    .run(cleanName, description !== undefined ? String(description) : category.description, nowIso(), String(key));
  recordEvent({
    categoryKey: key,
    type: 'category_rename',
    actor,
    payload: { from: category.name, to: cleanName, level: category.level },
    batchId
  });
  return getCategory(key);
}

export function setCategoryFixed(key, fixed, actor = 'user') {
  const category = getCategory(key);
  if (!category) {
    const err = new Error('分类不存在');
    err.code = 'bad_category';
    throw err;
  }
  if (category.key === 'inbox' && !fixed) {
    const err = new Error('「待归类」必须保持固定');
    err.code = 'fixed_category';
    throw err;
  }
  const next = fixed ? 1 : 0;
  getDb().prepare('UPDATE categories SET fixed = ?, updated_at = ? WHERE key = ?')
    .run(next, nowIso(), String(key));
  recordEvent({
    categoryKey: key,
    type: 'category_fixed',
    actor,
    payload: { fixed: Boolean(next), name: category.name, level: category.level }
  });
  return getCategory(key);
}

export function moveEntryToCategory(entryId, options) {
  return moveEntry(entryId, options);
}

export function archiveCategory(key, { targetKey = null, actor = 'agent', batchId = null } = {}) {
  const db = getDb();
  const category = getCategory(key);
  if (!category || category.status === 'archived') {
    const err = new Error('分类不存在或已归档');
    err.code = 'bad_category';
    throw err;
  }
  if (category.key === 'inbox') {
    const err = new Error('「待归类」是兜底分类，不能归档');
    err.code = 'fixed_category';
    throw err;
  }
  if (actor === 'agent' && category.fixed) {
    const err = new Error('固定分类只能由用户归档');
    err.code = 'fixed_category';
    throw err;
  }
  const now = nowIso();
  let target = null;
  if (category.level === 2) {
    if (targetKey) {
      const targetCat = getCategory(targetKey);
      if (!targetCat || targetCat.level !== 2 || targetCat.status !== 'active' || targetCat.parent_key !== category.parent_key) {
        const err = new Error('目标二级分类必须与当前分类同级且启用');
        err.code = 'bad_category';
        throw err;
      }
      if (targetCat.key === category.key) {
        const err = new Error('不能把二级分类归档到自身');
        err.code = 'bad_category';
        throw err;
      }
      target = { l1: targetCat.parent_key, l2: targetCat.key };
    } else {
      target = { l1: category.parent_key, l2: null };
    }
  } else {
    const targetCat = targetKey ? activeL1(targetKey) : null;
    if (!targetCat || targetCat.key === key) {
      const err = new Error('归档一级分类需要指定另一个启用的一级分类作为迁移目标');
      err.code = 'bad_category';
      throw err;
    }
    target = { l1: targetCat.key, l2: null };
  }

  const moves = category.level === 2
    ? db.prepare('SELECT id FROM entries WHERE category_l2 = ? AND deleted_at IS NULL').all(String(key))
    : db.prepare('SELECT id FROM entries WHERE category_l1 = ? AND deleted_at IS NULL').all(String(key));
  const childKeys = category.level === 1
    ? db.prepare("SELECT key FROM categories WHERE parent_key = ? AND status = 'active'").all(String(key)).map((row) => row.key)
    : [];
  const manualOverrides = [];

  tx(() => {
    for (const row of moves) {
      const before = db.prepare('SELECT * FROM entries WHERE id = ?').get(row.id);
      const manualOverride = actor === 'agent' && before.category_source === 'manual';
      const beforeL1 = getCategory(before.category_l1);
      const beforeL2 = before.category_l2 ? getCategory(before.category_l2) : null;
      db.prepare(`
        UPDATE entries SET category_l1 = ?, category_l2 = ?, category_source = 'auto',
          category_updated_at = ?, updated_at = ? WHERE id = ?
      `).run(target.l1, target.l2, now, now, row.id);
      recordEvent({
        entryId: row.id,
        type: 'move',
        actor,
        payload: {
          from: { l1: before.category_l1, l2: before.category_l2 },
          to: target,
          reason: '分类归档迁移',
          manual_override: manualOverride
        },
        batchId
      });
      if (manualOverride) {
        manualOverrides.push({
          entry_id: row.id,
          title: before.title || row.id,
          from: {
            l1: before.category_l1,
            l2: before.category_l2,
            l1_name: beforeL1?.name || before.category_l1,
            l2_name: beforeL2?.name || before.category_l2
          },
          to: {
            l1: target.l1,
            l2: target.l2,
            l1_name: getCategory(target.l1)?.name || target.l1,
            l2_name: target.l2 ? getCategory(target.l2)?.name || target.l2 : null
          },
          reason: '分类归档迁移',
          manual_override: true
        });
      }
    }
    if (category.level === 1) {
      db.prepare("UPDATE categories SET status = 'archived', updated_at = ? WHERE parent_key = ? AND status = 'active'")
        .run(now, String(key));
    }
    db.prepare("UPDATE categories SET status = 'archived', updated_at = ? WHERE key = ?").run(now, String(key));
    recordEvent({
      categoryKey: key,
      type: 'category_archive',
      actor,
      payload: { name: category.name, level: category.level, target, moved: moves.length, children: childKeys },
      batchId
    });
  });
  return { moved: moves.length, target, manual_overrides: manualOverrides };
}

export function mergeCategories(fromKey, intoKey, { actor = 'agent', batchId = null } = {}) {
  const db = getDb();
  const from = getCategory(fromKey);
  const into = getCategory(intoKey);
  if (!from || !into || from.status === 'archived' || into.status === 'archived') {
    const err = new Error('要合并的分类不存在或已归档');
    err.code = 'bad_category';
    throw err;
  }
  if (from.level !== into.level) {
    const err = new Error('只能合并同一层级的分类');
    err.code = 'bad_category';
    throw err;
  }
  if (String(from.key) === String(into.key)) {
    const err = new Error('不能把分类合并到自身');
    err.code = 'bad_category';
    throw err;
  }
  if (from.level === 2 && from.parent_key !== into.parent_key) {
    const err = new Error('只能合并同一一级分类下的二级分类');
    err.code = 'bad_category';
    throw err;
  }
  return archiveCategory(fromKey, {
    targetKey: intoKey,
    actor,
    batchId
  });
}

export function recordEvent({ entryId = null, categoryKey = null, type, actor = 'system', payload = null, batchId = null }) {
  getDb().prepare(`
    INSERT INTO events (entry_id, category_key, type, actor, payload_json, batch_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    entryId ? String(entryId) : null,
    categoryKey ? String(categoryKey) : null,
    String(type),
    String(actor),
    payload === null ? null : JSON.stringify(payload),
    batchId ? String(batchId) : null,
    nowIso()
  );
}

export function listEventsByBatch(batchId) {
  return getDb()
    .prepare('SELECT * FROM events WHERE batch_id = ? ORDER BY id ASC')
    .all(String(batchId))
    .map((row) => ({ ...row, payload: parseJson(row.payload_json, {}) }));
}

export function listRecentEvents(limit = 50) {
  return getDb()
    .prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?')
    .all(Math.min(500, Math.max(1, Number(limit) || 50)))
    .map((row) => ({ ...row, payload: parseJson(row.payload_json, {}) }));
}

export function upsertCategorySummary({ categoryKey, contentMd, entryCount, runId = null }) {
  getDb().prepare(`
    INSERT INTO category_summaries (category_key, content_md, entry_count, generated_at, run_id)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(category_key) DO UPDATE SET
      content_md = excluded.content_md,
      entry_count = excluded.entry_count,
      generated_at = excluded.generated_at,
      run_id = excluded.run_id
  `).run(String(categoryKey), String(contentMd), Number(entryCount), nowIso(), runId);
}

export function getCategorySummary(categoryKey) {
  if (!categoryKey) return null;
  const row = getDb().prepare('SELECT * FROM category_summaries WHERE category_key = ?').get(String(categoryKey));
  return row ? { ...row, content_md: row.content_md } : null;
}

export function getCategorySummaries() {
  return getDb().prepare(`
    SELECT s.*, c.name AS category_name
    FROM category_summaries s
    LEFT JOIN categories c ON c.key = s.category_key
    ORDER BY s.generated_at DESC
  `).all();
}

export function getAllEntriesForWeekly() {
  return getDb().prepare(`
    SELECT e.id, e.title, e.summary, e.category_l1, e.category_l2,
      e.tags_json, e.analysis_json, e.category_source, e.status, e.processing_mode,
      c.source_type, c.source_url, c.author_name, c.author_handle,
      c.published_at, c.captured_at, c.language, c.title AS capture_title,
      c.text, c.truncated, c.links_json, c.quoted_json, c.media_json, c.thread_json
    FROM entries e JOIN captures c ON c.id = e.id
    WHERE e.deleted_at IS NULL AND e.agent_id = 'knowledge'
    ORDER BY COALESCE(c.published_at, c.captured_at) DESC
  `).all().map((row) => ({
    ...row,
    tags: parseJson(row.tags_json, []),
    analysis: parseJson(row.analysis_json, {}),
    links: parseJson(row.links_json, []),
    quoted: parseJson(row.quoted_json, null),
    media: parseJson(row.media_json, []),
    thread: parseJson(row.thread_json, null)
  }));
}

export function getEntriesForCategory(l1Key, limit = 80) {
  return getDb().prepare(`
    SELECT e.id, e.title, e.summary, e.category_l1, e.category_l2,
      e.tags_json, e.analysis_json, e.category_source, e.status,
      c.source_type, c.source_url, c.author_name, c.author_handle,
      c.published_at, c.captured_at
    FROM entries e JOIN captures c ON c.id = e.id
    WHERE e.deleted_at IS NULL AND e.agent_id = 'knowledge' AND e.category_l1 = ?
    ORDER BY COALESCE(c.published_at, c.captured_at) DESC
    LIMIT ?
  `).all(String(l1Key), Math.min(500, Math.max(1, Number(limit) || 80))).map((row) => ({
    ...row,
    tags: parseJson(row.tags_json, []),
    analysis: parseJson(row.analysis_json, {})
  }));
}

export function getNotesForEntries(entryIds) {
  if (!entryIds.length) return new Map();
  const db = getDb();
  const map = new Map();
  for (let i = 0; i < entryIds.length; i += 400) {
    const chunk = entryIds.slice(i, i + 400);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT * FROM notes WHERE entry_id IN (${placeholders}) ORDER BY created_at ASC`)
      .all(...chunk);
    for (const row of rows) {
      if (!map.has(row.entry_id)) map.set(row.entry_id, []);
      map.get(row.entry_id).push(row);
    }
  }
  return map;
}

export function createWeeklyRun({ id, weekKey, trigger, phase = 'scan', status = 'running' }) {
  const now = nowIso();
  getDb().prepare(`
    INSERT INTO weekly_runs
      (id, week_key, trigger, status, phase, progress_json, state_json,
       changes_json, proposals_json, report_md, error, cancel_requested,
       started_at, updated_at, finished_at)
    VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, 0, ?, ?, NULL)
  `).run(String(id), String(weekKey), String(trigger), String(status), String(phase), now, now);
  return getWeeklyRun(id);
}

const RUN_FIELDS = new Set([
  'status', 'phase', 'progress_json', 'state_json', 'changes_json',
  'proposals_json', 'report_md', 'error', 'cancel_requested', 'finished_at'
]);

export function updateWeeklyRun(id, fields) {
  const sets = [];
  const params = [];
  for (const [key, value] of Object.entries(fields)) {
    if (!RUN_FIELDS.has(key)) continue;
    sets.push(`${key} = ?`);
    params.push(value);
  }
  if (!sets.length) return;
  sets.push('updated_at = ?');
  params.push(nowIso(), String(id));
  getDb().prepare(`UPDATE weekly_runs SET ${sets.join(', ')} WHERE id = ?`).run(...params);
}

function parseRun(row) {
  if (!row) return null;
  return {
    ...row,
    progress: parseJson(row.progress_json, {}),
    state: parseJson(row.state_json, {}),
    changes: parseJson(row.changes_json, {}),
    proposals: parseJson(row.proposals_json, []),
    cancel_requested: Boolean(row.cancel_requested)
  };
}

export function getWeeklyRun(id) {
  return parseRun(getDb().prepare('SELECT * FROM weekly_runs WHERE id = ?').get(String(id)));
}

export function listWeeklyRuns(limit = 20) {
  return getDb()
    .prepare('SELECT * FROM weekly_runs ORDER BY started_at DESC LIMIT ?')
    .all(Math.min(100, Math.max(1, Number(limit) || 20)))
    .map(parseRun);
}

export function getLatestWeeklyRun() {
  return parseRun(getDb().prepare('SELECT * FROM weekly_runs ORDER BY started_at DESC LIMIT 1').get());
}

export function markInterruptedWeeklyRuns() {
  const result = getDb().prepare(`
    UPDATE weekly_runs
    SET status = 'interrupted', error = ?, updated_at = ?
    WHERE status = 'running'
  `).run('服务重启，任务已中断；可在周报中恢复', nowIso());
  return Number(result.changes || 0);
}

export function getActiveWeeklyRun() {
  return parseRun(
    getDb().prepare("SELECT * FROM weekly_runs WHERE status IN ('running', 'interrupted') ORDER BY started_at DESC LIMIT 1").get()
  );
}

export function hasWeeklyAutoRun(weekKey) {
  return Boolean(
    getDb().prepare("SELECT id FROM weekly_runs WHERE week_key = ? AND trigger = 'auto' LIMIT 1").get(String(weekKey))
  );
}

export function hasWeeklyRun(weekKey) {
  return Boolean(
    getDb().prepare('SELECT id FROM weekly_runs WHERE week_key = ? LIMIT 1').get(String(weekKey))
  );
}

export function requestWeeklyCancel(id) {
  getDb().prepare('UPDATE weekly_runs SET cancel_requested = 1, updated_at = ? WHERE id = ?').run(nowIso(), String(id));
  return getWeeklyRun(id);
}

export function createProposal({ id, runId = null, type, payload, status = 'pending' }) {
  getDb().prepare(`
    INSERT INTO proposals (id, run_id, type, payload_json, status, created_at, resolved_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL)
  `).run(String(id), runId ? String(runId) : null, String(type), JSON.stringify(payload), String(status), nowIso());
  return getProposal(id);
}

export function getProposal(id) {
  const row = getDb().prepare('SELECT * FROM proposals WHERE id = ?').get(String(id));
  return row
    ? { ...row, payload: parseJson(row.payload_json, {}), resolution: parseJson(row.resolution_json, null) }
    : null;
}

export function listProposals({ status = null } = {}) {
  const db = getDb();
  const rows = status
    ? db.prepare('SELECT * FROM proposals WHERE status = ? ORDER BY created_at DESC').all(String(status))
    : db.prepare('SELECT * FROM proposals ORDER BY created_at DESC LIMIT 200').all();
  return rows.map((row) => ({
    ...row,
    payload: parseJson(row.payload_json, {}),
    resolution: parseJson(row.resolution_json, null)
  }));
}

export function resolveProposal(id, status, resolution = null) {
  const now = nowIso();
  if (resolution === null) {
    getDb()
      .prepare('UPDATE proposals SET status = ?, resolved_at = ? WHERE id = ?')
      .run(String(status), now, String(id));
  } else {
    getDb()
      .prepare('UPDATE proposals SET status = ?, resolution_json = ?, resolved_at = ? WHERE id = ?')
      .run(String(status), JSON.stringify(resolution), now, String(id));
  }
  return getProposal(id);
}

// 同一专家重新整理后，旧的待回答问题就过期了。
export function rejectPendingEntryQuestions(entryId) {
  const db = getDb();
  const rows = db
    .prepare("SELECT id, payload_json FROM proposals WHERE type = 'agent_question' AND status = 'pending'")
    .all()
    .filter((row) => parseJson(row.payload_json, {}).entry_id === String(entryId));
  for (const row of rows) {
    db.prepare("UPDATE proposals SET status = 'rejected', resolved_at = ? WHERE id = ?").run(nowIso(), row.id);
  }
  return rows.length;
}

export function listEntryQuestionAnswers(entryId, agentId = null) {
  return getDb()
    .prepare(
      "SELECT * FROM proposals WHERE type = 'agent_question' AND status = 'approved' AND resolution_json IS NOT NULL ORDER BY resolved_at ASC, created_at ASC"
    )
    .all()
    .map((row) => ({
      payload: parseJson(row.payload_json, {}),
      resolution: parseJson(row.resolution_json, {})
    }))
    .filter(
      (row) =>
        row.payload.entry_id === String(entryId) &&
        (!agentId || row.payload.agent_id === agentId) &&
        row.resolution?.answer
    )
    .map((row) => ({ question: row.payload.question, answer: row.resolution.answer }));
}

export function resetStaleProcessing() {
  getDb()
    .prepare("UPDATE entries SET status = 'pending', error = NULL, updated_at = ? WHERE status = 'processing'")
    .run(nowIso());
}

export function getWeeklyStats(startIso, endIso) {
  const db = getDb();
  const newCount = db
    .prepare('SELECT COUNT(*) AS c FROM captures WHERE captured_at >= ? AND captured_at < ?')
    .get(startIso, endIso).c;
  const newByType = db
    .prepare('SELECT source_type, COUNT(*) AS c FROM captures WHERE captured_at >= ? AND captured_at < ? GROUP BY source_type')
    .all(startIso, endIso);
  return {
    newCount: Number(newCount),
    newByType: Object.fromEntries(newByType.map((r) => [r.source_type, Number(r.c)]))
  };
}
