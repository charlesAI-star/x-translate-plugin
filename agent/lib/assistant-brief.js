import { formatDateLocal } from './util.js';

const HEALTH_TOTAL_TYPES = new Set(['exercise', 'steps', 'distance']);

function metricLine(metric) {
  if (metric.type === 'weight') {
    const change =
      metric.change == null || metric.change === 0
        ? ''
        : `，较上次 ${metric.change > 0 ? '+' : ''}${metric.change} ${metric.unit}`;
    return `${metric.label} ${metric.latest} ${metric.unit}${change}`;
  }
  if (HEALTH_TOTAL_TYPES.has(metric.type)) {
    return `${metric.label}共 ${metric.total} ${metric.unit}`;
  }
  return `${metric.label}平均 ${metric.average} ${metric.unit}`;
}

// 助理简报 v0：把首页已有的本地聚合拼成 Markdown，不调用模型、不写数据库。
export function buildAssistantBrief(overview, { now = new Date() } = {}) {
  const counts = overview?.counts || {};
  const tasks = overview?.tasks?.day || {};
  const ideas = overview?.ideas || {};
  const health = overview?.health || {};
  const lines = [];
  lines.push(`# 个人助理简报 · ${formatDateLocal(now.toISOString())}`, '');

  const overviewParts = [
    `待处理 ${counts.pending ?? 0} 条`,
    `今日新增 ${counts.today ?? 0} 条`,
    `案例 ${counts.cases ?? 0} 个`,
    `近 7 天运行 ${counts.runs7d ?? 0} 次`
  ];
  if (counts.failed) overviewParts.push(`失败 ${counts.failed} 条`);
  lines.push('## 概览', `- ${overviewParts.join(' · ')}`, '');

  lines.push('## 行动焦点', tasks.summary || '今天没有到期的行动项。');
  for (const [key, label] of [
    ['overdue', '已逾期'],
    ['today', '今天'],
    ['unscheduled', '待安排']
  ]) {
    const items = tasks.groups?.[key] || [];
    if (!items.length) continue;
    lines.push('', `### ${label}`);
    for (const item of items) {
      const meta = [item.due ? `截止 ${item.due}` : '待安排', item.entry_title]
        .filter(Boolean)
        .join(' · ');
      const next = item.next_action ? ` — 下一步：${item.next_action}` : '';
      lines.push(`- ${item.title}（${meta}）${next}`);
    }
  }

  lines.push('', '## 想法跟进', ideas.summary || '还没有需要跟进的想法。');
  for (const stage of ['actionable', 'validating']) {
    const group = (ideas.groups || []).find((item) => item.stage === stage);
    if (!group?.items?.length) continue;
    lines.push('', `### ${group.label}`);
    for (const item of group.items) {
      const hint = item.next_steps?.[0]
        ? `下一步：${item.next_steps[0]}`
        : item.questions?.[0]
          ? `待回答：${item.questions[0]}`
          : '';
      const converted = item.converted_task_id ? '（已转为任务）' : '';
      lines.push(`- ${item.title}${hint ? ` — ${hint}` : ''}${converted}`);
    }
  }
  const otherIdeas = (ideas.groups || []).filter(
    (group) => !['actionable', 'validating'].includes(group.stage) && group.count
  );
  if (otherIdeas.length) {
    lines.push('', `其他：${otherIdeas.map((group) => `${group.label} ${group.count}`).join(' · ')}`);
  }

  lines.push('', '## 健康趋势');
  if (health.week?.metrics?.length) {
    if (health.summary) lines.push(health.summary);
    for (const metric of health.week.metrics) lines.push(`- ${metricLine(metric)}`);
    lines.push('', '> 健康数据只在本机汇总，不构成医疗建议。');
  } else {
    lines.push('近 7 天还没有可统计的健康记录。');
  }

  lines.push('', '---', `由本机助理生成 · ${now.toISOString()}`);
  return `${lines.join('\n')}\n`;
}
