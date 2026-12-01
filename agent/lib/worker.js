import { loadConfig } from './config.js';
import { getDb } from './db.js';
import { extractHealthMetrics } from './health.js';
import { llmJson } from './llm.js';
import {
  CLASSIFY_PROMPT_VERSION,
  IDEA_PROMPT_VERSION,
  PROMPT_VERSION,
  TASK_PROMPT_VERSION,
  CLASSIFY_SCHEMA,
  IDEA_SCHEMA,
  IDEA_SYSTEM_PROMPT,
  SINGLE_SCHEMA,
  SYSTEM_PROMPT,
  TASK_SCHEMA,
  TASK_SYSTEM_PROMPT,
  classifyPrompt,
  ideaPrompt,
  singlePrompt,
  taskPrompt
} from './prompts.js';
import {
  applyEntryAnalysis,
  applyEntryClassification,
  applyHealthAnalysis,
  applyIdeaAnalysis,
  applyTaskAnalysis,
  buildCategoryTree,
  createAgentRun,
  createProposal,
  finishAgentRun,
  getEntry,
  listEntryQuestionAnswers,
  markInterruptedAgentRuns,
  recordEvent,
  rejectPendingEntryQuestions,
  resetStaleProcessing,
  setEntryFailed,
  setEntryProcessing,
  setEntrySaved
} from './store.js';
import { syncEntryMarkdown } from './markdown.js';
import { randomKey, sleep, truncate } from './util.js';

const SUPPORTED_AGENTS = ['knowledge', 'idea', 'task', 'health'];
const HEALTH_PROMPT_VERSION = 'health.local.v1';

function expertRunTask(agentId, mode) {
  if (agentId === 'idea') return { task: 'idea', promptVersion: IDEA_PROMPT_VERSION };
  if (agentId === 'task') return { task: 'task', promptVersion: TASK_PROMPT_VERSION };
  if (agentId === 'health') return { task: 'health', promptVersion: HEALTH_PROMPT_VERSION };
  return {
    task: mode,
    promptVersion: mode === 'classify' ? CLASSIFY_PROMPT_VERSION : PROMPT_VERSION
  };
}

function expertRequest(agentId, mode, capture, answers = []) {
  if (agentId === 'idea') {
    return {
      task: 'idea',
      prompt: ideaPrompt({ capture, answers }),
      schema: IDEA_SCHEMA,
      system: IDEA_SYSTEM_PROMPT
    };
  }
  if (agentId === 'task') {
    return {
      task: 'task',
      prompt: taskPrompt({ capture, answers }),
      schema: TASK_SCHEMA,
      system: TASK_SYSTEM_PROMPT
    };
  }
  const tree = buildCategoryTree();
  return mode === 'classify'
    ? {
        task: 'classify',
        prompt: classifyPrompt({ capture, tree }),
        schema: CLASSIFY_SCHEMA,
        system: SYSTEM_PROMPT
      }
    : {
        task: 'single',
        prompt: singlePrompt({ capture, tree }),
        schema: SINGLE_SCHEMA,
        system: SYSTEM_PROMPT
      };
}

const LOW_CONFIDENCE_THRESHOLD = 0.6;
const LOW_CONFIDENCE_QUESTION = {
  question: '这次梳理的把握不大，你想怎么处理？',
  options: ['保留这次结果', '重新整理一次'],
  keepOption: '保留这次结果'
};

