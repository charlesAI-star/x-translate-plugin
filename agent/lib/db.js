import path from 'node:path';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig, dataDir } from './config.js';
import { nowIso } from './util.js';

let db = null;
let inTransaction = false;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS captures (
  id TEXT PRIMARY KEY,
  schema TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  source_type TEXT NOT NULL,
  source_url TEXT NOT NULL,
  author_name TEXT,
  author_handle TEXT,
  published_at TEXT,
  language TEXT,
  title TEXT,
  text TEXT NOT NULL,
  text_format TEXT NOT NULL DEFAULT 'plain',
  truncated INTEGER NOT NULL DEFAULT 0,
  links_json TEXT NOT NULL DEFAULT '[]',
  quoted_json TEXT,
  media_json TEXT NOT NULL DEFAULT '[]',
  thread_json TEXT,
  raw_json TEXT NOT NULL,
  received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY REFERENCES captures(id),
  agent_id TEXT NOT NULL DEFAULT 'knowledge',
  title TEXT,
  summary TEXT,
  category_l1 TEXT NOT NULL DEFAULT 'inbox',
  category_l2 TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  analysis_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  processing_mode TEXT NOT NULL DEFAULT 'full',
  error TEXT,
  category_source TEXT NOT NULL DEFAULT 'auto',
  category_updated_at TEXT,
  markdown_path TEXT,
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS categories (
  key TEXT PRIMARY KEY,
  level INTEGER NOT NULL,
  parent_key TEXT,
  name TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_by TEXT NOT NULL DEFAULT 'system',
  fixed INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id TEXT NOT NULL REFERENCES entries(id),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS uploads (
  id TEXT PRIMARY KEY,
  entry_id TEXT,
  file_name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_uploads_entry ON uploads(entry_id);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  user_agent TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id TEXT,
  category_key TEXT,
  type TEXT NOT NULL,
  actor TEXT NOT NULL,
  payload_json TEXT,
  batch_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS weekly_runs (
  id TEXT PRIMARY KEY,
  week_key TEXT NOT NULL,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  phase TEXT NOT NULL,
  progress_json TEXT,
  state_json TEXT,
  changes_json TEXT,
  proposals_json TEXT,
  report_md TEXT,
  error TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  resolution_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS category_summaries (
  category_key TEXT PRIMARY KEY,
  content_md TEXT NOT NULL,
  entry_count INTEGER NOT NULL,
  generated_at TEXT NOT NULL,
  run_id TEXT
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  domain TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  scope_json TEXT NOT NULL DEFAULT '{}',
  input_schema_json TEXT NOT NULL DEFAULT '{}',
  output_schema_json TEXT NOT NULL DEFAULT '{}',
  escalation_json TEXT NOT NULL DEFAULT '{}',
  prompt_version TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  task TEXT NOT NULL,
  status TEXT NOT NULL,
  input_summary TEXT,
  output_json TEXT,
  error TEXT,
  model TEXT,
  prompt_version TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER
);

CREATE TABLE IF NOT EXISTS cases (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  question TEXT NOT NULL DEFAULT '',
  conclusion TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS case_entries (
  case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  added_at TEXT NOT NULL,
  PRIMARY KEY (case_id, entry_id)
);

CREATE TABLE IF NOT EXISTS case_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS case_artifacts (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'brief',
  content_json TEXT NOT NULL,
  prompt_version TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_entries_status ON entries(status);
CREATE INDEX IF NOT EXISTS idx_entries_category ON entries(category_l1, category_l2);
CREATE INDEX IF NOT EXISTS idx_entries_deleted ON entries(deleted_at);
CREATE INDEX IF NOT EXISTS idx_entries_updated ON entries(updated_at);
CREATE INDEX IF NOT EXISTS idx_notes_entry ON notes(entry_id);
CREATE INDEX IF NOT EXISTS idx_events_batch ON events(batch_id);
CREATE INDEX IF NOT EXISTS idx_events_entry ON events(entry_id);
CREATE INDEX IF NOT EXISTS idx_categories_parent ON categories(parent_key);
CREATE INDEX IF NOT EXISTS idx_weekly_week ON weekly_runs(week_key);
CREATE INDEX IF NOT EXISTS idx_proposals_status ON proposals(status);
CREATE INDEX IF NOT EXISTS idx_agent_runs_entry ON agent_runs(entry_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_agent ON agent_runs(agent_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_status ON agent_runs(status);
CREATE INDEX IF NOT EXISTS idx_case_entries_entry ON case_entries(entry_id);
CREATE INDEX IF NOT EXISTS idx_case_artifacts_case ON case_artifacts(case_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_case_notes_case ON case_notes(case_id, created_at);
`;

const DEFAULT_AGENTS = [
  {
    id: 'knowledge',
    name: '知识管家',
    domain: 'knowledge',
    description: '整理文章、链接、推文与摘录，生成标题、分类、标签和摘要。',
    enabled: 1,
    scope: {
      accepts: ['文章', '链接', '推文', '摘录', '图片说明'],
      rejects: ['健康指标', '行动项', '纯灵感']
    },
    input_schema: { required: ['text'], optional: ['url', 'media', 'source'] },
    output_schema: {
      version: 'knowledge.v0',
      fields: ['title', 'summary', 'category', 'tags', 'key_points']
    },
    escalation: { conditions: ['out_of_scope', 'low_confidence', 'needs_user'] },
    prompt_version: 'single.v1',
    sort_order: 0
  },
  {
    id: 'idea',
    name: '想法教练',
    domain: 'idea',
    description: '梳理个人想法、假设和待验证的点子，提炼假设、问题与下一步。',
    enabled: 1,
    scope: {
      accepts: ['想法', '灵感', '假设', '待验证的点子'],
      rejects: ['纯新闻', '健康指标']
    },
    input_schema: { required: ['text'], optional: ['media', 'source'] },
    output_schema: {
      version: 'idea.v0',
      fields: ['refined_statement', 'assumptions', 'questions', 'next_steps', 'stage', 'needs_user']
    },
    escalation: { conditions: ['out_of_scope', 'needs_user'] },
    prompt_version: 'idea.v2',
    sort_order: 1
  },
  {
    id: 'health',
    name: '健康助手',
    domain: 'health',
    description: '在本机整理运动、睡眠和体检指标，给出趋势与可执行建议；不提供医疗诊断。',
    enabled: 1,
    scope: {
      accepts: ['运动记录', '睡眠记录', '体检指标', '身体感受'],
      rejects: ['医疗诊断', '用药处方']
    },
    input_schema: { required: ['text'], optional: ['structured', 'source'] },
    output_schema: {
      version: 'health.v0',
      fields: ['metrics', 'summary']
    },
    escalation: { conditions: ['low_confidence', 'needs_user'] },
    prompt_version: 'health.local.v1',
    sort_order: 2
  },
  {
    id: 'task',
    name: '任务回顾管家',
    domain: 'task',
    description: '从内容中提取行动项、截止日期和提醒，汇总每日早报与每周回顾。',
    enabled: 1,
    scope: {
      accepts: ['行动项', '截止日期', '项目进展', '周回顾'],
      rejects: ['纯知识摘录']
    },
    input_schema: { required: ['text'], optional: ['structured', 'source'] },
    output_schema: {
      version: 'task.v0',
      fields: ['tasks', 'priorities', 'reminders', 'review_summary', 'needs_user']
    },
    escalation: { conditions: ['needs_user'] },
    prompt_version: 'task.v2',
    sort_order: 3
  }
];

export function getDb() {
  if (db) return db;
  const config = loadConfig();
  const dir = dataDir(config);
  fs.mkdirSync(dir, { recursive: true });
  db = new DatabaseSync(path.join(dir, 'kb.sqlite'));
  db.exec(`PRAGMA journal_mode = WAL;`);
  db.exec(`PRAGMA foreign_keys = ON;`);
  db.exec(`PRAGMA busy_timeout = 5000;`);
  db.exec(SCHEMA_SQL);
  ensureColumn(db, 'entries', 'processing_mode', "TEXT NOT NULL DEFAULT 'full'");
  ensureColumn(db, 'entries', 'agent_id', "TEXT NOT NULL DEFAULT 'knowledge'");
  ensureColumn(db, 'categories', 'fixed', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'captures', 'thread_json', 'TEXT');
  ensureColumn(db, 'captures', 'text_format', "TEXT NOT NULL DEFAULT 'plain'");
  ensureColumn(db, 'cases', 'conclusion', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'proposals', 'resolution_json', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_entries_agent ON entries(agent_id, status)');
  seedCategories(config);
  seedAgents();
  enableBuiltinExpertsOnce();
  syncExpertPromptVersions();
  setMetaIfMissing('schema_version', '1');
  return db;
}

// 每个内置专家上线时只启用一次；之后即使 enabled 被改动也不会重复覆盖。
const ENABLED_EXPERTS = [
  { id: 'idea', metaKey: 'idea_agent_v1', promptVersion: 'idea.v2' },
  { id: 'task', metaKey: 'task_agent_v1', promptVersion: 'task.v2' },
  { id: 'health', metaKey: 'health_agent_v1', promptVersion: 'health.local.v1' }
];

// 提示词升级只同步登记版本，不改变 enabled，避免重新启用用户手动关闭的专家。
const PROMPT_VERSION_UPDATES = [
  { id: 'idea', metaKey: 'idea_prompt_v2', promptVersion: 'idea.v2' },
  { id: 'task', metaKey: 'task_prompt_v2', promptVersion: 'task.v2' }
];

function enableBuiltinExpertsOnce() {
  const database = getDb();
  for (const expert of ENABLED_EXPERTS) {
    if (getMeta(expert.metaKey)) continue;
    database
      .prepare('UPDATE agents SET enabled = 1, prompt_version = ?, updated_at = ? WHERE id = ?')
      .run(expert.promptVersion, nowIso(), expert.id);
    setMeta(expert.metaKey, '1');
  }
}

function syncExpertPromptVersions() {
  const database = getDb();
  for (const expert of PROMPT_VERSION_UPDATES) {
    if (getMeta(expert.metaKey)) continue;
    database
      .prepare('UPDATE agents SET prompt_version = ?, updated_at = ? WHERE id = ?')
      .run(expert.promptVersion, nowIso(), expert.id);
    setMeta(expert.metaKey, '1');
  }
}

function ensureColumn(database, table, column, definition) {
  const columns = database.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((row) => row.name === column)) {
    database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export function tx(fn) {
  const database = getDb();
  if (inTransaction) return fn(database);
  database.exec('BEGIN IMMEDIATE');
  inTransaction = true;
  try {
    const result = fn(database);
    database.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      database.exec('ROLLBACK');
    } catch {}
    throw err;
  } finally {
    inTransaction = false;
  }
}

export function closeDb() {
  if (db) {
    db.close();
    db = null;
  }
}

export function seedCategories(config = loadConfig()) {
  const database = getDb();
  const insert = database.prepare(`
    INSERT OR IGNORE INTO categories
      (key, level, parent_key, name, description, status, created_by, fixed, sort_order, created_at, updated_at)
    VALUES (?, 1, NULL, ?, ?, 'active', 'system', ?, ?, ?, ?)
  `);
  const now = nowIso();
  config.categories.forEach((category, index) => {
    const fixed = category.key === 'inbox' || category.fixed ? 1 : 0;
    insert.run(category.key, category.name, category.description || '', fixed, index, now, now);
  });
  if (!database.prepare('SELECT key FROM categories WHERE key = ?').get('inbox')) {
    insert.run('inbox', '待归类', '暂时无法确定分类的内容', 1, 9999, now, now);
  }
  // inbox 是兜底分类，永远不能被归档。
  database.prepare("UPDATE categories SET fixed = 1 WHERE key = 'inbox' AND fixed = 0").run();

  // 配置里的固定标记只在第一次启动时写入，之后以数据库和用户设置为准。
  const seeded = database.prepare("SELECT value FROM meta WHERE key = 'category_fixed_seeded'").get();
  if (!seeded) {
    const setFixed = database.prepare('UPDATE categories SET fixed = 1, updated_at = ? WHERE key = ?');
    for (const category of config.categories) {
      if (category.fixed) setFixed.run(now, category.key);
    }
    database.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('category_fixed_seeded', '1')").run();
  }
}

export function seedAgents() {
  const database = getDb();
  const insert = database.prepare(`
    INSERT OR IGNORE INTO agents
      (id, name, domain, description, enabled, scope_json, input_schema_json,
       output_schema_json, escalation_json, prompt_version, sort_order, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const now = nowIso();
  for (const agent of DEFAULT_AGENTS) {
    insert.run(
      agent.id,
      agent.name,
      agent.domain,
      agent.description,
      agent.enabled ? 1 : 0,
      JSON.stringify(agent.scope || {}),
      JSON.stringify(agent.input_schema || {}),
      JSON.stringify(agent.output_schema || {}),
      JSON.stringify(agent.escalation || {}),
      agent.prompt_version || '',
      Number(agent.sort_order) || 0,
      now,
      now
    );
  }
}

export function getMeta(key, fallback = null) {
  const row = getDb().prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setMeta(key, value) {
  getDb()
    .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

export function setMetaIfMissing(key, value) {
  getDb().prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run(key, String(value));
}
