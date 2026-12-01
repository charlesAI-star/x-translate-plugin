import { loadConfig } from './config.js';
import { llmJson } from './llm.js';
import {
  CASE_ARTIFACT_PROMPT_VERSION,
  CASE_ARTIFACT_SCHEMA,
  CASE_ARTIFACT_SYSTEM_PROMPT,
  caseArtifactPrompt
} from './prompts.js';
import { getNotesForEntries, listEntryQuestionAnswers } from './store.js';
import { truncate } from './util.js';

function promptEntry(entry, notes = []) {
  const agentId = entry.agent_id || 'knowledge';
  const analysis = entry.analysis || {};
  const base = {
    id: entry.id,
    agent: agentId,
    title: entry.title || '',
    summary: truncate(entry.summary || '', 600)
  };
  if (agentId === 'idea') {
    base.stage = analysis.stage || '';
    base.next_steps = (Array.isArray(analysis.next_steps) ? analysis.next_steps : []).slice(0, 5);
  } else if (agentId === 'task') {
    base.tasks = (Array.isArray(analysis.tasks) ? analysis.tasks : []).slice(0, 8).map((task) => ({
      title: task.title,
      due: task.due,
      priority: task.priority,
      done: Boolean(task.done)
    }));
  } else {
    base.category = [entry.category_l1_name || entry.category_l1, entry.category_l2_name || entry.category_l2]
      .filter(Boolean)
      .join(' / ');
    base.tags = Array.isArray(entry.tags) ? entry.tags.slice(0, 8) : [];
    base.key_points = (Array.isArray(analysis.key_points) ? analysis.key_points : []).slice(0, 5);
  }
  base.notes = (Array.isArray(notes) ? notes : [])
    .slice(-3)
    .map((note) => truncate(String(note.body || '').trim(), 400))
    .filter(Boolean);
  base.question_answers = listEntryQuestionAnswers(entry.id, agentId)
    .slice(-3)
    .map((item) => ({
      question: truncate(String(item.question || '').trim(), 300),
      answer: truncate(String(item.answer || '').trim(), 300)
    }));
  return base;
}

// 健康条目只以数量进入模型，原文和指标都留在本机。
export function buildCaseArtifactPrompt(item) {
  const entries = (Array.isArray(item.entries) ? item.entries : []).filter((entry) => !entry.deleted_at);
  const healthEntryCount = entries.filter((entry) => (entry.agent_id || 'knowledge') === 'health').length;
  const modelEntries = entries.filter((entry) => (entry.agent_id || 'knowledge') !== 'health');
  const notesByEntry = getNotesForEntries(modelEntries.map((entry) => entry.id));
  const promptEntries = modelEntries.map((entry) =>
    promptEntry(entry, notesByEntry.get(entry.id) || [])
  );
  return {
    promptEntries,
    healthEntryCount,
    prompt: caseArtifactPrompt({
      caseInfo: {
        title: item.title || '',
        question: item.question || '',
        conclusion: item.conclusion || ''
      },
      entries: promptEntries,
      healthEntryCount
    })
  };
}

export async function generateCaseArtifact(item) {
  const { prompt, promptEntries } = buildCaseArtifactPrompt(item);
  if (!promptEntries.length) {
    throw Object.assign(new Error('案例里没有可发送给模型的条目；健康内容只在本机处理'), {
      code: 'no_model_entries'
    });
  }
  const config = loadConfig();
  const content = await llmJson({
    task: 'case_artifact',
    prompt,
    schema: CASE_ARTIFACT_SCHEMA,
    system: CASE_ARTIFACT_SYSTEM_PROMPT,
    timeoutMs: config.llm.timeoutMs
  });
  return {
    content,
    promptVersion: CASE_ARTIFACT_PROMPT_VERSION,
    model: config.llm.provider === 'mock' ? 'mock' : config.llm.model
  };
}