function normalizeConfidence(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

function normalizeNeedsUser(value) {
  if (!value || typeof value !== 'object') return null;
  const question = String(value.question || '').replace(/\s+/g, ' ').trim();
  const options = [
    ...new Set(
      (Array.isArray(value.options) ? value.options : [])
        .map((item) => String(item || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean)
    )
  ].slice(0, 4);
  if (!question || options.length < 2) return null;
  return {
    question: truncate(question, 300),
    options: options.map((item) => truncate(item, 80))
  };
}

function recordNeedsUser(entryId, agentId, runId, needs, { keepOption = '', confidence = null } = {}) {
  const fresh = getEntry(entryId);
  createProposal({
    id: randomKey('ask'),
    runId,
    type: 'agent_question',
    payload: {
      entry_id: String(entryId),
      agent_id: agentId,
      title: fresh?.title || '需要你的决定',
      question: needs.question,
      options: needs.options,
      ...(keepOption ? { keep_option: keepOption } : {})
    }
  });
  recordEvent({
    entryId: String(entryId),
    type: 'needs_user',
    actor: 'agent',
    payload: {
      agent_id: agentId,
      question: needs.question,
      options: needs.options,
      ...(confidence === null ? {} : { confidence })
    }
  });
}

const queue = [];
const queued = new Set();
let running = false;
let currentId = null;
let currentController = null;

export function enqueue(id) {
  const value = String(id);
  if (queued.has(value)) return;
  queued.add(value);
  queue.push(value);
  pump();
}

export function cancelEntry(id) {
  if (currentId !== String(id) || !currentController) return false;
  currentController.abort();
  return true;
}

function captureFromEntry(entry) {
  return {
    id: entry.id,
    source: {
      platform: 'x',
      type: entry.source.type,
      url: entry.source.url,
      author: entry.source.author_name || entry.source.author_handle
        ? { name: entry.source.author_name, handle: entry.source.author_handle }
        : null,
      publishedAt: entry.source.published_at,
      language: entry.source.language
    },
    content: {
      title: entry.content.title,
      text: entry.content.text,
      truncated: entry.content.truncated
    },
    links: entry.links || [],
    quoted: entry.quoted || null,
    media: entry.media || [],
    thread: entry.thread || null
  };
}

function failIfStillProcessing(id, message) {
  const fresh = getEntry(id);
  if (!fresh || fresh.deleted_at || fresh.status !== 'processing') return;
  setEntryFailed(id, message);
}

function runInputSummary(entry) {
  const text = String(entry.content?.text || '').replace(/\s+/g, ' ').trim();
  return truncate(entry.title || text, 120);
}

async function analyzeEntry(id) {
  const entry = getEntry(id);
  if (!entry || entry.deleted_at || entry.status !== 'pending') return;
  const agentId = entry.agent_id || 'knowledge';
  // 未实现的专家暂时不处理；已实现的专家共用同一个串行队列。
  if (!SUPPORTED_AGENTS.includes(agentId)) return;

  const mode = entry.processing_mode || 'full';
  const runTask = mode === 'save' ? { task: 'save', promptVersion: '' } : expertRunTask(agentId, mode);
  const config = loadConfig();
  const startedAt = Date.now();
  const run = createAgentRun({
    entryId: id,
    agentId,
    task: runTask.task,
    inputSummary: runInputSummary(entry),
    model: mode === 'save' || agentId === 'health' ? '' : config.llm.model,
    promptVersion: runTask.promptVersion
  });
  const finish = (status, extra = {}) =>
    finishAgentRun(run.id, { status, durationMs: Date.now() - startedAt, ...extra });

  if (mode === 'save') {
    try {
      setEntrySaved(id);
      try {
        syncEntryMarkdown(id);
      } catch (err) {
        console.error(`[worker] Markdown 导出失败 ${id}: ${err.message}`);
      }
      finish('done', { output: { mode: 'save' } });
    } catch (err) {
      finish('failed', { error: err.message || '保存失败' });
      throw err;
    }
    return;
  }

  // 健康助手 v0 只在本地识别指标，不调用模型，也不发送原文。
  if (agentId === 'health') {
    if (!setEntryProcessing(id)) {
      finish('cancelled', { error: '条目状态已变化，未开始处理' });
      return;
    }
    try {
      const { metrics, summary } = extractHealthMetrics(entry.content?.text || '');
      const applied = applyHealthAnalysis(id, { metrics, summary });
      if (!applied) {
        finish('cancelled', { error: '条目已删除或状态已变化' });
        return;
      }
      finish('done', {
        output: {
          metric_count: metrics.length,
          metrics: metrics.map((metric) => `${metric.label}:${metric.value}${metric.unit}`)
        }
      });
      try {
        syncEntryMarkdown(id);
      } catch (err) {
        console.error(`[worker] Markdown 导出失败 ${id}: ${err.message}`);
      }
    } catch (err) {
      failIfStillProcessing(id, err.message || '健康指标识别失败');
      finish('failed', { error: err.message || '健康指标识别失败' });
    }
    return;
  }

  if (!setEntryProcessing(id)) {
    finish('cancelled', { error: '条目状态已变化，未开始处理' });
    return;
  }
  const controller = new AbortController();
  currentController = controller;
  const attempts = Math.max(1, Number(config.llm.retries || 0) + 1);
  let lastError = null;

  try {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const capture = captureFromEntry(entry);
        const answers =
          agentId === 'idea' || agentId === 'task'
            ? listEntryQuestionAnswers(id, agentId)
            : [];
        const request = expertRequest(agentId, mode, capture, answers);
        const result = await llmJson({
          ...request,
          timeoutMs: config.llm.timeoutMs,
          signal: controller.signal
        });
        if (controller.signal.aborted) {
          finish('cancelled', { error: '已取消' });
          return;
        }
        const fresh = getEntry(id);
        if (
          !fresh ||
          fresh.deleted_at ||
          fresh.status !== 'processing' ||
          (fresh.agent_id || 'knowledge') !== agentId
        ) {
          finish('cancelled', { error: '条目已删除、改派或状态已变化' });
          return;
        }
        const applied =
          agentId === 'idea'
            ? applyIdeaAnalysis(id, result)
            : agentId === 'task'
              ? applyTaskAnalysis(id, result)
              : mode === 'classify'
                ? applyEntryClassification(id, result)
                : applyEntryAnalysis(id, result);
        if (!applied) {
          finish('cancelled', { error: '条目已删除或状态已变化' });
          return;
        }
        const tags = Array.isArray(result.tags) ? result.tags.slice(0, 8) : [];
        // 重新整理后旧问题已过期；本轮需要用户决定时再写入一条新的待回答提案。
        const needs = normalizeNeedsUser(result.needs_user);
        const confidence = normalizeConfidence(result.confidence);
        const fallback =
          !needs && confidence !== null && confidence < LOW_CONFIDENCE_THRESHOLD
            ? LOW_CONFIDENCE_QUESTION
            : null;
        const question = needs || fallback;
        let asked = false;
        try {
          rejectPendingEntryQuestions(id);
          // 模型可能重复提出已经回答过的问题；同样的问法不再打扰用户。
          // 低置信度的兜底问题不参与去重：用户重试后仍有理由再次看到它。
          const answered = !fallback && answers.some((item) => item.question === question?.question);
          if (question && !answered) {
            recordNeedsUser(id, agentId, run.id, question, {
              keepOption: fallback ? question.keepOption : '',
              confidence
            });
            asked = true;
          }
        } catch (err) {
          console.error(`[worker] needs_user 提案处理失败 ${id}: ${err.message}`);
        }
        const output =
          agentId === 'idea'
            ? { title: result.title || '', stage: result.stage || '', tags, needs_user: asked }
            : agentId === 'task'
              ? {
                  title: result.title || '',
                  task_count: Array.isArray(result.tasks) ? result.tasks.length : 0,
                  tags,
                  needs_user: asked
                }
              : {
                  title: result.title || '',
                  category_l1: result.category_l1 || '',
                  category_l2: result.category_l2 || '',
                  tags,
                  confidence: result.confidence ?? null
                };
        finish('done', { output });
        try {
          syncEntryMarkdown(id);
        } catch (err) {
          console.error(`[worker] Markdown 导出失败 ${id}: ${err.message}`);
        }
        return;
      } catch (err) {
        if (controller.signal.aborted || err.code === 'cancelled') {
          finish('cancelled', { error: '已取消' });
          console.log(`[worker] ${id} 已取消`);
          return;
        }
        lastError = err;
        if (attempt < attempts - 1) {
          await sleep(Math.min(10000, 1000 * 2 ** attempt));
        }
      }
    }
    failIfStillProcessing(id, lastError?.message || '分析失败');
    finish('failed', { error: lastError?.message || '分析失败' });
    console.error(`[worker] ${mode} 失败 ${id}: ${lastError?.message || 'unknown'}`);
  } catch (err) {
    finish('failed', { error: err.message || '分析异常' });
    throw err;
  } finally {
    if (currentController === controller) currentController = null;
  }
}

async function pump() {
  if (running) return;
  running = true;
  while (queue.length) {
    const id = queue.shift();
    queued.delete(id);
    currentId = id;
    const started = Date.now();
    try {
      await analyzeEntry(id);
      console.log(`[worker] ${id} 处理完成 ${Date.now() - started}ms`);
    } catch (err) {
      console.error(`[worker] ${id} 异常: ${err.message}`);
      failIfStillProcessing(id, err.message || '分析异常');
    } finally {
      currentId = null;
    }
  }
  running = false;
}

export function startWorker() {
  markInterruptedAgentRuns();
  resetStaleProcessing();
  const rows = getDb()
    .prepare(
      "SELECT id FROM entries WHERE status = 'pending' AND deleted_at IS NULL AND agent_id IN ('knowledge', 'idea', 'task', 'health')"
    )
    .all();
  for (const row of rows) enqueue(row.id);
  if (rows.length) console.log(`[worker] 恢复 ${rows.length} 条待处理内容`);
  pump();
}

export function getQueueStats() {
  return {
    queued: queue.length,
    running: Boolean(running),
    currentId
  };
}
