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

function caseLine(item) {
  const meta = [`新增条目 ${item.entry_count}`, item.is_new ? '本周新建' : '本周有更新'];
  if (item.status === 'archived') meta.push('已归档');
  return `- ${item.title}（${meta.join(' · ')}）`;
}

// 每周回顾 v0：把本机聚合拼成 Markdown，不调用模型、不写数据库，也不包含案例笔记原文。
export function buildAssistantReviewMarkdown(review, { now = new Date() } = {}) {
  const days = review?.days || 7;
  const entries = review?.entries || {};
  const tasks = review?.tasks || {};
  const ideas = review?.ideas || {};
  const cases = review?.cases || {};
  const health = review?.health || {};
  const runs = review?.runs || {};
  const compare = review?.compare || {};
  const compareLabel = days === 7 ? '较上周' : `较前 ${days} 天`;
  const delta = (value) => {
    const change = Number(value);
    if (!Number.isFinite(change) || change === 0) return '';
    return `（${compareLabel} ${change > 0 ? '+' : ''}${change}）`;
  };
  const lines = [];
  const title = days === 7 ? '每周回顾' : `近 ${days} 天回顾`;
  const periodLabel = days === 7 ? '本周' : `近 ${days} 天`;
  lines.push(`# ${title} · ${formatDateLocal(now.toISOString())}`, '');
  if (review?.since) {
    lines.push(`统计区间：${formatDateLocal(review.since)} 至 ${formatDateLocal(now.toISOString())}`, '');
  }

  const overviewParts = [
    `新增 ${entries.count ?? 0} 条记录${delta(compare.entries)}`,
    `完成 ${tasks.completed_count ?? 0} 个行动项${delta(compare.tasks_completed)}`,
    `新想法 ${ideas.count ?? 0} 个${delta(compare.ideas)}`,
    `案例更新 ${cases.updated_count ?? 0} 个${delta(compare.cases_updated)}`
  ];
  if (cases.notes_count) overviewParts.push(`案例笔记 ${cases.notes_count} 条`);
  if (cases.artifacts_count) overviewParts.push(`案例整理 ${cases.artifacts_count} 次`);
  if (runs.count) {
    overviewParts.push(`专家运行 ${runs.count} 次${runs.failed ? `（失败 ${runs.failed}）` : ''}`);
  }
  lines.push('## 概览', `- ${overviewParts.join(' · ')}`, '');

  lines.push(`## ${periodLabel}完成`);
  if (tasks.items?.length) {
    for (const item of tasks.items) {
      const meta = [item.entry_title, item.due ? `截止 ${item.due}` : ''].filter(Boolean).join(' · ');
      lines.push(`- ${item.title}${meta ? `（${meta}）` : ''}`);
    }
  } else {
    lines.push(`${periodLabel}还没有勾选完成的行动项。`);
  }

  lines.push('', '## 新想法');
  if (ideas.items?.length) {
    for (const item of ideas.items) {
      const stage = item.stage_label ? `（${item.stage_label}）` : '';
      const summary = item.summary ? ` — ${item.summary}` : '';
      lines.push(`- ${item.title}${stage}${summary}`);
    }
  } else {
    lines.push(`${periodLabel}没有新的想法。`);
  }

  lines.push('', '## 案例变化');
  if (cases.items?.length) {
    lines.push(
      `新建 ${cases.created_count || 0} 个 · 更新 ${cases.updated_count || 0} 个`,
      ''
    );
    for (const item of cases.items) lines.push(caseLine(item));
    const extras = [];
    if (cases.notes_count) extras.push(`新增案例笔记 ${cases.notes_count} 条`);
    if (cases.artifacts_count) extras.push(`生成案例整理 ${cases.artifacts_count} 次`);
    if (extras.length) lines.push('', `另外：${extras.join('，')}。`);
  } else {
    lines.push(`${periodLabel}案例没有变化。`);
  }

  lines.push('', '## 健康趋势');
  if (health.metrics?.length) {
    if (health.summary) lines.push(health.summary);
    for (const metric of health.metrics) lines.push(`- ${metricLine(metric)}`);
    lines.push('', '> 健康数据只在本机汇总，不构成医疗建议。');
  } else {
    lines.push(health.summary || '近 7 天还没有可统计的健康记录。');
  }

  const nextSteps = Array.isArray(review?.next_steps) ? review.next_steps : [];
  lines.push('', '## 下周建议');
  if (nextSteps.length) {
    for (const step of nextSteps) lines.push(`- ${step}`);
  } else {
    lines.push('下周没有需要特别跟进的项，保持当前节奏即可。');
  }

  lines.push(
    '',
    '---',
    '> 回顾只在本机汇总，不调用模型，也不包含案例笔记原文。',
    `由本机助理生成 · ${now.toISOString()}`
  );
  return `${lines.join('\n')}\n`;
}
