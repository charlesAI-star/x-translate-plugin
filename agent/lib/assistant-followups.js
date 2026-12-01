// 下周建议 v0：把本机跟进信号转成短句，不调用模型、不读数据库。
export function buildReviewNextSteps(followups = {}) {
  const overdue = Number(followups.tasks_overdue) || 0;
  const actionable = Number(followups.ideas_actionable) || 0;
  const staleCases = Number(followups.cases_stale) || 0;
  const steps = [];
  if (overdue) steps.push(`先处理 ${overdue} 个已逾期的行动项。`);
  if (actionable) steps.push(`${actionable} 个想法已经可以行动，挑一个转为任务。`);
  if (staleCases) {
    steps.push(`${staleCases} 个进行中的案例超过 7 天没有更新，看看是否需要推进或归档。`);
  }
  if (!steps.length) steps.push('下周没有需要特别跟进的项，保持当前节奏即可。');
  return steps;
}
