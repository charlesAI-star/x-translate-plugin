import { truncate } from './util.js';

// 案例推进建议 v0：本地汇总案例状态、最近变化和下一步提示，不调用模型、不写数据库。
export function buildCaseProgress(item, { now = new Date(), staleDays = 7 } = {}) {
  const entries = Array.isArray(item?.entries) ? item.entries : [];
  const notes = Array.isArray(item?.notes) ? item.notes : [];
  const artifact = item?.artifact || null;
  const content = artifact?.content || {};
  const nextSteps = Array.isArray(content.next_steps) ? content.next_steps : [];
  const openQuestions = Array.isArray(content.open_questions) ? content.open_questions : [];
  const entryIds = new Set(entries.map((entry) => entry.id));
  const convertedId = (kind, index) => `${item?.id}:artifact:${artifact?.id}:${kind}:${index}`;
  const pendingNextSteps = artifact
    ? nextSteps.filter((_, index) => !entryIds.has(convertedId('next_step', index))).length
    : 0;
  const pendingOpenQuestions = artifact
    ? openQuestions.filter((_, index) => !entryIds.has(convertedId('open_question', index))).length
    : 0;
  const updatedAt = item?.updated_at || item?.created_at || now.toISOString();
  const updatedTime = new Date(updatedAt).getTime();
  const ageDays = Number.isFinite(updatedTime)
    ? Math.max(0, Math.floor((now.getTime() - updatedTime) / (24 * 60 * 60 * 1000)))
    : 0;
  const archived = item?.status === 'archived';
  const stale = !archived && ageDays >= staleDays;
  const hasNonHealthEntries = entries.some((entry) => entry.agent_id !== 'health');

  const suggestions = [];
  if (archived) {
    suggestions.push({ key: 'archived', text: '案例已归档，需要时可以在页面顶部恢复。' });
  } else {
    if (!entries.length) {
      suggestions.push({ key: 'add_entries', text: '案例还没有内容，先添加一条。' });
    }
    if (!item?.conclusion) {
      suggestions.push({ key: 'add_conclusion', text: '还没有写案例结论，可以先记录当前判断。' });
    }
    if (hasNonHealthEntries && !artifact) {
      suggestions.push({ key: 'generate_artifact', text: '还没有专家纪要，可以让专家综合一次。' });
    }
    if (pendingNextSteps || pendingOpenQuestions) {
      const parts = [];
      if (pendingNextSteps) parts.push(`${pendingNextSteps} 条下一步`);
      if (pendingOpenQuestions) parts.push(`${pendingOpenQuestions} 条开放问题`);
      suggestions.push({ key: 'convert_artifact', text: `纪要里还有 ${parts.join('、')}没有转成条目。` });
    }
    if (stale) {
      suggestions.push({ key: 'stale', text: `案例已经 ${ageDays} 天没有更新，考虑推进或归档。` });
    }
    if (!suggestions.length) {
      suggestions.push({ key: 'ok', text: '案例进展正常，保持当前节奏即可。' });
    }
  }

  const recent = [];
  for (const note of notes.slice(-3)) {
    recent.push({
      kind: 'note',
      title: truncate(String(note.body || '').trim(), 80) || '案例笔记',
      at: note.created_at
    });
  }
  if (artifact?.created_at) {
    recent.push({ kind: 'artifact', title: '专家纪要已生成', at: artifact.created_at });
  }
  for (const entry of entries.slice(0, 5)) {
    recent.push({
      kind: 'entry',
      id: entry.id,
      title: entry.title || '未命名内容',
      at: entry.added_at || entry.updated_at
    });
  }
  recent.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));

  return {
    local_only: true,
    age_days: ageDays,
    stale,
    counts: {
      entries: entries.length,
      notes: notes.length,
      has_artifact: Boolean(artifact),
      pending_next_steps: pendingNextSteps,
      pending_open_questions: pendingOpenQuestions
    },
    suggestions: suggestions.slice(0, 4),
    recent: recent.slice(0, 5)
  };
}
