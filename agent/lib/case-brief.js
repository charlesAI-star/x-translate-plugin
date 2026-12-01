import { nowIso, truncate } from './util.js';

const AGENT_ORDER = ['knowledge', 'idea', 'task', 'health'];
const DEFAULT_AGENT_NAMES = {
  knowledge: '知识管家',
  idea: '想法教练',
  task: '任务回顾管家',
  health: '健康助手'
};

function clean(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function entryLine(entry) {
  const title = clean(entry.title) || '未命名内容';
  const bits = [];
  const summary = clean(entry.summary).replace(/[。；;]\s*$/, '');
  if (summary) bits.push(truncate(summary, 240));
  if (entry.agent_id === 'task' && entry.analysis?.tasks?.length) {
    bits.push(`${entry.analysis.tasks.length} 个行动项`);
  }
  if (entry.agent_id === 'health' && entry.analysis?.metrics?.length) {
    bits.push(`${entry.analysis.metrics.length} 个指标`);
  }
  if (entry.agent_id === 'idea' && entry.analysis?.stage) {
    bits.push(`阶段：${entry.analysis.stage}`);
  }
  return bits.length ? `- **${title}**：${bits.join('；')}` : `- **${title}**`;
}

const ARTIFACT_SECTIONS = [
  ['consensus', '共识'],
  ['differences', '分歧'],
  ['next_steps', '下一步'],
  ['open_questions', '开放问题']
];

// 案例简报 v0：只读拼装案例标题、问题、结论、案例笔记、专家纪要和按专家分组的条目，不调用模型、不写数据库。
export function buildCaseBrief(item, { agentNames = {}, artifact = null } = {}) {
  if (!item) return null;
  const entries = Array.isArray(item.entries) ? item.entries : [];
  const groups = new Map();
  for (const entry of entries) {
    const agentId = entry.agent_id || 'knowledge';
    if (!groups.has(agentId)) groups.set(agentId, []);
    groups.get(agentId).push(entry);
  }
  const orderedAgentIds = [...groups.keys()].sort((a, b) => {
    const aIndex = AGENT_ORDER.indexOf(a);
    const bIndex = AGENT_ORDER.indexOf(b);
    return (aIndex === -1 ? 99 : aIndex) - (bIndex === -1 ? 99 : bIndex);
  });
  const lines = [`# 案例：${clean(item.title) || '未命名案例'}`, ''];
  lines.push(`- 状态：${item.status === 'archived' ? '已归档' : '进行中'}`);
  lines.push(`- 条目：${entries.length} 条`);
  if (item.question) lines.push(`- 问题：${clean(item.question)}`);
  lines.push('', '## 结论', '', clean(item.conclusion) || '（尚未填写）');
  const notes = (Array.isArray(item.notes) ? item.notes : [])
    .map((note) => truncate(clean(note.body), 500))
    .filter(Boolean);
  if (notes.length) {
    lines.push('', '## 案例笔记', '', ...notes.map((value) => `- ${value}`));
  }
  const artifactContent = artifact?.content;
  if (artifactContent?.summary) {
    lines.push('', '## 专家纪要', '', clean(artifactContent.summary));
    for (const [key, label] of ARTIFACT_SECTIONS) {
      const items = Array.isArray(artifactContent[key])
        ? artifactContent[key].map(clean).filter(Boolean)
        : [];
      if (!items.length) continue;
      lines.push('', `**${label}**`, ...items.map((value) => `- ${value}`));
    }
  }
  for (const agentId of orderedAgentIds) {
    const name = agentNames[agentId] || DEFAULT_AGENT_NAMES[agentId] || agentId;
    const group = groups.get(agentId);
    lines.push('', `## ${name}（${group.length} 条）`, '');
    for (const entry of group) lines.push(entryLine(entry));
  }
  return {
    case_id: item.id,
    title: item.title,
    status: item.status,
    conclusion: item.conclusion || '',
    entry_count: entries.length,
    agent_ids: orderedAgentIds,
    generated_at: nowIso(),
    markdown: `${lines.join('\n').trimEnd()}\n`
  };
}
