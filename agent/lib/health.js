// 健康助手 v0：只在本地用规则识别常见指标，不调用模型、不上传原文。
const METRIC_PATTERNS = [
  {
    type: 'sleep',
    label: '睡眠',
    unit: '小时',
    pattern: /(?:睡眠|睡了|睡眠时长)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(?:小时|h(?:\s|$))/i
  },
  {
    type: 'weight',
    label: '体重',
    unit: 'kg',
    pattern: /(?:体重|称重)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(?:kg|公斤|千克)/i
  },
  {
    type: 'exercise',
    label: '运动',
    unit: '分钟',
    pattern: /(?:运动|跑步|锻炼|健身|骑车|游泳)[^\d\n]{0,8}(\d+)\s*分钟/
  },
  {
    type: 'distance',
    label: '距离',
    unit: '公里',
    pattern: /(\d+(?:\.\d+)?)\s*(?:公里|km|千米)/i
  },
  {
    type: 'steps',
    label: '步数',
    unit: '步',
    pattern: /(\d{3,6})\s*步/
  },
  {
    type: 'heart_rate',
    label: '心率',
    unit: 'bpm',
    pattern: /(?:心率|静息心率)[^\d\n]{0,8}(\d{2,3})\s*(?:bpm|次)?/i
  }
];

export function extractHealthMetrics(text) {
  const source = String(text || '');
  const metrics = [];
  for (const item of METRIC_PATTERNS) {
    const match = source.match(item.pattern);
    if (!match) continue;
    const value = Number(match[1]);
    if (!Number.isFinite(value)) continue;
    metrics.push({ type: item.type, label: item.label, value, unit: item.unit });
  }
  const summary = metrics.length
    ? `记录了 ${metrics.length} 个健康指标：${metrics
        .map((metric) => `${metric.label} ${metric.value} ${metric.unit}`)
        .join('、')}。`
    : '健康记录已保存；本次没有识别到可统计的指标。';
  return { metrics, summary };
}
