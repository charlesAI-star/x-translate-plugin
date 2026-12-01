import { addEntryToCase, getCase, getEntry } from './store.js';
import { ingestCapture } from './ingest.js';
import { nowIso, truncate } from './util.js';

// 案例纪要转条目 v0：把纪要里的下一步/开放问题变成任务或想法条目，并挂回案例。
const KINDS = {
  next_step: { key: 'next_steps', label: '下一步', agent: 'task' },
  open_question: { key: 'open_questions', label: '开放问题', agent: 'idea' }
};

export function buildArtifactCapture(item, artifact, kind, index) {
  const spec = KINDS[kind];
  const values = Array.isArray(artifact.content?.[spec.key]) ? artifact.content[spec.key] : [];
  const value = String(values[index] || '').trim();
  const text = truncate(value, 500);
  const title = truncate(text, 120);
  return {
    schema: 'xtr.capture/1',
    id: `${item.id}:artifact:${artifact.id}:${kind}:${index}`,
    capturedAt: nowIso(),
    processingMode: 'full',
    agentId: spec.agent,
    source: { platform: 'manual', type: 'note', url: '' },
    content: {
      title,
      text: `${spec.label}：${text}\n\n（来自案例「${item.title || '未命名案例'}」的专家纪要。）`,
      format: 'plain'
    },
    links: [],
    media: [],
    client: { name: 'x-knowledge', version: '0.1.0' }
  };
}

export function convertArtifactItem(caseId, kind, index) {
  if (!KINDS[kind]) {
    const err = new Error('未知的纪要条目类型');
    err.code = 'bad_kind';
    throw err;
  }
  const item = getCase(caseId);
  if (!item) return null;
  const artifact = item.artifact;
  if (!artifact?.content) {
    const err = new Error('案例还没有专家纪要，请先生成');
    err.code = 'no_artifact';
    throw err;
  }
  const spec = KINDS[kind];
  const values = Array.isArray(artifact.content[spec.key]) ? artifact.content[spec.key] : [];
  if (!Number.isInteger(index) || index < 0 || index >= values.length) {
    const err = new Error('纪要条目不存在');
    err.code = 'bad_index';
    throw err;
  }
  if (!String(values[index] || '').trim()) {
    const err = new Error('纪要条目是空的');
    err.code = 'empty_item';
    throw err;
  }
  const capture = buildArtifactCapture(item, artifact, kind, index);
  const result = ingestCapture(capture);
  if (!result.ok) {
    const err = new Error(result.error?.message || '无法创建条目');
    err.code = result.error?.code || 'ingest_failed';
    throw err;
  }
  const entry = getEntry(capture.id);
  if (entry?.deleted_at) {
    const err = new Error('对应条目在回收站中，请先恢复或彻底删除');
    err.code = 'entry_in_trash';
    throw err;
  }
  addEntryToCase(caseId, capture.id);
  return {
    entry_id: capture.id,
    entry_type: spec.agent,
    created: result.status !== 'duplicate'
  };
}
