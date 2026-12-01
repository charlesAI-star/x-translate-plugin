// 规则路由 v0：只在用户显式选择「助理推荐」时使用，不调用模型、不访问网络。
import { extractHealthMetrics } from './health.js';

const HEALTH_RULES = [
  { re: /(睡眠|睡了|入睡|失眠)/, weight: 1, signal: '睡眠' },
  { re: /(体重|称重)/, weight: 1, signal: '体重' },
  { re: /(心率|血压|血糖)/, weight: 2, signal: '身体指标' },
  { re: /(体检|指标)/, weight: 1, signal: '体检' },
  { re: /(跑步|公里|步数|健身|锻炼|游泳|骑车|瑜伽)/, weight: 1, signal: '运动' },
  { re: /(头痛|头晕|感冒|发烧|咳嗽|疼痛|不舒服|疲惫|焦虑)/, weight: 2, signal: '身体感受' }
];

const TASK_RULES = [
  { re: /(截止|deadline|ddl)/i, weight: 3, signal: '截止日期' },
  { re: /(待办|todo|行动项|任务清单)/i, weight: 2, signal: '待办' },
  { re: /(记得|提醒我|别忘了|需要完成|之前完成|前完成|要交)/, weight: 2, signal: '行动提醒' },
  { re: /(周[一二三四五六日天]|明天|后天|下周|今晚|今天)(之前|前|要|得|需要)/, weight: 2, signal: '时间承诺' },
  { re: /\d{1,2}\s*月\s*\d{1,2}\s*[日号]/, weight: 1, signal: '日期' }
];

const IDEA_RULES = [
  { re: /(想法|灵感|点子|假设|猜想|设想|思考)/, weight: 2, signal: '想法' },
  { re: /(如果|假如)[^。！？\n]{0,30}(会怎样|会如何|是否|能不能)/, weight: 2, signal: '假设' },
  { re: /(验证|尝试|探索)/, weight: 1, signal: '探索' },
  { re: /(方向|可能性|值得研究)/, weight: 1, signal: '方向' }
];

function scoreRules(text, rules) {
  const signals = [];
  let score = 0;
  for (const rule of rules) {
    if (!rule.re.test(text)) continue;
    score += rule.weight;
    signals.push(rule.signal);
  }
  return { score, signals };
}

export function routeCapture(capture, { available = ['knowledge', 'idea', 'task', 'health'] } = {}) {
  const text = String(capture?.content?.text || '');
  const title = String(capture?.content?.title || '');
  const source = `${title}\n${text}`;

  const metrics = extractHealthMetrics(text).metrics;
  const healthSignals = metrics.map((metric) => metric.label);
  let healthScore = metrics.length ? 4 : 0;
  for (const rule of HEALTH_RULES) {
    if (!rule.re.test(source)) continue;
    healthScore += rule.weight;
    healthSignals.push(rule.signal);
  }
  const task = scoreRules(source, TASK_RULES);
  const idea = scoreRules(source, IDEA_RULES);

  const candidates = [
    {
      agentId: 'health',
      score: healthScore,
      reason: metrics.length ? 'health_metrics' : 'health_signals',
      signals: healthSignals
    },
    { agentId: 'task', score: task.score, reason: 'task_action', signals: task.signals },
    { agentId: 'idea', score: idea.score, reason: 'idea_reflection', signals: idea.signals }
  ]
    .filter((item) => item.score >= 2 && available.includes(item.agentId))
    // 同分时按候选顺序优先：健康指标最具体，其次任务，再次想法。
    .sort((a, b) => b.score - a.score);

  if (candidates.length) {
    const ranked = candidates.map((item) => ({
      agentId: item.agentId,
      score: item.score,
      reason: item.reason,
      signals: [...new Set(item.signals)].slice(0, 5)
    }));
    const best = ranked[0];
    return {
      agentId: best.agentId,
      score: best.score,
      reason: best.reason,
      signals: best.signals,
      candidates: ranked,
      // 最高分并列时先按建议处理，同时在收件箱请用户确认。
      ambiguous: ranked.length > 1 && ranked[0].score === ranked[1].score
    };
  }
  return {
    agentId: 'knowledge',
    score: 0,
    reason: 'default_knowledge',
    signals: [],
    candidates: [],
    ambiguous: false
  };
}
