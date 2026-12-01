import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const AGENT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xtr-agent-test-'));
process.env.KB_PORT = '0';
process.env.KB_HOST = '127.0.0.1';
process.env.KB_TOKEN = 'test-token';
process.env.KB_DATA_DIR = path.join(TMP, 'data');
process.env.KB_CONFIG = path.join(TMP, 'config.json');
process.env.KB_LLM_PROVIDER = 'mock';
process.env.KB_WEEKLY_ENABLED = '0';

const { startServer } = await import('../server.js');
const { setMockHandler } = await import('../lib/llm.js');
const store = await import('../lib/store.js');
const { closeDb, getDb } = await import('../lib/db.js');
const { uploadsDir } = await import('../lib/config.js');

let server;
let base = '';
const llmCalls = [];
let categoryChangeTarget = 'product';
let invalidL2Entry = null;
let delayedEntry = null;
let releaseDelayed = null;

function singleResult() {
  return {
    title: '完整分析标题',
    summary: '这是一条完整分析摘要。',
    category_l1: 'ai',
    category_l2: '',
    tags: ['AI', '知识库'],
    key_points: ['要点一', '要点二'],
    content_type: 'insight',
    language: 'zh'
  };
}

function extractEntries(prompt) {
  const match = String(prompt).match(/<entries>\n([\s\S]*?)\n<\/entries>/);
  if (!match) return [];
  try {
    return JSON.parse(match[1]);
  } catch {
    return [];
  }
}

const defaultMockHandler = ({ task, prompt }) => {
  llmCalls.push(task);
  if (task === 'single') {
    if (delayedEntry && String(prompt).includes(delayedEntry)) {
      return new Promise((resolve) => {
        releaseDelayed = () => resolve(singleResult());
      });
    }
    return singleResult();
  }
  if (task === 'classify') {
    return {
      title: '分类标题',
      category_l1: 'ai',
      category_l2: '',
      tags: ['分类'],
      content_type: 'insight',
      language: 'zh'
    };
  }
  if (task === 'idea') {
    return {
      title: '想法梳理标题',
      summary: '这是一条想法梳理摘要。',
      refined_statement: '如果把知识库当作个人助理的底座，就需要让每个专家拥有独立的数据范围。',
      assumptions: ['用户会持续记录想法'],
      questions: ['哪些想法值得长期跟踪？'],
      next_steps: ['先手动验证一周'],
      stage: 'exploring',
      tags: ['想法', '助理']
    };
  }
  if (task === 'task') {
    return {
      title: '任务回顾标题',
      summary: '这是一条任务回顾摘要。',
      tasks: [
        { title: '完成任务回顾管家 v0', due: '2026-12-05', priority: 'high', next_action: '先补测试' },
        { title: '整理本周回顾', due: '', priority: 'medium', next_action: '' }
      ],
      review_summary: '当前有 2 个行动项，优先完成任务回顾管家。',
      tags: ['任务', '回顾']
    };
  }
  if (task === 'analyze_batch') {
    const entries = extractEntries(prompt);
    return {
      items: entries.map((entry, index) => ({
        entry_id: entry.entry_id,
        title: `周分析标题 ${index + 1}`,
        summary: `周分析摘要 ${index + 1}`,
        category_l1: categoryChangeTarget,
        category_l2: entry.entry_id === invalidL2Entry ? '完全不存在的二级' : '',
        tags: ['周分析'],
        key_points: [`周分析要点 ${index + 1}`],
        content_type: 'insight',
        language: 'zh',
        confidence: 0.95,
        reason: '每周重新分析'
      }))
    };
  }
  if (task === 'govern') {
    return {
      l1_actions: [],
      l2_actions: [
        {
          action: 'create',
          parent_key: 'ai',
          name: '测试二级',
          description: '测试创建的二级分类',
          reason: '用于测试分类治理'
        }
      ],
      l1_proposals: [
        {
          action: 'create',
          name: '测试一级',
          description: '测试创建的一级分类',
          reason: '用于测试提案审批'
        }
      ]
    };
  }
  if (task === 'summarize') {
    return {
      summary_md: '## 本周主题\n\n这是测试分类总结。',
      themes: ['主题一', '主题二'],
      learning_order: ['先看第一篇']
    };
  }
  if (task === 'report') {
    return { report_md: '# 测试周报\n\n本周一切正常。' };
  }
  if (task === 'case_artifact') {
    return {
      summary: '案例纪要摘要。',
      consensus: ['共识一'],
      differences: ['分歧一'],
      next_steps: ['下一步一'],
      open_questions: ['问题一']
    };
  }
  throw new Error(`unexpected task ${task}`);
};

setMockHandler(defaultMockHandler);

function dateOffset(days) {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function capture(id, text, processingMode) {
  return {
    schema: 'xtr.capture/1',
    id,
    capturedAt: new Date().toISOString(),
    source: {
      platform: 'x',
      type: 'tweet',
      url: `https://x.com/tester/status/${id.replace(/\D/g, '') || '1'}`,
      author: { name: 'Tester', handle: 'tester' },
      publishedAt: '2026-11-25T09:00:00.000Z',
      language: 'zh'
    },
    content: { title: null, text, truncated: false },
    links: [],
    quoted: null,
    media: [],
    thread: null,
    ...(processingMode ? { processingMode } : {}),
    client: { name: 'agent-test', version: '1' }
  };
}

function manualCapture(id, overrides = {}) {
  return {
    schema: 'xtr.capture/1',
    id,
    capturedAt: new Date().toISOString(),
    processingMode: 'save',
    source: {
      platform: 'manual',
      type: 'note',
      url: '',
      author: null
    },
    content: { title: '手动笔记', text: '这是一条手动粘贴的笔记。' },
    links: [],
    media: [],
    client: { name: 'capture-test', version: '1' },
    ...overrides
  };
}

async function api(pathname, { method = 'GET', body, auth = true } = {}) {
  const headers = {};
  if (auth) headers.Authorization = 'Bearer test-token';
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(base + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) : {};
  return { status: response.status, data };
}

async function waitFor(fn, timeout = 10000) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error('waitFor 超时');
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

async function entry(id) {
  const result = await api(`/api/entries/${encodeURIComponent(id)}`);
  return result.data.entry;
}

async function waitStatus(id, statuses) {
  return waitFor(async () => {
    const value = await entry(id);
    return statuses.includes(value.status) ? value : null;
  });
}

async function purgeEntry(id) {
  await api(`/api/entries/${encodeURIComponent(id)}`, { method: 'PATCH', body: { deleted: true } });
  return api(`/api/entries/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

async function runWeeklyToCompletion() {
  const start = await api('/api/weekly/run', { method: 'POST', body: {} });
  assert.equal(start.status, 202);
  return waitFor(async () => {
    const result = await api(`/api/weekly/${encodeURIComponent(start.data.run.id)}`);
    return result.data.run.status === 'completed' ? result.data : null;
  }, 15000);
}

test.before(async () => {
  server = startServer();
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  base = `http://127.0.0.1:${address.port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeDb();
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('health is public and reports schema', async () => {
  const result = await api('/health', { auth: false });
  assert.equal(result.status, 200);
  assert.equal(result.data.ok, true);
  assert.equal(result.data.schema, 'xtr.capture/1');
  assert.equal(result.data.authRequired, true);
  assert.equal(result.data.queue.currentId, undefined);
  assert.equal(typeof result.data.queue.queued, 'number');
});

test('serves the web UI', async () => {
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /个人助理/);
  assert.match(html, /app\.js/);
});

test('static assets are versioned, cached and revalidated', async () => {
  const page = await fetch(`${base}/`);
  const html = await page.text();
  const match = html.match(/\/app\.js\?v=([a-f0-9]{12})/);
  assert.ok(match, 'HTML should reference a versioned app.js');
  assert.match(html, /\/style\.css\?v=[a-f0-9]{12}/);
  assert.equal(page.headers.get('cache-control'), 'no-cache');

  const asset = await fetch(`${base}/app.js?v=${match[1]}`);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('cache-control') || '', /immutable/);
  const etag = asset.headers.get('etag');
  assert.ok(etag);

  const gzip = await fetch(`${base}/app.js?v=${match[1]}`, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(gzip.status, 200);
  assert.equal(gzip.headers.get('content-encoding'), 'gzip');

  const cached = await fetch(`${base}/app.js?v=${match[1]}`, { headers: { 'If-None-Match': etag } });
  assert.equal(cached.status, 304);
});

test('bootstrap returns session, status, categories and entries in one request', async () => {
  const result = await api('/api/bootstrap?entries=1&limit=5');
  assert.equal(result.status, 200);
  assert.equal(result.data.session.authenticated, true);
  assert.equal(result.data.session.method, 'token');
  assert.equal(typeof result.data.status.stats, 'object');
  assert.ok(Array.isArray(result.data.categories.tree));
  assert.ok(Array.isArray(result.data.agents));
  assert.ok(result.data.agents.some((agent) => agent.id === 'knowledge' && agent.enabled));
  assert.ok(Array.isArray(result.data.entries.items));
  assert.ok(result.data.entries.items.length <= 5);

  const anonymous = await api('/api/bootstrap?entries=1', { auth: false });
  assert.equal(anonymous.status, 200);
  assert.equal(anonymous.data.session.authenticated, false);
  assert.equal(anonymous.data.status, undefined);
  assert.equal(anonymous.data.entries, undefined);

  const gzipped = await fetch(`${base}/api/bootstrap?entries=1&limit=5`, {
    headers: { Authorization: 'Bearer test-token', 'Accept-Encoding': 'gzip' }
  });
  assert.equal(gzipped.status, 200);
  assert.equal(gzipped.headers.get('content-encoding'), 'gzip');
  assert.equal((await gzipped.json()).session.authenticated, true);
});

test('serves the public capture page and its assets', async () => {
  const page = await fetch(`${base}/capture`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /快速收藏/);
  assert.match(html, /capture\.js/);
  assert.match(html, /capture\.css/);
  assert.match(html, /style\.css/);
  const policy = page.headers.get('content-security-policy') || '';
  assert.match(policy, /img-src[^;]*blob:/);
  assert.equal((await fetch(`${base}/capture/`)).status, 200);

  const script = await fetch(`${base}/capture.js`);
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type') || '', /javascript/);
  assert.equal((await fetch(`${base}/capture.css`)).status, 200);
});

test('manual notes accept text, links and images but reject empty content', async () => {
  const empty = await api('/ingest', {
    method: 'POST',
    body: manualCapture('manual:empty:1', { content: { title: '只有标题', text: '' } })
  });
  assert.equal(empty.status, 400);
  assert.equal(empty.data.error.code, 'empty_content');

  const badSource = await api('/ingest', {
    method: 'POST',
    body: manualCapture('manual:bad-source:1', {
      source: { platform: 'manual', type: 'note', url: 'ftp://example.com/a', author: null }
    })
  });
  assert.equal(badSource.status, 400);
  assert.equal(badSource.data.error.code, 'invalid_source_url');

  const xWithoutText = await api('/ingest', {
    method: 'POST',
    body: capture('x:tweet:empty-text', '', 'save')
  });
  assert.equal(xWithoutText.status, 400);
  assert.equal(xWithoutText.data.error.code, 'empty_text');

  const linkOnly = await api('/ingest', {
    method: 'POST',
    body: manualCapture('manual:link-only:1', {
      content: { title: null, text: '' },
      links: [{ url: 'https://example.com/only-link', text: '示例' }]
    })
  });
  assert.equal(linkOnly.status, 202);

  const imageOnly = await api('/ingest', {
    method: 'POST',
    body: manualCapture('manual:image-only:1', {
      content: { title: null, text: '' },
      media: [{ type: 'image', url: 'https://example.com/only-image.png', alt: '远程图片' }]
    })
  });
  assert.equal(imageOnly.status, 202);

  await purgeEntry('manual:link-only:1');
  await purgeEntry('manual:image-only:1');
});

test('uploads are stored locally and purged with their entry', async () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const unauthorized = await fetch(`${base}/api/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: png
  });
  assert.equal(unauthorized.status, 401);

  const wrongType = await fetch(`${base}/api/uploads`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'text/plain' },
    body: 'not an image'
  });
  assert.equal(wrongType.status, 415);

  const uploaded = await fetch(`${base}/api/uploads`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'image/png' },
    body: png
  });
  assert.equal(uploaded.status, 201);
  const uploadBody = await uploaded.json();
  assert.equal(uploadBody.ok, true);
  assert.match(uploadBody.upload.url, /^\/uploads\/[a-f0-9-]{36}\.png$/);

  const served = await fetch(base + uploadBody.upload.url);
  assert.equal(served.status, 200);
  assert.match(served.headers.get('content-type') || '', /image\/png/);
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), png);

  const remoteServed = await fetch(base + uploadBody.upload.url, {
    headers: { 'X-Forwarded-For': '203.0.113.9' }
  });
  assert.equal(remoteServed.status, 401);

  const result = await api('/ingest', {
    method: 'POST',
    body: manualCapture('manual:upload:1', {
      content: { title: '带图片的手动笔记', text: '一张截图和两个链接。' },
      links: [{ url: 'https://example.com/article', text: '文章' }],
      media: [{ type: 'image', url: uploadBody.upload.url, alt: '截图' }]
    })
  });
  assert.equal(result.status, 202);
  assert.equal(result.data.status, 'saved');

  const saved = await entry('manual:upload:1');
  assert.equal(saved.source.type, 'note');
  assert.equal(saved.source.url, '');
  assert.equal(saved.media[0].url, uploadBody.upload.url);
  assert.equal(saved.links[0].url, 'https://example.com/article');

  const db = getDb();
  const row = db.prepare('SELECT entry_id, file_name FROM uploads WHERE id = ?').get(uploadBody.upload.id);
  assert.equal(row.entry_id, 'manual:upload:1');
  const file = path.join(uploadsDir(), row.file_name);
  assert.equal(fs.existsSync(file), true);

  await api('/api/entries/manual%3Aupload%3A1', { method: 'PATCH', body: { deleted: true } });
  const purged = await api('/api/entries/manual%3Aupload%3A1', { method: 'DELETE' });
  assert.equal(purged.status, 200);
  assert.equal(fs.existsSync(file), false);
  assert.equal(db.prepare('SELECT id FROM uploads WHERE id = ?').get(uploadBody.upload.id), undefined);
});

test('manual markdown notes render rich text and inline uploaded images', async () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const uploaded = await fetch(`${base}/api/uploads`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'image/png' },
    body: png
  });
  assert.equal(uploaded.status, 201);
  const uploadBody = await uploaded.json();
  const text = [
    '## 今日记录',
    '',
    '**重点**：看一下这张图。',
    '',
    `![截图](${uploadBody.upload.url})`,
    '',
    '- 第一项',
    '- 第二项'
  ].join('\n');

  const result = await api('/ingest', {
    method: 'POST',
    body: manualCapture('manual:markdown:1', {
      content: { title: null, text, format: 'markdown' }
    })
  });
  assert.equal(result.status, 202);

  const saved = await entry('manual:markdown:1');
  assert.equal(saved.content.format, 'markdown');
  assert.equal(saved.title, '今日记录');
  assert.match(saved.content.html, /<h2>今日记录<\/h2>/);
  assert.match(saved.content.html, /<strong>重点<\/strong>/);
  assert.match(saved.content.html, /<img src="\/uploads\/[a-f0-9-]{36}\.png" alt="截图"/);
  assert.match(saved.content.html, /<li>第一项<\/li>/);

  const db = getDb();
  const row = db.prepare('SELECT entry_id, file_name FROM uploads WHERE id = ?').get(uploadBody.upload.id);
  assert.equal(row.entry_id, 'manual:markdown:1');
  const markdown = fs.readFileSync(saved.markdown_path, 'utf8');
  assert.match(markdown, /\*\*重点\*\*/);
  assert.doesNotMatch(markdown, /^> \*\*重点\*\*/m);

  await api('/api/entries/manual%3Amarkdown%3A1', { method: 'PATCH', body: { deleted: true } });
  await api('/api/entries/manual%3Amarkdown%3A1', { method: 'DELETE' });
  assert.equal(db.prepare('SELECT id FROM uploads WHERE id = ?').get(uploadBody.upload.id), undefined);
});

test('password sessions coexist with token auth and are revoked on change', async () => {
  const before = await api('/api/auth/session', { auth: false });
  assert.equal(before.status, 200);
  assert.equal(before.data.authenticated, false);
  assert.equal(before.data.passwordConfigured, false);

  const setPassword = await api('/api/settings/password', {
    method: 'POST',
    body: { password: 'test-password-1', confirm: 'test-password-1' }
  });
  assert.equal(setPassword.status, 200);
  assert.equal(setPassword.data.passwordConfigured, true);

  const health = await api('/health', { auth: false });
  assert.equal(health.data.authRequired, true);
  assert.equal((await api('/api/status', { auth: false })).status, 401);

  const wrong = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'wrong-password' })
  });
  assert.equal(wrong.status, 401);

  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'test-password-1' })
  });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get('set-cookie') || '';
  assert.match(setCookie, /kb_session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  const cookie = setCookie.split(';')[0];

  const session = await fetch(`${base}/api/auth/session`, { headers: { Cookie: cookie } });
  const sessionBody = await session.json();
  assert.equal(sessionBody.authenticated, true);
  assert.equal(sessionBody.method, 'password');

  const status = await fetch(`${base}/api/status`, { headers: { Cookie: cookie } });
  assert.equal(status.status, 200);

  const ingest = await fetch(`${base}/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(manualCapture('manual:password:1'))
  });
  assert.equal(ingest.status, 202);

  const forbidden = await fetch(`${base}/api/settings/password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ password: 'test-password-2', confirm: 'test-password-2' })
  });
  assert.equal(forbidden.status, 403);

  const logout = await fetch(`${base}/api/auth/logout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: '{}'
  });
  assert.equal(logout.status, 200);
  assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: cookie } })).status, 401);

  const secondLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'test-password-1' })
  });
  const secondCookie = (secondLogin.headers.get('set-cookie') || '').split(';')[0];

  const cleared = await api('/api/settings/password', { method: 'POST', body: { clear: true } });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.passwordConfigured, false);
  assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: secondCookie } })).status, 401);

  const loginAfterClear = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'test-password-1' })
  });
  assert.equal(loginAfterClear.status, 400);
  assert.equal((await api('/api/status')).status, 200);
  await purgeEntry('manual:password:1');
});

test('rejects unauthorized, wrong content type and oversized bodies', async () => {
  const unauthorized = await api('/ingest', {
    method: 'POST',
    auth: false,
    body: capture('x:tweet:auth', 'auth test', 'save')
  });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.data.error.code, 'unauthorized');

  const wrongType = await fetch(`${base}/ingest`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'text/plain' },
    body: 'hello'
  });
  assert.equal(wrongType.status, 415);

  const large = await fetch(`${base}/ingest`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ schema: 'xtr.capture/1', text: 'x'.repeat(2 * 1024 * 1024 + 100) })
  });
  assert.equal(large.status, 413);

  const badSchema = await api('/ingest', {
    method: 'POST',
    body: { schema: 'other' }
  });
  assert.equal(badSchema.status, 400);

  const notAnObject = await fetch(`${base}/ingest`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: 'null'
  });
  assert.equal(notAnObject.status, 400);
});

test('save mode persists raw data and does not call the model', async () => {
  const before = llmCalls.length;
  const result = await api('/ingest', {
    method: 'POST',
    body: capture('x:tweet:save-1', '这是一条只保存的内容。', 'save')
  });
  assert.equal(result.status, 202);
  assert.equal(result.data.status, 'saved');
  assert.equal(result.data.processingMode, 'save');
  await waitStatus('x:tweet:save-1', ['saved']);
  assert.equal(llmCalls.length, before);

  const saved = await entry('x:tweet:save-1');
  assert.equal(saved.status, 'saved');
  assert.equal(saved.processing_mode, 'save');
  assert.equal(saved.category_l1, 'inbox');
  assert.ok(saved.markdown_path);
  assert.ok(fs.existsSync(saved.markdown_path));

  const rawDir = path.join(TMP, 'data', 'captures');
  const rawFiles = fs.readdirSync(rawDir, { recursive: true });
  assert.ok(rawFiles.some((file) => String(file).endsWith('.json')));

  const duplicate = await api('/ingest', {
    method: 'POST',
    body: capture('x:tweet:save-1', '这是一条只保存的内容。', 'save')
  });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.data.status, 'duplicate');
});

test('classify mode creates title, category and tags without a summary', async () => {
  const result = await api('/ingest', {
    method: 'POST',
    body: capture('x:tweet:classify-1', '这是一条只做分类的内容。', 'classify')
  });
  assert.equal(result.status, 202);
  assert.equal(result.data.status, 'queued');
  const classified = await waitStatus('x:tweet:classify-1', ['classified']);
  assert.equal(classified.processing_mode, 'classify');
  assert.equal(classified.title, '分类标题');
  assert.equal(classified.category_l1, 'ai');
  assert.equal(classified.summary, '');
  assert.deepEqual(classified.tags, ['分类']);
});

test('full mode creates a summary and key points', async () => {
  const result = await api('/ingest', {
    method: 'POST',
    body: capture('x:tweet:full-1', '这是一条完整分析的内容。', 'full')
  });
  assert.equal(result.status, 202);
  const analyzed = await waitStatus('x:tweet:full-1', ['ready']);
  assert.equal(analyzed.processing_mode, 'full');
  assert.equal(analyzed.summary, '这是一条完整分析摘要。');
  assert.deepEqual(analyzed.analysis.key_points, ['要点一', '要点二']);
});

test('agent registry lists the enabled experts', async () => {
  const result = await api('/api/agents');
  assert.equal(result.status, 200);
  const knowledge = result.data.agents.find((agent) => agent.id === 'knowledge');
  assert.ok(knowledge);
  assert.equal(knowledge.name, '知识管家');
  assert.equal(knowledge.enabled, true);
  assert.ok(knowledge.scope.accepts.includes('文章'));
  assert.ok(knowledge.run_count >= 1);
  const idea = result.data.agents.find((agent) => agent.id === 'idea');
  assert.ok(idea);
  assert.equal(idea.name, '想法教练');
  assert.equal(idea.enabled, true);
  assert.equal(idea.prompt_version, 'idea.v2');
  const task = result.data.agents.find((agent) => agent.id === 'task');
  assert.ok(task);
  assert.equal(task.name, '任务回顾管家');
  assert.equal(task.enabled, true);
  assert.equal(task.prompt_version, 'task.v2');
  const health = result.data.agents.find((agent) => agent.id === 'health');
  assert.ok(health);
  assert.equal(health.name, '健康助手');
  assert.equal(health.enabled, true);
  assert.equal(health.prompt_version, 'health.local.v1');
  const planned = result.data.agents.filter((agent) => !agent.enabled).map((agent) => agent.id);
  assert.deepEqual(planned, []);
});

test('knowledge runs are traced and exposed on entry detail', async () => {
  const run = await waitFor(async () => {
    const result = await api('/api/runs?entry_id=x:tweet:full-1');
    const item = result.data.items[0];
    return item && item.status === 'done' ? item : null;
  });
  assert.equal(run.agent_id, 'knowledge');
  assert.equal(run.task, 'full');
  assert.ok(run.duration_ms >= 0);
  assert.equal(run.model, 'sonnet');
  assert.equal(run.prompt_version, 'single.v1');
  assert.equal(run.output.category_l1, 'ai');
  assert.equal(run.output.confidence, null);

  const filtered = await api('/api/runs?agent_id=knowledge&limit=2');
  assert.equal(filtered.status, 200);
  assert.ok(filtered.data.items.length <= 2);
  assert.ok(filtered.data.items.every((item) => item.agent_id === 'knowledge'));

  const detail = await api('/api/entries/x:tweet:full-1');
  assert.equal(detail.status, 200);
  assert.ok(detail.data.entry.agent_runs.some((item) => item.id === run.id));

  const single = await api(`/api/runs/${run.id}`);
  assert.equal(single.status, 200);
  assert.equal(single.data.run.id, run.id);
  assert.equal(single.data.run.entry_title, '完整分析标题');
  assert.equal((await api('/api/runs/run_missing')).status, 404);
});

test('ingest rejects unknown or disabled experts', async () => {
  assert.equal(store.getAgent('health').enabled, true);
  // 暂时停用一个专家，验证 ingest 会拒绝；结束后恢复，避免影响后续用例。
  getDb().prepare('UPDATE agents SET enabled = 0 WHERE id = ?').run('health');
  try {
    const disabled = await api('/ingest', {
      method: 'POST',
      body: { ...capture('x:tweet:agent-disabled-1', '健康内容', 'save'), agentId: 'health' }
    });
    assert.equal(disabled.status, 400);
    assert.equal(disabled.data.error.code, 'agent_disabled');
  } finally {
    getDb().prepare('UPDATE agents SET enabled = 1 WHERE id = ?').run('health');
  }

  const unknown = await api('/ingest', {
    method: 'POST',
    body: { ...capture('x:tweet:agent-unknown-1', '未知内容', 'save'), agentId: 'nope' }
  });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.data.error.code, 'unknown_agent');
});

test('entries are scoped to their expert and default to knowledge', async () => {
  const columns = getDb().prepare('PRAGMA table_info(entries)').all().map((row) => row.name);
  assert.ok(columns.includes('agent_id'));

  const before = (await api('/api/status')).data.stats;
  const knowledgeBefore = (await api('/api/status?agent_id=knowledge')).data.stats;

  const created = await api('/ingest', {
    method: 'POST',
    body: capture('x:tweet:agent-scope-1', '专家范围测试内容。', 'save')
  });
  assert.equal(created.status, 202);
  assert.equal(created.data.agentId, 'knowledge');
  const saved = await entry('x:tweet:agent-scope-1');
  assert.equal(saved.agent_id, 'knowledge');

  // 模拟未来某个专家的条目，验证列表和统计的范围隔离。
  getDb().prepare("UPDATE entries SET agent_id = 'idea' WHERE id = ?").run('x:tweet:agent-scope-1');

  const knowledgeList = await api('/api/entries?agent_id=knowledge&limit=100');
  assert.ok(!knowledgeList.data.items.some((item) => item.id === 'x:tweet:agent-scope-1'));
  const ideaList = await api('/api/entries?agent_id=idea');
  assert.ok(ideaList.data.items.some((item) => item.id === 'x:tweet:agent-scope-1'));

  const globalAfter = (await api('/api/status')).data.stats;
  const knowledgeAfter = (await api('/api/status?agent_id=knowledge')).data.stats;
  const ideaStats = (await api('/api/status?agent_id=idea')).data.stats;
  assert.equal(globalAfter.total, before.total + 1);
  assert.equal(knowledgeAfter.total, knowledgeBefore.total);
  assert.equal(ideaStats.total, 1);

  const bootstrap = await api('/api/bootstrap?entries=1&agent_id=knowledge&limit=100');
  assert.equal(bootstrap.status, 200);
  assert.ok(!bootstrap.data.entries.items.some((item) => item.id === 'x:tweet:agent-scope-1'));
  assert.equal(bootstrap.data.status.stats.total, knowledgeAfter.total);

  await purgeEntry('x:tweet:agent-scope-1');
});

test('inbox aggregates pending entries and proposals across experts', async () => {
  for (const [id, text] of [
    ['x:tweet:inbox-knowledge-1', '收件箱里的知识内容。'],
    ['x:tweet:inbox-idea-1', '收件箱里的想法内容。']
  ]) {
    const created = await api('/ingest', { method: 'POST', body: capture(id, text, 'save') });
    assert.equal(created.status, 202);
  }

  // 直接置为待处理，避免 mock worker 立刻处理掉；想法专家的条目暂时用 SQL 模拟。
  const db = getDb();
  db.prepare("UPDATE entries SET status = 'pending' WHERE id = ?").run('x:tweet:inbox-knowledge-1');
  db.prepare("UPDATE entries SET status = 'pending', agent_id = 'idea' WHERE id = ?").run('x:tweet:inbox-idea-1');
  store.createProposal({
    id: 'proposal-inbox-test',
    type: 'l1_create',
    payload: { name: '收件箱测试分类', description: '', reason: '测试全局收件箱' }
  });

  const inbox = await api('/api/inbox');
  assert.equal(inbox.status, 200);
  assert.ok(inbox.data.entries.some((item) => item.id === 'x:tweet:inbox-knowledge-1'));
  assert.ok(inbox.data.entries.some((item) => item.id === 'x:tweet:inbox-idea-1'));
  assert.ok(inbox.data.entries.every((item) => ['pending', 'processing'].includes(item.status)));
  assert.ok(inbox.data.proposals.some((item) => item.id === 'proposal-inbox-test'));
  assert.ok(inbox.data.byAgent.some((item) => item.agent_id === 'knowledge' && item.count >= 1));
  assert.ok(inbox.data.byAgent.some((item) => item.agent_id === 'idea' && item.count >= 1));
  assert.equal(inbox.data.counts.entries, inbox.data.entriesTotal);
  assert.equal(inbox.data.counts.proposals, inbox.data.proposals.length);

  // 状态接口带全局收件箱计数，且不受 agent_id 过滤影响。
  const status = await api('/api/status?agent_id=knowledge');
  assert.equal(status.data.inbox.total, inbox.data.counts.total);
  assert.ok(status.data.inbox.proposals >= 1);

  // 批准后提案离开收件箱。
  const approved = await api('/api/proposals/proposal-inbox-test/approve', { method: 'POST', body: {} });
  assert.equal(approved.status, 200);
  const after = await api('/api/inbox');
  assert.ok(!after.data.proposals.some((item) => item.id === 'proposal-inbox-test'));

  store.archiveCategory(approved.data.category.key, { targetKey: 'ai', actor: 'user' });
  await purgeEntry('x:tweet:inbox-knowledge-1');
  await purgeEntry('x:tweet:inbox-idea-1');
});

test('idea coach analyzes idea entries and records a trace', async () => {
  const knowledgeBefore = (await api('/api/status?agent_id=knowledge')).data.stats.total;
  const created = await api('/ingest', {
    method: 'POST',
    body: {
      ...capture('x:tweet:idea-1', '如果个人助理按专家拆分，每个专家应该有自己的数据范围。', 'full'),
      agentId: 'idea'
    }
  });
  assert.equal(created.status, 202);
  assert.equal(created.data.agentId, 'idea');

  const analyzed = await waitStatus('x:tweet:idea-1', ['ready']);
  assert.equal(analyzed.agent_id, 'idea');
  assert.equal(analyzed.title, '想法梳理标题');
  assert.equal(analyzed.summary, '这是一条想法梳理摘要。');
  assert.equal(analyzed.processing_mode, 'full');
  assert.equal(analyzed.category_l1, 'inbox');
  assert.equal(
    analyzed.analysis.refined_statement,
    '如果把知识库当作个人助理的底座，就需要让每个专家拥有独立的数据范围。'
  );
  assert.deepEqual(analyzed.analysis.assumptions, ['用户会持续记录想法']);
  assert.deepEqual(analyzed.analysis.questions, ['哪些想法值得长期跟踪？']);
  assert.deepEqual(analyzed.analysis.next_steps, ['先手动验证一周']);
  assert.equal(analyzed.analysis.stage, 'exploring');
  assert.ok(analyzed.tags.includes('想法'));

  // 知识管家的统计不受想法条目影响。
  const knowledgeAfter = (await api('/api/status?agent_id=knowledge')).data.stats.total;
  assert.equal(knowledgeAfter, knowledgeBefore);
  const ideaStats = (await api('/api/status?agent_id=idea')).data.stats;
  assert.equal(ideaStats.total, 1);

  const runs = await api('/api/runs?entry_id=' + encodeURIComponent('x:tweet:idea-1'));
  const ideaRun = runs.data.items.find((run) => run.task === 'idea');
  assert.ok(ideaRun);
  assert.equal(ideaRun.agent_id, 'idea');
  assert.equal(ideaRun.status, 'done');
  assert.equal(ideaRun.prompt_version, 'idea.v2');
  assert.equal(ideaRun.output.stage, 'exploring');

  await purgeEntry('x:tweet:idea-1');
});

test('expert questions wait in the inbox and answers feed the next run', async () => {
  const id = 'x:tweet:idea-question-1';
  const prompts = [];
  let ideaRuns = 0;
  setMockHandler(({ task, prompt }) => {
    if (task !== 'idea') return defaultMockHandler({ task, prompt });
    const base = defaultMockHandler({ task, prompt });
    prompts.push(prompt);
    ideaRuns += 1;
    if (ideaRuns === 1) {
      return {
        ...base,
        needs_user: {
          question: '这条想法更想做成产品还是先写篇文章？',
          options: ['做成产品', '先写篇文章']
        }
      };
    }
    return {
      ...base,
      title: '结合回答后的想法标题',
      // 模型重复问同一个问题时应被抑制，不再生成新的待回答提案。
      needs_user: {
        question: '这条想法更想做成产品还是先写篇文章？',
        options: ['做成产品', '先写篇文章']
      }
    };
  });
  try {
    await api('/ingest', {
      method: 'POST',
      body: {
        ...capture(id, '想法：把个人助理做成长期项目，但还没决定形态。', 'full'),
        agentId: 'idea'
      }
    });

    const question = await waitFor(async () => {
      const pending = (await api('/api/proposals?status=pending')).data.proposals;
      return pending.find((item) => item.type === 'agent_question' && item.payload.entry_id === id) || null;
    });
    assert.equal(question.payload.agent_id, 'idea');
    assert.equal(question.payload.title, '想法梳理标题');
    assert.equal(question.payload.question, '这条想法更想做成产品还是先写篇文章？');
    assert.deepEqual(question.payload.options, ['做成产品', '先写篇文章']);
    assert.ok(question.run_id);
    const run = await api(`/api/runs/${encodeURIComponent(question.run_id)}`);
    assert.equal(run.data.run.output.needs_user, true);

    const inbox = await api('/api/inbox');
    assert.ok(inbox.data.proposals.some((item) => item.id === question.id));

    const invalid = await api(`/api/proposals/${question.id}/answer`, {
      method: 'POST',
      body: { answer: '不在选项里' }
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.data.error.code, 'not_option');

    const wrongAction = await api(`/api/proposals/${question.id}/choose`, {
      method: 'POST',
      body: { agent_id: 'idea' }
    });
    assert.equal(wrongAction.status, 400);

    const answered = await api(`/api/proposals/${question.id}/answer`, {
      method: 'POST',
      body: { answer: '做成产品' }
    });
    assert.equal(answered.status, 200);
    assert.equal(answered.data.proposal.status, 'approved');
    assert.equal(answered.data.proposal.resolution.answer, '做成产品');
    assert.ok(answered.data.entry.notes.some((note) => note.body.includes('做成产品')));

    const rerun = await waitStatus(id, ['ready']);
    assert.equal(rerun.title, '结合回答后的想法标题');
    assert.equal(prompts.length, 2);
    assert.match(prompts[1], /用户已经回答过的问题/);
    assert.match(prompts[1], /做成产品/);

    const pendingAfter = (await api('/api/proposals?status=pending')).data.proposals.filter(
      (item) => item.type === 'agent_question' && item.payload.entry_id === id
    );
    assert.equal(pendingAfter.length, 0);

    const runs = await api('/api/runs?entry_id=' + encodeURIComponent(id));
    const ideaRunList = runs.data.items.filter((item) => item.task === 'idea');
    assert.equal(ideaRunList.length, 2);
    assert.ok(ideaRunList.every((item) => item.prompt_version === 'idea.v2'));
    assert.equal(ideaRunList.filter((item) => item.output.needs_user).length, 1);

    // 改派会拒绝旧专家待回答的问题。
    const secondId = 'x:tweet:idea-question-2';
    ideaRuns = 0;
    await api('/ingest', {
      method: 'POST',
      body: {
        ...capture(secondId, '想法：先做一个最小版本的个人助理。', 'full'),
        agentId: 'idea'
      }
    });
    const secondQuestion = await waitFor(async () => {
      const pending = (await api('/api/proposals?status=pending')).data.proposals;
      return pending.find((item) => item.type === 'agent_question' && item.payload.entry_id === secondId) || null;
    });
    const reassigned = await api(`/api/entries/${encodeURIComponent(secondId)}`, {
      method: 'PATCH',
      body: { agent_id: 'knowledge' }
    });
    assert.equal(reassigned.status, 200);
    const secondAfter = (await api('/api/proposals')).data.proposals.find(
      (item) => item.id === secondQuestion.id
    );
    assert.equal(secondAfter.status, 'rejected');
  } finally {
    setMockHandler(defaultMockHandler);
    await purgeEntry(id);
    await purgeEntry('x:tweet:idea-question-2');
  }
});

test('low-confidence results ask whether to keep or retry', async () => {
  const keepId = 'x:tweet:idea-low-confidence-1';
  const retryId = 'x:tweet:idea-low-confidence-2';
  const prompts = [];
  let ideaRuns = 0;
  setMockHandler(({ task, prompt }) => {
    if (task !== 'idea') return defaultMockHandler({ task, prompt });
    const base = defaultMockHandler({ task, prompt });
    prompts.push(prompt);
    ideaRuns += 1;
    if (ideaRuns === 1) return { ...base, confidence: 0.4 };
    return { ...base, title: '重试后的想法标题', confidence: 0.9 };
  });
  try {
    await api('/ingest', {
      method: 'POST',
      body: {
        ...capture(keepId, '想法：把收藏夹变成一个可以对话的助理。', 'full'),
        agentId: 'idea'
      }
    });
    const keepQuestion = await waitFor(async () => {
      const pending = (await api('/api/proposals?status=pending')).data.proposals;
      return pending.find((item) => item.type === 'agent_question' && item.payload.entry_id === keepId) || null;
    });
    assert.equal(keepQuestion.payload.question, '这次梳理的把握不大，你想怎么处理？');
    assert.deepEqual(keepQuestion.payload.options, ['保留这次结果', '重新整理一次']);
    assert.equal(keepQuestion.payload.keep_option, '保留这次结果');

    const kept = await api(`/api/proposals/${keepQuestion.id}/answer`, {
      method: 'POST',
      body: { answer: '保留这次结果' }
    });
    assert.equal(kept.status, 200);
    assert.equal(kept.data.entry.status, 'ready');
    assert.equal(ideaRuns, 1);

    ideaRuns = 0;
    await api('/ingest', {
      method: 'POST',
      body: {
        ...capture(retryId, '想法：把每周回顾做成自动生成的简报。', 'full'),
        agentId: 'idea'
      }
    });
    const retryQuestion = await waitFor(async () => {
      const pending = (await api('/api/proposals?status=pending')).data.proposals;
      return pending.find((item) => item.type === 'agent_question' && item.payload.entry_id === retryId) || null;
    });
    const retried = await api(`/api/proposals/${retryQuestion.id}/answer`, {
      method: 'POST',
      body: { answer: '重新整理一次' }
    });
    assert.equal(retried.status, 200);
    const rerun = await waitStatus(retryId, ['ready']);
    assert.equal(rerun.title, '重试后的想法标题');
    assert.equal(ideaRuns, 2);
    assert.match(prompts[prompts.length - 1], /重新整理一次/);
  } finally {
    setMockHandler(defaultMockHandler);
    await purgeEntry(keepId);
    await purgeEntry(retryId);
  }
});

test('assistant home groups ideas by stage for follow-up', async () => {
  const actionableId = 'x:tweet:idea-followup-1';
  const validatingId = 'x:tweet:idea-followup-2';
  setMockHandler(({ task, prompt }) => {
    if (task !== 'idea') return defaultMockHandler({ task, prompt });
    const base = defaultMockHandler({ task, prompt });
    if (String(prompt).includes('要落地的想法')) {
      return {
        ...base,
        title: '可落地的想法',
        stage: 'actionable',
        next_steps: ['写一版原型'],
        questions: ['先做哪个场景？'],
        confidence: 0.9
      };
    }
    return {
      ...base,
      title: '还在验证的想法',
      stage: 'validating',
      next_steps: ['找三个人聊聊'],
      confidence: 0.9
    };
  });
  try {
    await api('/ingest', {
      method: 'POST',
      body: {
        ...capture(actionableId, '要落地的想法：先做最小个人助理。', 'full'),
        agentId: 'idea'
      }
    });
    await waitStatus(actionableId, ['ready']);
    await api('/ingest', {
      method: 'POST',
      body: {
        ...capture(validatingId, '还在验证的想法：先找用户聊聊。', 'full'),
        agentId: 'idea'
      }
    });
    await waitStatus(validatingId, ['ready']);

    const overview = await api('/api/assistant');
    const ideas = overview.data.ideas;
    assert.ok(ideas.counts.total >= 2);
    assert.ok(ideas.counts.actionable >= 1);
    assert.ok(ideas.counts.validating >= 1);
    const actionable = ideas.groups.find((group) => group.stage === 'actionable');
    const item = actionable.items.find((entry) => entry.entry_id === actionableId);
    assert.ok(item);
    assert.equal(item.title, '可落地的想法');
    assert.deepEqual(item.next_steps, ['写一版原型']);
    assert.deepEqual(item.questions, ['先做哪个场景？']);
    assert.equal(ideas.groups[0].stage, 'actionable');
    assert.match(ideas.summary, /个可以行动/);
  } finally {
    setMockHandler(defaultMockHandler);
    await purgeEntry(actionableId);
    await purgeEntry(validatingId);
  }
});

test('idea follow-up can be snoozed, archived and restored', async () => {
  const id = 'x:tweet:idea-followup-state-1';
  const knowledgeId = 'x:tweet:idea-followup-not-idea-1';
  const baseline = (await api('/api/assistant')).data.ideas.counts;
  try {
    await api('/ingest', {
      method: 'POST',
      body: {
        ...capture(id, '值得验证的想法：先做最小个人助理。', 'full'),
        agentId: 'idea'
      }
    });
    await waitStatus(id, ['ready']);

    const active = (await api('/api/assistant')).data.ideas;
    assert.equal(active.counts.total, baseline.total + 1);
    assert.ok(active.groups.flatMap((group) => group.items).some((item) => item.entry_id === id));

    const snoozed = await api(`/api/entries/${encodeURIComponent(id)}/idea/follow-up`, {
      method: 'POST',
      body: { action: 'snooze' }
    });
    assert.equal(snoozed.status, 200);
    assert.equal(snoozed.data.entry.analysis.follow_up.archived, false);
    assert.ok(snoozed.data.entry.analysis.follow_up.snoozed_until > new Date().toISOString());

    const afterSnooze = (await api('/api/assistant')).data.ideas;
    assert.equal(afterSnooze.counts.total, baseline.total);
    assert.equal(afterSnooze.counts.hidden, baseline.hidden + 1);
    assert.match(afterSnooze.summary, /已暂缓或归档/);
    assert.ok(
      afterSnooze.hidden_items.some(
        (item) => item.entry_id === id && item.paused === 'snoozed' && item.snoozed_until
      )
    );

    // 重新整理后跟进状态保留。
    const reprocess = await api(`/api/entries/${encodeURIComponent(id)}/process`, {
      method: 'POST',
      body: { mode: 'full' }
    });
    assert.equal(reprocess.status, 200);
    const reanalyzed = await waitStatus(id, ['ready']);
    assert.ok(reanalyzed.analysis.follow_up.snoozed_until);

    const archived = await api(`/api/entries/${encodeURIComponent(id)}/idea/follow-up`, {
      method: 'POST',
      body: { action: 'archive' }
    });
    assert.equal(archived.status, 200);
    assert.equal(archived.data.entry.analysis.follow_up.archived, true);
    const afterArchive = (await api('/api/assistant')).data.ideas;
    assert.equal(afterArchive.counts.total, baseline.total);
    assert.ok(
      afterArchive.hidden_items.some((item) => item.entry_id === id && item.paused === 'archived')
    );

    const restored = await api(`/api/entries/${encodeURIComponent(id)}/idea/follow-up`, {
      method: 'POST',
      body: { action: 'restore' }
    });
    assert.equal(restored.status, 200);
    assert.equal(restored.data.entry.analysis.follow_up.archived, false);
    assert.equal(restored.data.entry.analysis.follow_up.snoozed_until, null);
    const afterRestore = (await api('/api/assistant')).data.ideas;
    assert.equal(afterRestore.counts.total, baseline.total + 1);
    assert.equal(afterRestore.counts.hidden, baseline.hidden);
    assert.ok(!afterRestore.hidden_items.some((item) => item.entry_id === id));

    const invalid = await api(`/api/entries/${encodeURIComponent(id)}/idea/follow-up`, {
      method: 'POST',
      body: { action: 'later' }
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.data.error.code, 'bad_action');

    await api('/ingest', {
      method: 'POST',
      body: capture(knowledgeId, '不是想法的内容。', 'save')
    });
    const notIdea = await api(`/api/entries/${encodeURIComponent(knowledgeId)}/idea/follow-up`, {
      method: 'POST',
      body: { action: 'snooze' }
    });
    assert.equal(notIdea.status, 400);
    assert.equal(notIdea.data.error.code, 'not_idea');
  } finally {
    await purgeEntry(id);
    await purgeEntry(knowledgeId);
  }
});

test('an idea can be converted into a task entry', async () => {
  const id = 'x:tweet:idea-convert-1';
  const knowledgeId = 'x:tweet:idea-convert-not-idea-1';
  const taskId = `${id}-task`;
  try {
    await api('/ingest', {
      method: 'POST',
      body: {
        ...capture(id, '可执行的想法：把知识库改成任务清单。', 'full'),
        agentId: 'idea'
      }
    });
    const idea = await waitStatus(id, ['ready']);
    assert.equal(idea.analysis.stage, 'exploring');
    assert.equal(idea.analysis.next_steps[0], '先手动验证一周');

    const converted = await api(`/api/entries/${encodeURIComponent(id)}/idea/convert`, {
      method: 'POST',
      body: {}
    });
    assert.equal(converted.status, 200);
    assert.equal(converted.data.task_entry_id, taskId);
    assert.equal(converted.data.created, true);
    assert.equal(converted.data.entry.analysis.follow_up.converted_task_id, taskId);

    const task = await waitStatus(taskId, ['ready']);
    assert.equal(task.agent_id, 'task');
    assert.equal(task.analysis.tasks.length, 2);

    const stored = getDb().prepare('SELECT text, source_type FROM captures WHERE id = ?').get(taskId);
    assert.equal(stored.source_type, 'note');
    assert.match(stored.text, /核心想法/);
    assert.match(stored.text, /先手动验证一周/);

    const ideas = (await api('/api/assistant')).data.ideas;
    const item = ideas.groups.flatMap((group) => group.items).find((entry) => entry.entry_id === id);
    assert.equal(item.converted_task_id, taskId);

    // 重复转换是幂等的，不会创建第二个任务。
    const again = await api(`/api/entries/${encodeURIComponent(id)}/idea/convert`, {
      method: 'POST',
      body: {}
    });
    assert.equal(again.status, 200);
    assert.equal(again.data.created, false);
    assert.equal(again.data.task_entry_id, taskId);

    // 暂缓后仍保留任务链接。
    const snoozed = await api(`/api/entries/${encodeURIComponent(id)}/idea/follow-up`, {
      method: 'POST',
      body: { action: 'snooze' }
    });
    assert.equal(snoozed.data.entry.analysis.follow_up.converted_task_id, taskId);

    // 只有想法条目可以转换。
    await api('/ingest', {
      method: 'POST',
      body: capture(knowledgeId, '不是想法的内容。', 'save')
    });
    const notIdea = await api(`/api/entries/${encodeURIComponent(knowledgeId)}/idea/convert`, {
      method: 'POST',
      body: {}
    });
    assert.equal(notIdea.status, 400);
    assert.equal(notIdea.data.error.code, 'not_idea');

    // 对应任务在回收站时拒绝再次转换。
    await api(`/api/entries/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      body: { deleted: true }
    });
    const inTrash = await api(`/api/entries/${encodeURIComponent(id)}/idea/convert`, {
      method: 'POST',
      body: {}
    });
    assert.equal(inTrash.status, 409);
    assert.equal(inTrash.data.error.code, 'task_in_trash');
  } finally {
    await purgeEntry(taskId);
    await purgeEntry(id);
    await purgeEntry(knowledgeId);
  }
});

test('assistant home aggregates local health trends', async () => {
  const ids = ['x:tweet:health-trend-1', 'x:tweet:health-trend-2', 'x:tweet:health-trend-3'];
  const texts = [
    '昨晚睡眠 7.5 小时，体重 72.3 kg，跑步 30 分钟。',
    '睡眠 8 小时，体重 71.8 kg，运动 40 分钟，8500 步。',
    '静息心率 62 bpm。'
  ];
  try {
    for (let index = 0; index < ids.length; index += 1) {
      await api('/ingest', {
        method: 'POST',
        body: {
          ...capture(ids[index], texts[index], 'full'),
          agentId: 'health'
        }
      });
      await waitStatus(ids[index], ['ready']);
    }
    const day = 24 * 60 * 60 * 1000;
    const updateCreatedAt = getDb().prepare('UPDATE entries SET created_at = ? WHERE id = ?');
    updateCreatedAt.run(new Date(Date.now() - 3 * day).toISOString(), ids[0]);
    updateCreatedAt.run(new Date(Date.now() - 2 * day).toISOString(), ids[1]);
    updateCreatedAt.run(new Date(Date.now() - 1 * day).toISOString(), ids[2]);

    const overview = await api('/api/assistant');
    const health = overview.data.health;
    assert.equal(health.local_only, true);
    assert.equal(health.week.entries, 3);
    const byType = Object.fromEntries(health.week.metrics.map((metric) => [metric.type, metric]));
    assert.equal(byType.sleep.count, 2);
    assert.equal(byType.sleep.average, 7.8);
    assert.equal(byType.sleep.unit, '小时');
    assert.equal(byType.sleep.latest_entry_id, ids[1]);
    assert.equal(byType.weight.latest, 71.8);
    assert.equal(byType.weight.change, -0.5);
    assert.equal(byType.weight.latest_entry_id, ids[1]);
    assert.equal(byType.exercise.total, 70);
    assert.equal(byType.steps.total, 8500);
    assert.equal(byType.heart_rate.average, 62);
    assert.match(health.summary, /睡眠平均 7.8 小时/);
    assert.match(health.summary, /运动共 70 分钟/);
  } finally {
    for (const id of ids) await purgeEntry(id);
  }
});

test('assistant brief assembles local task, idea and health context', async () => {
  const taskId = 'x:tweet:assistant-brief-task-1';
  const ideaId = 'x:tweet:assistant-brief-idea-1';
  const healthId = 'x:tweet:assistant-brief-health-1';
  const ideaTaskId = `${ideaId}-task`;
  setMockHandler(({ task, prompt }) => {
    if (task !== 'idea') return defaultMockHandler({ task, prompt });
    return {
      ...defaultMockHandler({ task, prompt }),
      title: '可落地的想法',
      stage: 'actionable',
      next_steps: ['写一版原型'],
      confidence: 0.9
    };
  });
  try {
    await api('/ingest', {
      method: 'POST',
      body: {
        ...capture(taskId, '周五前完成部署，记得补测试。', 'full'),
        agentId: 'task'
      }
    });
    await waitStatus(taskId, ['ready']);
    await api('/ingest', {
      method: 'POST',
      body: {
        ...capture(ideaId, '要落地的想法：先做最小个人助理。', 'full'),
        agentId: 'idea'
      }
    });
    await waitStatus(ideaId, ['ready']);
    await api('/ingest', {
      method: 'POST',
      body: {
        ...capture(healthId, '昨晚睡眠 7.5 小时，体重 72.3 kg。', 'full'),
        agentId: 'health'
      }
    });
    await waitStatus(healthId, ['ready']);

    const converted = await api(`/api/entries/${encodeURIComponent(ideaId)}/idea/convert`, {
      method: 'POST',
      body: {}
    });
    assert.equal(converted.status, 200);
    await waitStatus(ideaTaskId, ['ready']);

    const callsBefore = llmCalls.length;
    const brief = await api('/api/assistant/brief');
    assert.equal(brief.status, 200);
    assert.ok(brief.data.generated_at);
    const md = brief.data.markdown;
    assert.match(md, /^# 个人助理简报/);
    assert.match(md, /## 概览/);
    assert.match(md, /## 行动焦点/);
    assert.match(md, /整理本周回顾/);
    assert.match(md, /## 想法跟进/);
    assert.match(md, /可落地的想法/);
    assert.match(md, /写一版原型/);
    assert.match(md, /（已转为任务）/);
    assert.match(md, /## 健康趋势/);
    assert.match(md, /睡眠/);
    assert.match(md, /不构成医疗建议/);
    // 健康原文只留在本机，不进简报。
    assert.doesNotMatch(md, /昨晚睡眠/);
    // 简报只做本地拼装，不调用模型。
    assert.equal(llmCalls.length, callsBefore);
  } finally {
    setMockHandler(defaultMockHandler);
    await purgeEntry(ideaTaskId);
    await purgeEntry(taskId);
    await purgeEntry(ideaId);
    await purgeEntry(healthId);
  }
});

test('assistant weekly review aggregates local activity without calling the model', async () => {
  const taskId = 'x:tweet:assistant-review-task-1';
  const ideaId = 'x:tweet:assistant-review-idea-1';
  const healthId = 'x:tweet:assistant-review-health-1';
  let caseId = null;
  setMockHandler(({ task, prompt }) => {
    if (task !== 'idea') return defaultMockHandler({ task, prompt });
    return { ...defaultMockHandler({ task, prompt }), stage: 'actionable' };
  });
  try {
    await api('/ingest', {
      method: 'POST',
      body: {
        ...capture(taskId, '周五前完成部署，记得补测试。', 'full'),
        agentId: 'task'
      }
    });
    await waitStatus(taskId, ['ready']);
    const completed = await api(`/api/entries/${encodeURIComponent(taskId)}/tasks/0/complete`, {
      method: 'POST',
      body: {}
    });
    assert.equal(completed.status, 200);

    await api('/ingest', {
      method: 'POST',
      body: {
        ...capture(ideaId, '要落地的想法：先做最小个人助理。', 'full'),
        agentId: 'idea'
      }
    });
    await waitStatus(ideaId, ['ready']);

    await api('/ingest', {
      method: 'POST',
      body: {
        ...capture(healthId, '昨晚睡眠 7.5 小时，体重 72.3 kg。', 'full'),
        agentId: 'health'
      }
    });
    await waitStatus(healthId, ['ready']);

    const createdCase = await api('/api/cases', {
      method: 'POST',
      body: { title: '每周回顾案例标记', question: '回顾能否聚合案例变化？' }
    });
    assert.equal(createdCase.status, 201);
    caseId = createdCase.data.case.id;
    const note = await api(`/api/cases/${caseId}/notes`, {
      method: 'POST',
      body: { body: '这条案例笔记不应出现在回顾里。' }
    });
    assert.equal(note.status, 201);

    const callsBefore = llmCalls.length;
    const res = await api('/api/assistant/review');
    assert.equal(res.status, 200);
    assert.ok(res.data.generated_at);
    const { review, markdown } = res.data;
    assert.equal(review.local_only, true);
    assert.equal(review.days, 7);
    assert.equal(review.compare.days, 7);
    assert.ok(Number.isInteger(review.compare.tasks_completed));
    assert.ok(review.compare.tasks_completed >= 1);
    assert.ok(review.entries.count >= 3);
    assert.ok(review.tasks.completed_count >= 1);
    assert.ok(
      review.tasks.items.some(
        (item) => item.title === '完成任务回顾管家 v0' && item.entry_id === taskId
      )
    );
    assert.ok(review.ideas.items.some((item) => item.entry_id === ideaId));
    assert.ok(review.cases.items.some((item) => item.id === caseId && item.is_new));
    assert.ok(review.cases.created_count >= 1);
    assert.ok(review.cases.updated_count >= 1);
    assert.ok(review.cases.notes_count >= 1);
    assert.ok(review.health.metrics.some((metric) => metric.type === 'sleep'));

    assert.match(markdown, /^# 每周回顾/);
    assert.match(markdown, /## 概览/);
    assert.match(markdown, /较上周/);
    assert.match(markdown, /## 本周完成/);
    assert.match(markdown, /完成任务回顾管家 v0/);
    assert.match(markdown, /## 新想法/);
    assert.match(markdown, /想法梳理标题/);
    assert.match(markdown, /可以行动/);
    assert.match(markdown, /## 案例变化/);
    assert.match(markdown, /每周回顾案例标记/);
    assert.match(markdown, /## 健康趋势/);
    assert.match(markdown, /睡眠/);
    // 案例笔记和健康原文只留在本机，不进入回顾。
    assert.doesNotMatch(markdown, /这条案例笔记不应出现在回顾里/);
    assert.doesNotMatch(JSON.stringify(review), /这条案例笔记不应出现在回顾里/);
    assert.doesNotMatch(markdown, /昨晚睡眠/);
    // 回顾只做本地汇总，不调用模型。
    assert.equal(llmCalls.length, callsBefore);

    const overview = await api('/api/assistant');
    assert.ok(overview.data.review?.tasks);

    // 对比统计上一个 7 天窗口：把一条完成记录挪到 8 天前，差值应减少 1。
    const previousTaskId = 'x:tweet:assistant-review-task-prev-1';
    await api('/ingest', {
      method: 'POST',
      body: {
        ...capture(previousTaskId, '上周完成的任务，用于验证对比。', 'full'),
        agentId: 'task'
      }
    });
    await waitStatus(previousTaskId, ['ready']);
    await api(`/api/entries/${encodeURIComponent(previousTaskId)}/tasks/0/complete`, {
      method: 'POST',
      body: {}
    });
    const previousRow = getDb()
      .prepare('SELECT analysis_json FROM entries WHERE id = ?')
      .get(previousTaskId);
    const previousAnalysis = JSON.parse(previousRow.analysis_json);
    previousAnalysis.tasks[0].done_at = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    getDb()
      .prepare('UPDATE entries SET analysis_json = ? WHERE id = ?')
      .run(JSON.stringify(previousAnalysis), previousTaskId);
    const compared = await api('/api/assistant/review');
    assert.equal(compared.data.review.tasks.completed_count, review.tasks.completed_count);
    assert.equal(
      compared.data.review.compare.tasks_completed,
      review.compare.tasks_completed - 1
    );

    // 下周建议：逾期行动项、可行动想法和停滞案例都在本地汇总。
    const overdue = await api(`/api/entries/${encodeURIComponent(taskId)}/tasks/1/update`, {
      method: 'POST',
      body: { due: dateOffset(-1) }
    });
    assert.equal(overdue.status, 200);
    getDb()
      .prepare('UPDATE cases SET updated_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(), caseId);
    const followUpReview = await api('/api/assistant/review');
    const nextReview = followUpReview.data.review;
    assert.ok(nextReview.followups.tasks_overdue >= 1);
    assert.ok(nextReview.followups.ideas_actionable >= 1);
    assert.ok(nextReview.followups.cases_stale >= 1);
    assert.ok(nextReview.next_steps.some((step) => step.includes('逾期')));
    assert.match(followUpReview.data.markdown, /## 下周建议/);
    assert.match(followUpReview.data.markdown, /已逾期的行动项/);
    assert.match(followUpReview.data.markdown, /可以行动/);
    assert.match(followUpReview.data.markdown, /没有更新/);
    const followUpOverview = await api('/api/assistant');
    assert.ok(followUpOverview.data.counts.casesStale >= 1);
  } finally {
    setMockHandler(defaultMockHandler);
    await purgeEntry('x:tweet:assistant-review-task-prev-1');
    if (caseId) await api(`/api/cases/${caseId}`, { method: 'DELETE' });
    await purgeEntry(taskId);
    await purgeEntry(ideaId);
    await purgeEntry(healthId);
  }
});

test('task review extracts action items and records a trace', async () => {
  const knowledgeBefore = (await api('/api/status?agent_id=knowledge')).data.stats.total;
  const created = await api('/ingest', {
    method: 'POST',
    body: {
      ...capture('x:tweet:task-1', '周五前完成部署，记得补测试，然后整理本周回顾。', 'full'),
      agentId: 'task'
    }
  });
  assert.equal(created.status, 202);
  assert.equal(created.data.agentId, 'task');

  const analyzed = await waitStatus('x:tweet:task-1', ['ready']);
  assert.equal(analyzed.agent_id, 'task');
  assert.equal(analyzed.title, '任务回顾标题');
  assert.equal(analyzed.summary, '这是一条任务回顾摘要。');
  assert.equal(analyzed.category_l1, 'inbox');
  assert.equal(analyzed.analysis.tasks.length, 2);
  assert.equal(analyzed.analysis.tasks[0].title, '完成任务回顾管家 v0');
  assert.equal(analyzed.analysis.tasks[0].due, '2026-12-05');
  assert.equal(analyzed.analysis.tasks[0].priority, 'high');
  assert.equal(analyzed.analysis.tasks[0].next_action, '先补测试');
  assert.equal(analyzed.analysis.review_summary, '当前有 2 个行动项，优先完成任务回顾管家。');
  assert.ok(analyzed.tags.includes('任务'));

  const taskStats = (await api('/api/status?agent_id=task')).data.stats;
  assert.equal(taskStats.total, 1);
  const knowledgeAfter = (await api('/api/status?agent_id=knowledge')).data.stats.total;
  assert.equal(knowledgeAfter, knowledgeBefore);

  const runs = await api('/api/runs?entry_id=' + encodeURIComponent('x:tweet:task-1'));
  const taskRun = runs.data.items.find((run) => run.task === 'task');
  assert.ok(taskRun);
  assert.equal(taskRun.agent_id, 'task');
  assert.equal(taskRun.status, 'done');
  assert.equal(taskRun.prompt_version, 'task.v2');
  assert.equal(taskRun.output.task_count, 2);

  await purgeEntry('x:tweet:task-1');
});

test('task items can be completed and stay completed after re-analysis', async () => {
  const id = 'x:tweet:task-done-1';
  const taskGroups = (brief) => [
    ...(brief.groups?.overdue || []),
    ...(brief.groups?.today || []),
    ...(brief.groups?.upcoming || []),
    ...(brief.groups?.unscheduled || [])
  ];
  try {
    await api('/ingest', {
      method: 'POST',
      body: {
        ...capture(id, '周五前完成部署，记得补测试，然后整理本周回顾。', 'full'),
        agentId: 'task'
      }
    });
    const analyzed = await waitStatus(id, ['ready']);
    assert.equal(analyzed.analysis.tasks[0].done, false);

    const beforeItems = taskGroups((await api('/api/assistant')).data.tasks.week).filter(
      (item) => item.entry_id === id
    );
    assert.equal(beforeItems.length, 2);
    const target = beforeItems.find((item) => item.index === 0);
    assert.ok(target);

    const completed = await api(`/api/entries/${encodeURIComponent(id)}/tasks/0/complete`, {
      method: 'POST',
      body: { done: true }
    });
    assert.equal(completed.status, 200);
    assert.equal(completed.data.entry.analysis.tasks[0].done, true);
    assert.ok(completed.data.entry.analysis.tasks[0].done_at);

    const afterOverview = (await api('/api/assistant')).data;
    const afterItems = taskGroups(afterOverview.tasks.week).filter((item) => item.entry_id === id);
    assert.equal(afterItems.length, 1);
    assert.equal(afterItems[0].title, '整理本周回顾');
    assert.match(afterOverview.tasks.week.summary, /近 7 天完成 1 项/);

    // 重新整理后，完成状态按标题和截止日期保留。
    const reprocess = await api(`/api/entries/${encodeURIComponent(id)}/process`, {
      method: 'POST',
      body: { mode: 'full' }
    });
    assert.equal(reprocess.status, 200);
    const reanalyzed = await waitStatus(id, ['ready']);
    assert.equal(reanalyzed.analysis.tasks[0].done, true);
    assert.ok(reanalyzed.analysis.tasks[0].done_at);

    const invalid = await api(`/api/entries/${encodeURIComponent(id)}/tasks/9/complete`, {
      method: 'POST',
      body: { done: true }
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.data.error.code, 'bad_task_index');

    const reopened = await api(`/api/entries/${encodeURIComponent(id)}/tasks/0/complete`, {
      method: 'POST',
      body: { done: false }
    });
    assert.equal(reopened.status, 200);
    assert.equal(reopened.data.entry.analysis.tasks[0].done, false);
    assert.equal(reopened.data.entry.analysis.tasks[0].done_at, null);
  } finally {
    await purgeEntry(id);
  }
});

test('task items can be rescheduled and keep edits after re-analysis', async () => {
  const id = 'x:tweet:task-edit-1';
  const knowledgeId = 'x:tweet:task-edit-not-task-1';
  try {
    await api('/ingest', {
      method: 'POST',
      body: {
        ...capture(id, '周五前完成部署，记得补测试，然后整理本周回顾。', 'full'),
        agentId: 'task'
      }
    });
    await waitStatus(id, ['ready']);

    const callsBefore = llmCalls.length;
    const updated = await api(`/api/entries/${encodeURIComponent(id)}/tasks/0/update`, {
      method: 'POST',
      body: { due: '2026-12-20', priority: 'low' }
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.entry.analysis.tasks[0].due, '2026-12-20');
    assert.equal(updated.data.entry.analysis.tasks[0].priority, 'low');
    assert.ok(updated.data.entry.analysis.tasks[0].edited_at);
    assert.equal(llmCalls.length, callsBefore);

    await api(`/api/entries/${encodeURIComponent(id)}/tasks/0/complete`, {
      method: 'POST',
      body: { done: true }
    });

    const badDue = await api(`/api/entries/${encodeURIComponent(id)}/tasks/0/update`, {
      method: 'POST',
      body: { due: '2026-02-30' }
    });
    assert.equal(badDue.status, 400);
    assert.equal(badDue.data.error.code, 'bad_due');

    const badPriority = await api(`/api/entries/${encodeURIComponent(id)}/tasks/0/update`, {
      method: 'POST',
      body: { priority: 'urgent' }
    });
    assert.equal(badPriority.status, 400);
    assert.equal(badPriority.data.error.code, 'bad_priority');

    const noFields = await api(`/api/entries/${encodeURIComponent(id)}/tasks/0/update`, {
      method: 'POST',
      body: {}
    });
    assert.equal(noFields.status, 400);
    assert.equal(noFields.data.error.code, 'no_fields');

    // 重新整理后，手动改过的截止日期、优先级和完成状态都保留。
    const reprocess = await api(`/api/entries/${encodeURIComponent(id)}/process`, {
      method: 'POST',
      body: { mode: 'full' }
    });
    assert.equal(reprocess.status, 200);
    const reanalyzed = await waitStatus(id, ['ready']);
    assert.equal(reanalyzed.analysis.tasks[0].due, '2026-12-20');
    assert.equal(reanalyzed.analysis.tasks[0].priority, 'low');
    assert.ok(reanalyzed.analysis.tasks[0].edited_at);
    assert.equal(reanalyzed.analysis.tasks[0].done, true);

    const cleared = await api(`/api/entries/${encodeURIComponent(id)}/tasks/0/update`, {
      method: 'POST',
      body: { due: '' }
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.entry.analysis.tasks[0].due, '');

    await api('/ingest', {
      method: 'POST',
      body: capture(knowledgeId, '不是任务的内容。', 'save')
    });
    const notTask = await api(`/api/entries/${encodeURIComponent(knowledgeId)}/tasks/0/update`, {
      method: 'POST',
      body: { due: '2026-12-20' }
    });
    assert.equal(notTask.status, 400);
    assert.equal(notTask.data.error.code, 'not_task');
  } finally {
    await purgeEntry(id);
    await purgeEntry(knowledgeId);
  }
});

test('health assistant extracts metrics locally without calling the model', async () => {
  const llmBefore = llmCalls.length;
  const knowledgeBefore = (await api('/api/status?agent_id=knowledge')).data.stats.total;
  const created = await api('/ingest', {
    method: 'POST',
    body: {
      ...capture('x:tweet:health-1', '昨晚睡眠 7.5 小时，早上体重 72.3 kg，跑步 30 分钟。', 'full'),
      agentId: 'health'
    }
  });
  assert.equal(created.status, 202);
  assert.equal(created.data.agentId, 'health');

  const analyzed = await waitStatus('x:tweet:health-1', ['ready']);
  assert.equal(analyzed.agent_id, 'health');
  assert.equal(analyzed.category_l1, 'inbox');
  assert.equal(analyzed.analysis.local_only, true);
  assert.equal(analyzed.analysis.metrics.length, 3);
  const sleep = analyzed.analysis.metrics.find((metric) => metric.type === 'sleep');
  assert.equal(sleep.label, '睡眠');
  assert.equal(sleep.value, 7.5);
  assert.equal(sleep.unit, '小时');
  const weight = analyzed.analysis.metrics.find((metric) => metric.type === 'weight');
  assert.equal(weight.value, 72.3);
  assert.equal(weight.unit, 'kg');
  const exercise = analyzed.analysis.metrics.find((metric) => metric.type === 'exercise');
  assert.equal(exercise.value, 30);
  assert.equal(exercise.unit, '分钟');
  assert.ok(analyzed.tags.includes('健康'));
  assert.match(analyzed.summary, /记录了 3 个健康指标/);

  // 本地规则识别不调用模型，也不影响知识库统计。
  assert.equal(llmCalls.length, llmBefore);
  const healthStats = (await api('/api/status?agent_id=health')).data.stats;
  assert.equal(healthStats.total, 1);
  const knowledgeAfter = (await api('/api/status?agent_id=knowledge')).data.stats.total;
  assert.equal(knowledgeAfter, knowledgeBefore);

  const runs = await api('/api/runs?entry_id=' + encodeURIComponent('x:tweet:health-1'));
  const healthRun = runs.data.items.find((run) => run.task === 'health');
  assert.ok(healthRun);
  assert.equal(healthRun.agent_id, 'health');
  assert.equal(healthRun.status, 'done');
  assert.equal(healthRun.prompt_version, 'health.local.v1');
  assert.equal(healthRun.model, '');
  assert.equal(healthRun.output.metric_count, 3);

  await purgeEntry('x:tweet:health-1');
});

test('health assistant keeps records with no recognized metrics', async () => {
  const created = await api('/ingest', {
    method: 'POST',
    body: {
      ...capture('x:tweet:health-2', '今天状态一般，简单记录一下。', 'full'),
      agentId: 'health'
    }
  });
  assert.equal(created.status, 202);

  const analyzed = await waitStatus('x:tweet:health-2', ['ready']);
  assert.deepEqual(analyzed.analysis.metrics, []);
  assert.equal(analyzed.analysis.local_only, true);
  assert.match(analyzed.summary, /没有识别到可统计的指标/);
  assert.deepEqual(analyzed.tags, ['健康']);

  await purgeEntry('x:tweet:health-2');
});

test('cases group entries across experts and survive detach/purge', async () => {
  const knowledgeEntry = await api('/ingest', {
    method: 'POST',
    body: capture('x:tweet:case-knowledge-1', '案例里的知识内容。', 'save')
  });
  assert.equal(knowledgeEntry.status, 202);
  const ideaEntry = await api('/ingest', {
    method: 'POST',
    body: { ...capture('x:tweet:case-idea-1', '案例里的想法内容。', 'save'), agentId: 'idea' }
  });
  assert.equal(ideaEntry.status, 202);

  const created = await api('/api/cases', {
    method: 'POST',
    body: { title: '验证跨领域案例', question: '健康和任务如何互相影响？' }
  });
  assert.equal(created.status, 201);
  const caseId = created.data.case.id;
  assert.equal(created.data.case.entry_count, 0);
  assert.equal(created.data.case.question, '健康和任务如何互相影响？');

  let attached = await api(`/api/cases/${caseId}/entries`, {
    method: 'POST',
    body: { entry_id: 'x:tweet:case-knowledge-1' }
  });
  assert.equal(attached.status, 200);
  assert.equal(attached.data.case.entry_count, 1);
  assert.deepEqual(attached.data.case.agent_ids, ['knowledge']);

  attached = await api(`/api/cases/${caseId}/entries`, {
    method: 'POST',
    body: { entry_id: 'x:tweet:case-idea-1' }
  });
  assert.equal(attached.data.case.entry_count, 2);
  assert.deepEqual([...attached.data.case.agent_ids].sort(), ['idea', 'knowledge']);

  const detail = await api(`/api/cases/${caseId}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.case.entries.length, 2);
  assert.deepEqual(
    [...new Set(detail.data.case.entries.map((item) => item.agent_id))].sort(),
    ['idea', 'knowledge']
  );
  assert.equal(detail.data.case.conclusion, '');

  const concluded = await api(`/api/cases/${caseId}`, {
    method: 'PATCH',
    body: { conclusion: '目前看睡眠和任务完成率有相关性。' }
  });
  assert.equal(concluded.data.case.conclusion, '目前看睡眠和任务完成率有相关性。');
  const brief = await api(`/api/cases/${caseId}/brief`);
  assert.equal(brief.status, 200);
  assert.equal(brief.data.case_id, caseId);
  assert.match(brief.data.markdown, /# 案例：验证跨领域案例/);
  assert.match(brief.data.markdown, /- 问题：健康和任务如何互相影响？/);
  assert.match(brief.data.markdown, /## 结论\n\n目前看睡眠和任务完成率有相关性。/);
  assert.match(brief.data.markdown, /## 知识管家（1 条）/);
  assert.match(brief.data.markdown, /## 想法教练（1 条）/);
  assert.match(brief.data.markdown, /案例里的想法内容/);

  const list = await api('/api/cases');
  const found = list.data.cases.find((item) => item.id === caseId);
  assert.ok(found);
  assert.equal(found.entry_count, 2);

  const entryDetail = await api('/api/entries/' + encodeURIComponent('x:tweet:case-idea-1'));
  assert.equal(entryDetail.data.entry.cases[0].id, caseId);

  const detached = await api(
    `/api/cases/${caseId}/entries/${encodeURIComponent('x:tweet:case-idea-1')}`,
    { method: 'DELETE' }
  );
  assert.equal(detached.status, 200);
  assert.equal(detached.data.case.entry_count, 1);

  const renamed = await api(`/api/cases/${caseId}`, {
    method: 'PATCH',
    body: { title: '更新后的案例' }
  });
  assert.equal(renamed.data.case.title, '更新后的案例');

  assert.equal((await api('/api/cases/case_missing')).status, 404);
  assert.equal((await api('/api/cases/case_missing/brief')).status, 404);
  assert.equal((await api('/api/cases/case_missing', { method: 'DELETE' })).status, 404);

  await purgeEntry('x:tweet:case-knowledge-1');
  const afterPurge = await api(`/api/cases/${caseId}`);
  assert.equal(afterPurge.data.case.entry_count, 0);
  assert.equal(afterPurge.data.case.entries.length, 0);

  const deleted = await api(`/api/cases/${caseId}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.data.deleted, true);
  assert.equal((await api(`/api/cases/${caseId}`)).status, 404);

  await purgeEntry('x:tweet:case-idea-1');
});

test('case artifacts summarize non-health entries and keep health content local', async () => {
  const knowledgeId = 'x:tweet:case-artifact-knowledge-1';
  const healthId = 'x:tweet:case-artifact-health-1';
  let taskEntryId = '';
  let ideaEntryId = '';
  const prompts = [];
  setMockHandler(({ task, prompt }) => {
    if (task !== 'case_artifact') return defaultMockHandler({ task, prompt });
    prompts.push(prompt);
    return {
      summary: '案例纪要摘要。',
      consensus: ['共识一'],
      differences: ['分歧一'],
      next_steps: ['下一步一'],
      open_questions: ['问题一']
    };
  });
  try {
    await api('/ingest', {
      method: 'POST',
      body: capture(knowledgeId, '案例纪要需要综合的知识内容。', 'full')
    });
    await waitStatus(knowledgeId, ['ready']);
    await api('/ingest', {
      method: 'POST',
      body: {
        ...capture(healthId, '昨晚睡眠 7.5 小时，体重 72.3 kg。', 'full'),
        agentId: 'health'
      }
    });
    await waitStatus(healthId, ['ready']);
    await api(`/api/entries/${encodeURIComponent(knowledgeId)}/notes`, {
      method: 'POST',
      body: { body: '这是用户写下的案例笔记。' }
    });
    store.createProposal({
      id: 'proposal-case-artifact-1',
      type: 'agent_question',
      payload: {
        entry_id: knowledgeId,
        agent_id: 'knowledge',
        question: '这个案例优先看什么？',
        options: ['先看知识', '先看健康']
      }
    });
    store.resolveProposal('proposal-case-artifact-1', 'approved', { answer: '先看知识' });
    await api(`/api/entries/${encodeURIComponent(healthId)}/notes`, {
      method: 'POST',
      body: { body: '健康私密笔记不应进入纪要。' }
    });

    const created = await api('/api/cases', {
      method: 'POST',
      body: { title: '案例纪要验证', question: '知识如何配合健康？' }
    });
    const caseId = created.data.case.id;
    await api(`/api/cases/${caseId}/entries`, {
      method: 'POST',
      body: { entry_id: knowledgeId }
    });
    await api(`/api/cases/${caseId}/entries`, {
      method: 'POST',
      body: { entry_id: healthId }
    });

    const emptyCase = await api('/api/cases', {
      method: 'POST',
      body: { title: '空案例' }
    });
    const emptyId = emptyCase.data.case.id;
    const emptyRes = await api(`/api/cases/${emptyId}/artifact`, { method: 'POST', body: {} });
    assert.equal(emptyRes.status, 400);
    assert.equal(emptyRes.data.error.code, 'empty_case');
    const noArtifact = await api(`/api/cases/${emptyId}/artifact/convert`, {
      method: 'POST',
      body: { kind: 'next_step', index: 0 }
    });
    assert.equal(noArtifact.status, 400);
    assert.equal(noArtifact.data.error.code, 'no_artifact');

    const generated = await api(`/api/cases/${caseId}/artifact`, { method: 'POST', body: {} });
    assert.equal(generated.status, 201);
    assert.equal(generated.data.artifact.prompt_version, 'case.v2');
    assert.equal(generated.data.artifact.model, 'mock');
    assert.equal(generated.data.artifact.content.summary, '案例纪要摘要。');
    assert.equal(generated.data.case.artifact.id, generated.data.artifact.id);

    // 纪要里的下一步和开放问题可以转成任务/想法条目，并挂回案例。
    taskEntryId = `${caseId}:artifact:${generated.data.artifact.id}:next_step:0`;
    ideaEntryId = `${caseId}:artifact:${generated.data.artifact.id}:open_question:0`;
    const convertedTask = await api(`/api/cases/${caseId}/artifact/convert`, {
      method: 'POST',
      body: { kind: 'next_step', index: 0 }
    });
    assert.equal(convertedTask.status, 200);
    assert.equal(convertedTask.data.created, true);
    assert.equal(convertedTask.data.entry_id, taskEntryId);
    assert.equal(convertedTask.data.entry_type, 'task');
    const taskEntry = await waitStatus(taskEntryId, ['ready']);
    assert.equal(taskEntry.agent_id, 'task');
    const taskCapture = getDb().prepare('SELECT text FROM captures WHERE id = ?').get(taskEntryId);
    assert.match(taskCapture.text, /下一步：下一步一/);
    assert.match(taskCapture.text, /案例纪要验证/);
    const caseWithTask = await api(`/api/cases/${caseId}`);
    assert.ok(caseWithTask.data.case.entries.some((entry) => entry.id === taskEntryId));

    const duplicateTask = await api(`/api/cases/${caseId}/artifact/convert`, {
      method: 'POST',
      body: { kind: 'next_step', index: 0 }
    });
    assert.equal(duplicateTask.status, 200);
    assert.equal(duplicateTask.data.created, false);

    const convertedIdea = await api(`/api/cases/${caseId}/artifact/convert`, {
      method: 'POST',
      body: { kind: 'open_question', index: 0 }
    });
    assert.equal(convertedIdea.status, 200);
    assert.equal(convertedIdea.data.entry_id, ideaEntryId);
    assert.equal(convertedIdea.data.entry_type, 'idea');
    const ideaEntry = await waitStatus(ideaEntryId, ['ready']);
    assert.equal(ideaEntry.agent_id, 'idea');
    const ideaCapture = getDb().prepare('SELECT text FROM captures WHERE id = ?').get(ideaEntryId);
    assert.match(ideaCapture.text, /开放问题：问题一/);

    const badKind = await api(`/api/cases/${caseId}/artifact/convert`, {
      method: 'POST',
      body: { kind: 'summary', index: 0 }
    });
    assert.equal(badKind.status, 400);
    assert.equal(badKind.data.error.code, 'bad_kind');

    const badIndex = await api(`/api/cases/${caseId}/artifact/convert`, {
      method: 'POST',
      body: { kind: 'next_step', index: 5 }
    });
    assert.equal(badIndex.status, 400);
    assert.equal(badIndex.data.error.code, 'bad_index');

    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /完整分析标题/);
    assert.match(prompts[0], /这是用户写下的案例笔记。/);
    assert.match(prompts[0], /这个案例优先看什么？/);
    assert.match(prompts[0], /先看知识/);
    assert.match(prompts[0], /"health_entry_count": 1/);
    assert.ok(!prompts[0].includes('72.3'));
    assert.ok(!prompts[0].includes('体重'));
    assert.ok(!prompts[0].includes('睡眠'));
    assert.ok(!prompts[0].includes('健康私密笔记不应进入纪要。'));

    const brief = await api(`/api/cases/${caseId}/brief`);
    assert.match(brief.data.markdown, /## 专家纪要/);
    assert.match(brief.data.markdown, /案例纪要摘要。/);
    assert.match(brief.data.markdown, /\*\*共识\*\*\n- 共识一/);

    const regenerated = await api(`/api/cases/${caseId}/artifact`, { method: 'POST', body: {} });
    assert.equal(regenerated.status, 201);
    assert.notEqual(regenerated.data.artifact.id, generated.data.artifact.id);
    assert.equal(regenerated.data.case.artifact.id, regenerated.data.artifact.id);

    const healthOnly = await api('/api/cases', {
      method: 'POST',
      body: { title: '只有健康' }
    });
    const healthOnlyId = healthOnly.data.case.id;
    await api(`/api/cases/${healthOnlyId}/entries`, {
      method: 'POST',
      body: { entry_id: healthId }
    });
    const healthOnlyRes = await api(`/api/cases/${healthOnlyId}/artifact`, {
      method: 'POST',
      body: {}
    });
    assert.equal(healthOnlyRes.status, 400);
    assert.equal(healthOnlyRes.data.error.code, 'no_model_entries');

    const missing = await api('/api/cases/case_missing/artifact', { method: 'POST', body: {} });
    assert.equal(missing.status, 404);

    await api(`/api/cases/${healthOnlyId}`, { method: 'DELETE' });
    await api(`/api/cases/${emptyId}`, { method: 'DELETE' });
    await api(`/api/cases/${caseId}`, { method: 'DELETE' });
  } finally {
    setMockHandler(defaultMockHandler);
    getDb().prepare('DELETE FROM proposals WHERE id = ?').run('proposal-case-artifact-1');
    if (taskEntryId) await purgeEntry(taskEntryId);
    if (ideaEntryId) await purgeEntry(ideaEntryId);
    await purgeEntry(knowledgeId);
    await purgeEntry(healthId);
  }
});

test('case detail exposes local progress suggestions and recent changes', async () => {
  const knowledgeId = 'x:tweet:case-progress-knowledge-1';
  let caseId = null;
  let convertedId = '';
  setMockHandler(({ task, prompt }) => {
    if (task !== 'case_artifact') return defaultMockHandler({ task, prompt });
    return {
      summary: '进度案例纪要。',
      consensus: ['共识一'],
      differences: [],
      next_steps: ['下一步甲', '下一步乙'],
      open_questions: ['问题甲']
    };
  });
  try {
    await api('/ingest', {
      method: 'POST',
      body: capture(knowledgeId, '案例进度需要一条知识内容。', 'full')
    });
    await waitStatus(knowledgeId, ['ready']);
    const created = await api('/api/cases', {
      method: 'POST',
      body: { title: '案例进度验证', question: '进度如何？' }
    });
    assert.equal(created.status, 201);
    caseId = created.data.case.id;
    assert.equal(created.data.case.progress.local_only, true);
    let keys = created.data.case.progress.suggestions.map((item) => item.key);
    assert.ok(keys.includes('add_entries'));
    assert.ok(keys.includes('add_conclusion'));
    assert.ok(!keys.includes('generate_artifact'));
    assert.equal(created.data.case.progress.counts.entries, 0);

    await api(`/api/cases/${caseId}/entries`, {
      method: 'POST',
      body: { entry_id: knowledgeId }
    });
    await api(`/api/cases/${caseId}/notes`, {
      method: 'POST',
      body: { body: '推进笔记：先补一版结论。' }
    });
    let detail = await api(`/api/cases/${caseId}`);
    let progress = detail.data.case.progress;
    keys = progress.suggestions.map((item) => item.key);
    assert.ok(keys.includes('generate_artifact'));
    assert.ok(keys.includes('add_conclusion'));
    assert.equal(progress.counts.entries, 1);
    assert.equal(progress.counts.notes, 1);
    assert.equal(progress.age_days, 0);
    assert.ok(progress.recent.some((item) => item.kind === 'entry' && item.id === knowledgeId));
    assert.ok(progress.recent.some((item) => item.kind === 'note'));

    await api(`/api/cases/${caseId}`, {
      method: 'PATCH',
      body: { conclusion: '先把进度建议用起来。' }
    });
    const generated = await api(`/api/cases/${caseId}/artifact`, {
      method: 'POST',
      body: {}
    });
    assert.equal(generated.status, 201);
    detail = await api(`/api/cases/${caseId}`);
    progress = detail.data.case.progress;
    keys = progress.suggestions.map((item) => item.key);
    assert.ok(keys.includes('convert_artifact'));
    assert.ok(!keys.includes('add_conclusion'));
    assert.ok(!keys.includes('generate_artifact'));
    assert.equal(progress.counts.has_artifact, true);
    assert.equal(progress.counts.pending_next_steps, 2);
    assert.equal(progress.counts.pending_open_questions, 1);
    const convertSuggestion = progress.suggestions.find((item) => item.key === 'convert_artifact');
    assert.match(convertSuggestion.text, /2 条下一步/);
    assert.match(convertSuggestion.text, /1 条开放问题/);
    assert.ok(progress.recent.some((item) => item.kind === 'artifact'));

    const converted = await api(`/api/cases/${caseId}/artifact/convert`, {
      method: 'POST',
      body: { kind: 'next_step', index: 0 }
    });
    assert.equal(converted.status, 200);
    convertedId = converted.data.entry_id;
    detail = await api(`/api/cases/${caseId}`);
    progress = detail.data.case.progress;
    assert.equal(progress.counts.pending_next_steps, 1);
    assert.ok(progress.recent.some((item) => item.kind === 'entry' && item.id === convertedId));

    getDb()
      .prepare('UPDATE cases SET updated_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(), caseId);
    detail = await api(`/api/cases/${caseId}`);
    progress = detail.data.case.progress;
    assert.equal(progress.stale, true);
    assert.ok(progress.age_days >= 7);
    assert.ok(progress.suggestions.some((item) => item.key === 'stale'));

    await api(`/api/cases/${caseId}`, {
      method: 'PATCH',
      body: { status: 'archived' }
    });
    detail = await api(`/api/cases/${caseId}`);
    progress = detail.data.case.progress;
    assert.equal(progress.stale, false);
    assert.ok(progress.suggestions.some((item) => item.key === 'archived'));
  } finally {
    setMockHandler(defaultMockHandler);
    if (convertedId) await purgeEntry(convertedId);
    if (caseId) await api(`/api/cases/${caseId}`, { method: 'DELETE' });
    await purgeEntry(knowledgeId);
  }
});

test('case notes stay local, appear in the brief and never reach the model', async () => {
  const entryId = 'x:tweet:case-note-entry-1';
  const noteText = '背景：这个案例要先验证需求，不发送给模型。';
  let caseId = '';
  let otherId = '';
  const prompts = [];
  setMockHandler(({ task, prompt }) => {
    if (task !== 'case_artifact') return defaultMockHandler({ task, prompt });
    prompts.push(prompt);
    return {
      summary: '案例笔记验证纪要。',
      consensus: [],
      differences: [],
      next_steps: [],
      open_questions: []
    };
  });
  try {
    await api('/ingest', {
      method: 'POST',
      body: capture(entryId, '用于案例笔记测试的知识内容。', 'full')
    });
    await waitStatus(entryId, ['ready']);

    const created = await api('/api/cases', {
      method: 'POST',
      body: { title: '案例笔记验证' }
    });
    caseId = created.data.case.id;
    await api(`/api/cases/${caseId}/entries`, {
      method: 'POST',
      body: { entry_id: entryId }
    });

    const added = await api(`/api/cases/${caseId}/notes`, {
      method: 'POST',
      body: { body: `  ${noteText}  ` }
    });
    assert.equal(added.status, 201);
    assert.equal(added.data.note.body, noteText);
    const noteId = added.data.note.id;

    const detail = await api(`/api/cases/${caseId}`);
    assert.equal(detail.data.case.notes.length, 1);
    assert.equal(detail.data.case.notes[0].body, noteText);

    const brief = await api(`/api/cases/${caseId}/brief`);
    assert.match(brief.data.markdown, /## 案例笔记/);
    assert.ok(brief.data.markdown.includes(noteText));

    const emptyNote = await api(`/api/cases/${caseId}/notes`, {
      method: 'POST',
      body: { body: '   ' }
    });
    assert.equal(emptyNote.status, 400);
    assert.equal(emptyNote.data.error.code, 'empty_note');

    const edited = await api(`/api/cases/${caseId}/notes/${noteId}`, {
      method: 'PATCH',
      body: { body: '更新后的案例笔记。' }
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.data.note.body, '更新后的案例笔记。');

    const emptyEdit = await api(`/api/cases/${caseId}/notes/${noteId}`, {
      method: 'PATCH',
      body: { body: '' }
    });
    assert.equal(emptyEdit.status, 400);
    assert.equal(emptyEdit.data.error.code, 'empty_note');

    const other = await api('/api/cases', { method: 'POST', body: { title: '另一个案例' } });
    otherId = other.data.case.id;
    const crossCase = await api(`/api/cases/${otherId}/notes/${noteId}`, {
      method: 'PATCH',
      body: { body: '越权修改' }
    });
    assert.equal(crossCase.status, 404);

    // 案例笔记只在简报里出现，不进入模型提示词；条目内容照常进入。
    const generated = await api(`/api/cases/${caseId}/artifact`, { method: 'POST', body: {} });
    assert.equal(generated.status, 201);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /x:tweet:case-note-entry-1/);
    assert.ok(!prompts[0].includes(noteText));
    assert.ok(!prompts[0].includes('更新后的案例笔记。'));

    const removed = await api(`/api/cases/${caseId}/notes/${noteId}`, { method: 'DELETE' });
    assert.equal(removed.status, 200);
    assert.equal((await api(`/api/cases/${caseId}`)).data.case.notes.length, 0);
    const missingNote = await api(`/api/cases/${caseId}/notes/${noteId}`, { method: 'DELETE' });
    assert.equal(missingNote.status, 404);

    // 删除案例会级联删除案例笔记。
    const cascade = await api(`/api/cases/${otherId}/notes`, {
      method: 'POST',
      body: { body: '随案例一起删除。' }
    });
    assert.equal(cascade.status, 201);
    await api(`/api/cases/${otherId}`, { method: 'DELETE' });
    const left = getDb()
      .prepare('SELECT COUNT(*) AS c FROM case_notes WHERE case_id = ?')
      .get(otherId);
    assert.equal(left.c, 0);

    const missing = await api('/api/cases/case_missing/notes', {
      method: 'POST',
      body: { body: '不存在' }
    });
    assert.equal(missing.status, 404);
  } finally {
    setMockHandler(defaultMockHandler);
    if (caseId) await api(`/api/cases/${caseId}`, { method: 'DELETE' });
    if (otherId) await api(`/api/cases/${otherId}`, { method: 'DELETE' });
    await purgeEntry(entryId);
  }
});

test('cases can be archived, filtered and restored locally', async () => {
  const created = await api('/api/cases', {
    method: 'POST',
    body: { title: '归档验证案例' }
  });
  const caseId = created.data.case.id;
  const other = await api('/api/cases', {
    method: 'POST',
    body: { title: '保持进行中' }
  });
  const otherId = other.data.case.id;
  try {
    const openList = await api('/api/cases?status=open');
    assert.ok(openList.data.cases.some((item) => item.id === caseId));
    assert.ok(openList.data.cases.some((item) => item.id === otherId));

    const archived = await api(`/api/cases/${caseId}`, {
      method: 'PATCH',
      body: { status: 'archived' }
    });
    assert.equal(archived.status, 200);
    assert.equal(archived.data.case.status, 'archived');
    assert.equal((await api(`/api/cases/${caseId}`)).data.case.status, 'archived');

    const archivedList = await api('/api/cases?status=archived');
    assert.ok(archivedList.data.cases.some((item) => item.id === caseId));
    assert.ok(!archivedList.data.cases.some((item) => item.id === otherId));
    const openAfter = await api('/api/cases?status=open');
    assert.ok(!openAfter.data.cases.some((item) => item.id === caseId));

    // 不带筛选时保持原行为，返回全部案例。
    const all = await api('/api/cases');
    assert.ok(all.data.cases.some((item) => item.id === caseId));

    // 助理首页只汇总进行中的案例。
    const overview = await api('/api/assistant');
    assert.ok(!overview.data.cases.some((item) => item.id === caseId));

    const bad = await api('/api/cases?status=paused');
    assert.equal(bad.status, 400);
    assert.equal(bad.data.error.code, 'bad_status');

    const restored = await api(`/api/cases/${caseId}`, {
      method: 'PATCH',
      body: { status: 'open' }
    });
    assert.equal(restored.data.case.status, 'open');
    assert.ok((await api('/api/cases?status=open')).data.cases.some((item) => item.id === caseId));
  } finally {
    await api(`/api/cases/${caseId}`, { method: 'DELETE' });
    await api(`/api/cases/${otherId}`, { method: 'DELETE' });
  }
});

test('global search finds entries, cases and case notes locally', async () => {
  const marker = '搜星关键词';
  const entryId = 'x:tweet:search-entry-1';
  let caseId = '';
  try {
    await api('/ingest', {
      method: 'POST',
      body: capture(entryId, `这是一条包含${marker}的内容。`, 'full')
    });
    await waitStatus(entryId, ['ready']);
    const created = await api('/api/cases', {
      method: 'POST',
      body: { title: `案例 ${marker}` }
    });
    caseId = created.data.case.id;
    await api(`/api/cases/${caseId}/notes`, {
      method: 'POST',
      body: { body: `笔记里也写了${marker}。` }
    });

    const result = await api(`/api/search?q=${encodeURIComponent(marker)}`);
    assert.equal(result.status, 200);
    assert.equal(result.data.q, marker);
    assert.ok(result.data.entries.some((item) => item.id === entryId));
    assert.ok(result.data.entries_total >= 1);
    assert.ok(result.data.cases.some((item) => item.id === caseId));
    assert.ok(
      result.data.case_notes.some((item) => item.case_id === caseId && item.body.includes(marker))
    );

    const empty = await api('/api/search?q=%20%20');
    assert.equal(empty.status, 400);
    assert.equal(empty.data.error.code, 'bad_request');

    const none = await api(`/api/search?q=${encodeURIComponent('不存在的关键词xyz')}`);
    assert.equal(none.status, 200);
    assert.equal(none.data.entries.length, 0);
    assert.equal(none.data.cases.length, 0);
    assert.equal(none.data.case_notes.length, 0);
  } finally {
    if (caseId) await api(`/api/cases/${caseId}`, { method: 'DELETE' });
    await purgeEntry(entryId);
  }
});

test('assistant overview aggregates inbox, cases and recent runs', async () => {
  const created = await api('/ingest', {
    method: 'POST',
    body: capture('x:tweet:overview-1', '助理首页概览内容。', 'save')
  });
  assert.equal(created.status, 202);
  const caseResult = await api('/api/cases', {
    method: 'POST',
    body: { title: '概览案例' }
  });
  const caseId = caseResult.data.case.id;
  await api(`/api/cases/${caseId}/entries`, {
    method: 'POST',
    body: { entry_id: 'x:tweet:overview-1' }
  });

  const overview = await api('/api/assistant');
  assert.equal(overview.status, 200);
  const data = overview.data;
  assert.ok(data.counts.cases >= 1);
  assert.equal(typeof data.counts.today, 'number');
  assert.ok(data.counts.runs7d >= 1);
  assert.ok(Array.isArray(data.inbox));
  assert.ok(Array.isArray(data.runs));
  assert.ok(Array.isArray(data.recent));
  const found = data.cases.find((item) => item.id === caseId);
  assert.ok(found);
  assert.equal(found.entry_count, 1);
  assert.ok(data.recent.some((item) => item.id === 'x:tweet:overview-1'));

  await purgeEntry('x:tweet:overview-1');
  await api(`/api/cases/${caseId}`, { method: 'DELETE' });
});

test('assistant overview builds a local daily and weekly task brief', async () => {
  const before = (await api('/api/assistant')).data.tasks;
  const beforeDay = before.day.counts;
  const beforeWeek = before.week.counts;

  setMockHandler(({ task, prompt }) => {
    if (task !== 'task') return defaultMockHandler({ task, prompt });
    llmCalls.push(task);
    const text = String(prompt);
    const base = {
      title: '任务简报测试',
      summary: '任务简报测试摘要。',
      review_summary: '测试任务简报。',
      tags: ['任务']
    };
    if (text.includes('任务简报A')) {
      return {
        ...base,
        tasks: [
          { title: '今天要交的部署说明', due: dateOffset(0), priority: 'high', next_action: '先写大纲' },
          { title: '已经逾期的测试补全', due: dateOffset(-2), priority: 'medium', next_action: '今天补完' },
          { title: '本周内的回顾整理', due: dateOffset(3), priority: 'low', next_action: '' }
        ]
      };
    }
    if (text.includes('任务简报B')) {
      return {
        ...base,
        tasks: [
          { title: '今天要交的部署说明', due: dateOffset(0), priority: 'high', next_action: '重复项' },
          { title: '下周以后的季度规划', due: dateOffset(10), priority: 'medium', next_action: '' },
          { title: '没有日期的资料整理', due: '下周', priority: 'low', next_action: '' }
        ]
      };
    }
    return { ...base, tasks: [] };
  });

  try {
    for (const [id, marker] of [
      ['x:tweet:task-brief-a', '任务简报A：今天要交部署说明，补完逾期测试，整理本周回顾。'],
      ['x:tweet:task-brief-b', '任务简报B：部署说明重复记录，季度规划在下下周，资料整理没有日期。']
    ]) {
      const created = await api('/ingest', {
        method: 'POST',
        body: { ...capture(id, marker, 'full'), agentId: 'task' }
      });
      assert.equal(created.status, 202);
      await waitStatus(id, ['ready']);
    }

    const tasks = (await api('/api/assistant')).data.tasks;
    assert.equal(tasks.day.counts.overdue - beforeDay.overdue, 1);
    assert.equal(tasks.day.counts.today - beforeDay.today, 1);
    assert.equal(tasks.day.counts.unscheduled - beforeDay.unscheduled, 1);
    assert.equal(tasks.day.counts.later - beforeDay.later, 1);
    assert.equal(tasks.day.counts.total - beforeDay.total, 5);
    assert.equal(tasks.week.counts.upcoming - beforeWeek.upcoming, 1);
    assert.equal(tasks.week.counts.later - beforeWeek.later, 1);
    assert.match(tasks.day.summary, /已逾期/);
    assert.match(tasks.day.summary, /今天到期/);
    assert.match(tasks.day.summary, /待安排/);
    assert.match(tasks.week.summary, /未来 7 天到期/);
    assert.ok(tasks.day.groups.overdue.some((item) => item.title === '已经逾期的测试补全'));
    assert.ok(tasks.week.groups.upcoming.some((item) => item.title === '本周内的回顾整理'));
    assert.ok(tasks.week.groups.unscheduled.some((item) => item.title === '没有日期的资料整理'));
    const todayItem = tasks.day.groups.today.find((item) => item.title === '今天要交的部署说明');
    assert.ok(todayItem);
    assert.equal(todayItem.priority, 'high');
    const duplicates = [
      ...tasks.day.groups.overdue,
      ...tasks.day.groups.today,
      ...tasks.day.groups.unscheduled
    ].filter((item) => item.title === '今天要交的部署说明');
    assert.equal(duplicates.length, 1);
    assert.ok(['x:tweet:task-brief-a', 'x:tweet:task-brief-b'].includes(duplicates[0].entry_id));
  } finally {
    setMockHandler(defaultMockHandler);
    await purgeEntry('x:tweet:task-brief-a');
    await purgeEntry('x:tweet:task-brief-b');
  }
});

test('entries can be reassigned to another expert and reprocessed', async () => {
  await api('/ingest', {
    method: 'POST',
    body: capture('x:tweet:reassign-1', '如果个人助理按专家拆分，会怎样？', 'save')
  });
  const entryPath = `/api/entries/${encodeURIComponent('x:tweet:reassign-1')}`;

  const reassigned = await api(entryPath, { method: 'PATCH', body: { agent_id: 'idea' } });
  assert.equal(reassigned.status, 200);
  assert.equal(reassigned.data.entry.agent_id, 'idea');
  assert.ok(['pending', 'processing'].includes(reassigned.data.entry.status));
  const analyzed = await waitStatus('x:tweet:reassign-1', ['ready']);
  assert.equal(analyzed.agent_id, 'idea');
  assert.equal(analyzed.category_l1, 'inbox');
  assert.equal(analyzed.analysis.stage, 'exploring');
  const runs = await api('/api/runs?entry_id=' + encodeURIComponent('x:tweet:reassign-1'));
  assert.ok(runs.data.items.some((run) => run.task === 'idea' && run.status === 'done'));

  const toHealth = await api(entryPath, { method: 'PATCH', body: { agent_id: 'health' } });
  assert.equal(toHealth.status, 200);
  assert.equal(toHealth.data.entry.agent_id, 'health');
  // 健康助手在本地同步处理，响应返回时可能已经完成。
  assert.ok(['pending', 'processing', 'ready'].includes(toHealth.data.entry.status));
  const health = await waitStatus('x:tweet:reassign-1', ['ready']);
  assert.equal(health.agent_id, 'health');
  assert.equal(health.analysis.local_only, true);
  assert.deepEqual(health.analysis.metrics, []);

  const same = await api(entryPath, { method: 'PATCH', body: { agent_id: 'health' } });
  assert.equal(same.status, 200);
  assert.equal(same.data.entry.status, 'ready');
  const unknown = await api(entryPath, { method: 'PATCH', body: { agent_id: 'nope' } });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.data.error.code, 'unknown_agent');
  const disabled = await api(entryPath, { method: 'PATCH', body: { agent_id: 'task' } });
  getDb().prepare('UPDATE agents SET enabled = 0 WHERE id = ?').run('task');
  try {
    const blocked = await api(entryPath, { method: 'PATCH', body: { agent_id: 'task' } });
    assert.equal(blocked.status, 400);
    assert.equal(blocked.data.error.code, 'agent_disabled');
  } finally {
    getDb().prepare('UPDATE agents SET enabled = 1 WHERE id = ?').run('task');
  }
  assert.equal(disabled.status, 200);
  assert.equal(disabled.data.entry.agent_id, 'task');
  await waitStatus('x:tweet:reassign-1', ['ready']);

  await purgeEntry('x:tweet:reassign-1');
});

test('auto routing picks an expert from local rules', async () => {
  const health = await api('/ingest', {
    method: 'POST',
    body: {
      ...capture('x:tweet:auto-health-1', '昨晚睡眠 7.5 小时，跑步 30 分钟。', 'full'),
      agentId: 'auto'
    }
  });
  assert.equal(health.status, 202);
  assert.equal(health.data.agentId, 'health');
  assert.match(health.data.message, /健康助手/);
  assert.equal(health.data.route.reason, 'health_metrics');
  const healthEntry = await waitStatus('x:tweet:auto-health-1', ['ready']);
  assert.equal(healthEntry.agent_id, 'health');

  const task = await api('/ingest', {
    method: 'POST',
    body: {
      ...capture('x:tweet:auto-task-1', '明天之前完成部署，记得补测试。', 'full'),
      agentId: 'auto'
    }
  });
  assert.equal(task.status, 202);
  assert.equal(task.data.agentId, 'task');
  assert.equal(task.data.route.reason, 'task_action');
  assert.match(task.data.message, /任务回顾管家/);
  const taskEntry = await waitStatus('x:tweet:auto-task-1', ['ready']);
  assert.equal(taskEntry.agent_id, 'task');

  const idea = await api('/ingest', {
    method: 'POST',
    body: {
      ...capture('x:tweet:auto-idea-1', '我在想个人助理是否应该按专家拆分，这是一个值得验证的方向。', 'full'),
      agentId: 'auto'
    }
  });
  assert.equal(idea.status, 202);
  assert.equal(idea.data.agentId, 'idea');
  assert.equal(idea.data.route.reason, 'idea_reflection');
  await waitStatus('x:tweet:auto-idea-1', ['ready']);

  const knowledge = await api('/ingest', {
    method: 'POST',
    body: {
      ...capture('x:tweet:auto-knowledge-1', '前端性能优化的三个常见误区。', 'full'),
      agentId: 'auto'
    }
  });
  assert.equal(knowledge.status, 202);
  assert.equal(knowledge.data.agentId, 'knowledge');
  assert.equal(knowledge.data.route.reason, 'default_knowledge');
  await waitStatus('x:tweet:auto-knowledge-1', ['ready']);

  const routeEvent = getDb()
    .prepare("SELECT payload_json FROM events WHERE entry_id = ? AND type = 'route'")
    .get('x:tweet:auto-health-1');
  assert.ok(routeEvent);
  assert.equal(JSON.parse(routeEvent.payload_json).agent_id, 'health');

  await purgeEntry('x:tweet:auto-health-1');
  await purgeEntry('x:tweet:auto-task-1');
  await purgeEntry('x:tweet:auto-idea-1');
  await purgeEntry('x:tweet:auto-knowledge-1');
});

test('ambiguous auto routing asks the user and applies the chosen expert', async () => {
  const id = 'x:tweet:route-choice-1';
  const created = await api('/ingest', {
    method: 'POST',
    body: {
      ...capture(id, '想法：明天要提交部署说明。', 'full'),
      agentId: 'auto'
    }
  });
  assert.equal(created.status, 202);
  assert.equal(created.data.agentId, 'task');
  assert.equal(created.data.route.ambiguous, true);
  assert.match(created.data.message, /收件箱/);
  await waitStatus(id, ['ready']);

  const inbox = await api('/api/inbox');
  const proposal = inbox.data.proposals.find(
    (item) => item.type === 'route_choice' && item.payload.entry_id === id
  );
  assert.ok(proposal);
  assert.deepEqual(
    proposal.payload.candidates.map((item) => item.agent_id).sort(),
    ['idea', 'task']
  );
  assert.equal(proposal.payload.suggested_agent, 'task');

  const invalid = await api(`/api/proposals/${proposal.id}/choose`, {
    method: 'POST',
    body: { agent_id: 'health' }
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.error.code, 'not_candidate');

  const chosen = await api(`/api/proposals/${proposal.id}/choose`, {
    method: 'POST',
    body: { agent_id: 'idea' }
  });
  assert.equal(chosen.status, 200);
  assert.equal(chosen.data.entry.agent_id, 'idea');
  assert.equal(chosen.data.proposal.status, 'approved');
  const analyzed = await waitStatus(id, ['ready']);
  assert.equal(analyzed.agent_id, 'idea');
  assert.equal(analyzed.analysis.stage, 'exploring');

  const purgeId = 'x:tweet:route-choice-purge-1';
  await api('/ingest', {
    method: 'POST',
    body: {
      ...capture(purgeId, '想法：明天要提交部署说明。', 'full'),
      agentId: 'auto'
    }
  });
  const purgeProposal = (await api('/api/proposals?status=pending')).data.proposals.find(
    (item) => item.type === 'route_choice' && item.payload.entry_id === purgeId
  );
  assert.ok(purgeProposal);
  await purgeEntry(purgeId);
  const pendingAfterPurge = (await api('/api/proposals?status=pending')).data.proposals;
  assert.ok(!pendingAfterPurge.some((item) => item.id === purgeProposal.id));

  await purgeEntry(id);
});

test('routing stats summarize auto routes and later reassignments', async () => {
  const before = (await api('/api/routing/stats')).data;
  const routeId = 'x:tweet:routing-stats-1';
  const keepId = 'x:tweet:routing-stats-2';
  try {
    await api('/ingest', {
      method: 'POST',
      body: {
        ...capture(routeId, '昨晚睡眠 7.5 小时，跑步 30 分钟。', 'full'),
        agentId: 'auto'
      }
    });
    await waitStatus(routeId, ['ready']);
    await api('/ingest', {
      method: 'POST',
      body: {
        ...capture(keepId, '明天之前完成部署，记得补测试。', 'full'),
        agentId: 'auto'
      }
    });
    await waitStatus(keepId, ['ready']);

    const reassigned = await api(`/api/entries/${encodeURIComponent(routeId)}`, {
      method: 'PATCH',
      body: { agent_id: 'task' }
    });
    assert.equal(reassigned.status, 200);
    await waitStatus(routeId, ['ready']);

    const after = (await api('/api/routing/stats')).data;
    assert.equal(after.total, before.total + 2);
    assert.equal(after.changed, before.changed + 1);
    const healthBefore = before.agents.find((item) => item.agent_id === 'health') || { count: 0, changed: 0 };
    const healthAfter = after.agents.find((item) => item.agent_id === 'health');
    assert.ok(healthAfter);
    assert.equal(healthAfter.count, healthBefore.count + 1);
    assert.equal(healthAfter.changed, healthBefore.changed + 1);
    assert.match(after.summary, /自动路由/);
    const week = (await api('/api/routing/stats?days=7')).data;
    assert.equal(week.days, 7);
    assert.ok(week.total >= 2);
  } finally {
    await purgeEntry(routeId);
    await purgeEntry(keepId);
  }
});

test('re-sending the same id upgrades a saved entry', async () => {
  const result = await api('/ingest', {
    method: 'POST',
    body: capture('x:tweet:save-1', '这是一条只保存的内容。', 'full')
  });
  assert.equal(result.status, 202);
  assert.equal(result.data.status, 'queued');
  const analyzed = await waitStatus('x:tweet:save-1', ['ready']);
  assert.equal(analyzed.processing_mode, 'full');
  assert.equal(analyzed.summary, '这是一条完整分析摘要。');
});

test('move, notes, delete and restore are user actions', async () => {
  const moved = await api('/api/entries/x:tweet:save-1', {
    method: 'PATCH',
    body: { category_l1: 'writing', category_l2: null }
  });
  assert.equal(moved.status, 200);
  assert.equal(moved.data.entry.category_l1, 'writing');
  assert.equal(moved.data.entry.category_source, 'manual');

  const note = await api('/api/entries/x:tweet:save-1/notes', {
    method: 'POST',
    body: { body: '我的**想法**' }
  });
  assert.equal(note.status, 201);
  assert.match(note.data.entry.notes[0].body_html, /<strong>想法<\/strong>/);

  const deleted = await api('/api/entries/x:tweet:save-1', {
    method: 'PATCH',
    body: { deleted: true }
  });
  assert.equal(deleted.status, 200);
  assert.ok(deleted.data.entry.deleted_at);
  const trash = await api('/api/entries?deleted=1');
  assert.ok(trash.data.items.some((item) => item.id === 'x:tweet:save-1'));

  const restored = await api('/api/entries/x:tweet:save-1', {
    method: 'PATCH',
    body: { restore: true }
  });
  assert.equal(restored.status, 200);
  assert.equal(restored.data.entry.deleted_at, null);
});

test('weekly run re-analyzes everything, creates summaries and proposals, and can roll back', async () => {
  const weekly = await runWeeklyToCompletion();
  const run = weekly.run;
  assert.equal(run.status, 'completed');
  assert.equal(run.changes.counts.analyzed, 3);
  assert.ok(run.changes.counts.category_changes >= 1);
  assert.ok(run.changes.manual_overrides.some((item) => item.entry_id === 'x:tweet:save-1'));
  assert.match(run.report_md, /测试周报/);
  assert.match(run.report_html, /测试周报/);
  assert.ok(fs.existsSync(path.join(TMP, 'data', 'reports', `${run.week_key}.md`)));

  const categories = await api('/api/categories');
  assert.ok(categories.data.tree.some((l1) => l1.key === 'ai' && l1.children.some((l2) => l2.name === '测试二级')));
  assert.equal(categories.data.pendingProposals.length, 1);

  const summaries = await api('/api/summaries');
  assert.ok(summaries.data.summaries.length >= 1);
  assert.match(summaries.data.summaries[0].content_html, /测试分类总结/);

  const proposalId = categories.data.pendingProposals[0].id;
  const approved = await api(`/api/proposals/${proposalId}/approve`, { method: 'POST', body: {} });
  assert.equal(approved.status, 200);
  const afterApprove = await api('/api/categories');
  assert.ok(afterApprove.data.tree.some((l1) => l1.name === '测试一级'));

  const rolled = await api(`/api/weekly/${run.id}/rollback`, { method: 'POST', body: {} });
  assert.equal(rolled.status, 200);
  assert.ok(rolled.data.restored >= 1);
  const restoredEntry = await entry('x:tweet:save-1');
  assert.equal(restoredEntry.category_l1, 'writing');
  assert.equal(restoredEntry.category_source, 'manual');
});

test('process endpoint can re-run classification for one entry', async () => {
  const before = await entry('x:tweet:full-1');
  assert.ok(before.summary);
  const result = await api('/api/entries/x:tweet:full-1/process', {
    method: 'POST',
    body: { mode: 'classify' }
  });
  assert.equal(result.status, 200);
  assert.ok(['pending', 'processing', 'ready'].includes(result.data.entry.status));
  const classified = await waitStatus('x:tweet:full-1', ['ready']);
  assert.equal(classified.processing_mode, 'full');
  assert.equal(classified.title, '分类标题');
  assert.equal(classified.summary, before.summary);
});

test('CLI reads status through the HTTP API', async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    [path.join(AGENT_ROOT, 'cli.js'), 'status'],
    {
      cwd: AGENT_ROOT,
      env: { ...process.env, KB_ENDPOINT: base, KB_TOKEN: 'test-token' }
    }
  );
  assert.match(stdout, /x-knowledge-agent/);
  assert.match(stdout, /内容：3 条/);
});

test('CLI accepts boolean flags before the command', async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    [path.join(AGENT_ROOT, 'cli.js'), '--json', 'show', 'x:tweet:save-1'],
    {
      cwd: AGENT_ROOT,
      env: { ...process.env, KB_ENDPOINT: base, KB_TOKEN: 'test-token' }
    }
  );
  const data = JSON.parse(stdout);
  assert.equal(data.entry.id, 'x:tweet:save-1');
});

test('status reports saved, classified and ready counts', async () => {
  const result = await api('/api/status');
  assert.equal(result.status, 200);
  assert.equal(result.data.stats.total, 3);
  assert.equal(result.data.stats.byStatus.ready, 3);
  assert.equal(result.data.stats.byStatus.classified, 0);
  assert.equal(result.data.queue.running, false);
});

test('unknown API routes return JSON 404', async () => {
  const result = await api('/api/no-such-route');
  assert.equal(result.status, 404);
  assert.equal(result.data.ok, false);
});

test('stored categories include the seeded first level', () => {
  const categories = store.listAllCategories({ statuses: ['active'] });
  assert.ok(categories.some((category) => category.key === 'ai'));
  assert.ok(categories.some((category) => category.key === 'inbox'));
});

test('startup recovery marks stale running weekly runs interrupted', () => {
  store.createWeeklyRun({ id: 'stale-run', weekKey: '2099-W01', trigger: 'auto' });
  assert.equal(store.markInterruptedWeeklyRuns(), 1);
  const run = store.getWeeklyRun('stale-run');
  assert.equal(run.status, 'interrupted');
  assert.match(run.error, /中断/);
});

test('startup recovery marks stale running agent runs failed', () => {
  const run = store.createAgentRun({
    entryId: 'x:tweet:full-1',
    agentId: 'knowledge',
    task: 'full',
    inputSummary: '测试中断'
  });
  assert.equal(run.status, 'running');
  assert.equal(store.markInterruptedAgentRuns(), 1);
  const recovered = store.getAgentRun(run.id);
  assert.equal(recovered.status, 'failed');
  assert.match(recovered.error, /中断/);
});

test('mutating API actions require a JSON content type', async () => {
  const noType = await fetch(`${base}/api/entries/x:tweet:full-1/retry`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token' }
  });
  assert.equal(noType.status, 415);

  const formType = await fetch(`${base}/api/entries/x:tweet:full-1/retry`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'text/plain' },
    body: '{}'
  });
  assert.equal(formType.status, 415);
});

test('category names cannot escape the markdown library path', async () => {
  const { safePathPart } = await import('../lib/util.js');
  assert.equal(safePathPart('..'), '未分类');
  assert.equal(safePathPart('.'), '未分类');
  assert.equal(safePathPart('foo/../../bar'), 'foo_.._.._bar');
});

test('canceling an interrupted weekly run clears the active run', async () => {
  const { cancelWeeklyRun } = await import('../lib/weekly.js');
  const result = cancelWeeklyRun('stale-run');
  assert.equal(result.ok, true);
  assert.equal(result.run.status, 'cancelled');
  assert.equal(store.getActiveWeeklyRun(), null);
});

test('resume refuses to start a second weekly run', async () => {
  const { resumeWeeklyRun } = await import('../lib/weekly.js');
  store.createWeeklyRun({ id: 'resume-a', weekKey: '2099-W02', trigger: 'manual', status: 'failed' });
  store.createWeeklyRun({ id: 'resume-b', weekKey: '2099-W03', trigger: 'manual', status: 'running' });
  const result = resumeWeeklyRun('resume-a');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'busy');
  store.updateWeeklyRun('resume-b', {
    status: 'cancelled',
    finished_at: new Date().toISOString()
  });
});

test('an invalid L2 suggestion does not wipe an existing L2', async () => {
  const category = await api('/api/categories', {
    method: 'POST',
    body: { level: 2, parentKey: 'ai', name: 'L2 保留测试' }
  });
  assert.equal(category.status, 201);
  const l2Key = category.data.category.key;
  const moved = await api('/api/entries/x:tweet:classify-1', {
    method: 'PATCH',
    body: { category_l1: 'ai', category_l2: l2Key }
  });
  assert.equal(moved.status, 200);
  assert.equal(moved.data.entry.category_l2, l2Key);

  invalidL2Entry = 'x:tweet:classify-1';
  const weekly = await runWeeklyToCompletion();
  assert.equal(weekly.run.status, 'completed');
  const after = await entry('x:tweet:classify-1');
  assert.equal(after.category_l1, 'ai');
  assert.equal(after.category_l2, l2Key);
  invalidL2Entry = null;
});

test('re-sending a pending entry upgrades its mode before the worker starts', async () => {
  const id = 'x:tweet:pending-upgrade-1';
  const saved = await api('/ingest', {
    method: 'POST',
    body: capture(id, '这是一条排队中的内容。', 'save')
  });
  assert.equal(saved.status, 202);
  store.updateEntryMode(id, 'classify');
  assert.equal(store.getEntry(id).status, 'pending');

  const upgraded = await api('/ingest', {
    method: 'POST',
    body: capture(id, '这是一条排队中的内容。', 'full')
  });
  assert.equal(upgraded.status, 202);
  assert.equal(upgraded.data.status, 'queued');
  assert.equal(upgraded.data.processingMode, 'full');
  const ready = await waitStatus(id, ['ready']);
  assert.equal(ready.processing_mode, 'full');
  assert.equal(ready.summary, '这是一条完整分析摘要。');
});

test('deleting and restoring a processing entry resets it to pending', () => {
  const id = 'x:tweet:full-1';
  store.retryEntry(id);
  assert.equal(store.setEntryProcessing(id), true);
  assert.equal(store.getEntry(id).status, 'processing');
  store.softDeleteEntry(id);
  let current = store.getEntry(id);
  assert.ok(current.deleted_at);
  assert.equal(current.status, 'pending');
  store.restoreEntry(id);
  current = store.getEntry(id);
  assert.equal(current.deleted_at, null);
  assert.equal(current.status, 'pending');
});

test('pending entries can be upgraded to a more complete mode', () => {
  const id = 'x:tweet:full-1';
  store.updateEntryMode(id, 'classify');
  assert.equal(store.getEntry(id).status, 'pending');
  assert.equal(store.upgradeEntryMode(id, 'full'), true);
  const current = store.getEntry(id);
  assert.equal(current.processing_mode, 'full');
  assert.equal(current.status, 'pending');
});

test('a category cannot be archived or merged into itself', () => {
  const category = store.createCategory({
    level: 2,
    parentKey: 'ai',
    name: '自归档测试',
    createdBy: 'user'
  });
  assert.throws(() => store.archiveCategory(category.key, { targetKey: category.key }), /自身/);
  assert.throws(() => store.mergeCategories(category.key, category.key), /自身/);
});

test('governance moves report manual overrides', () => {
  const category = store.createCategory({
    level: 2,
    parentKey: 'ai',
    name: '治理覆盖测试',
    createdBy: 'user'
  });
  store.moveEntry('x:tweet:pending-upgrade-1', {
    category_l1: 'ai',
    category_l2: category.key,
    actor: 'user'
  });
  assert.equal(store.getEntry('x:tweet:pending-upgrade-1').category_source, 'manual');
  const result = store.archiveCategory(category.key, { actor: 'agent', batchId: 'test-govern' });
  assert.equal(result.moved, 1);
  assert.ok(result.manual_overrides.some((item) => item.entry_id === 'x:tweet:pending-upgrade-1'));
});

test('deleting a running entry aborts its analysis and restore re-enqueues it', async () => {
  const { getQueueStats } = await import('../lib/worker.js');
  const id = 'x:tweet:cancel-1';
  delayedEntry = id;
  releaseDelayed = null;
  try {
    const ingested = await api('/ingest', {
      method: 'POST',
      body: capture(id, '这条内容会在分析中被删除。', 'full')
    });
    assert.equal(ingested.status, 202);
    await waitStatus(id, ['processing']);
    await waitFor(() => (releaseDelayed ? true : null));

    const deleted = await api(`/api/entries/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { deleted: true }
    });
    assert.equal(deleted.status, 200);
    assert.ok(deleted.data.entry.deleted_at);
    assert.equal(deleted.data.entry.status, 'pending');

    releaseDelayed();
    releaseDelayed = null;
    delayedEntry = null;
    await waitFor(() => (getQueueStats().running ? null : true));

    const after = await entry(id);
    assert.equal(after.status, 'pending');
    assert.equal(after.summary || '', '');

    const cancelledRun = await api(`/api/runs?entry_id=${encodeURIComponent(id)}`);
    assert.equal(cancelledRun.data.items[0].status, 'cancelled');
    assert.match(cancelledRun.data.items[0].error, /取消/);

    const restored = await api(`/api/entries/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { restore: true }
    });
    assert.equal(restored.status, 200);
    const ready = await waitStatus(id, ['ready']);
    assert.equal(ready.summary, '这是一条完整分析摘要。');
  } finally {
    delayedEntry = null;
    releaseDelayed = null;
  }
});

test('aborting llmJson terminates a running Claude CLI child', async () => {
  const { loadConfig } = await import('../lib/config.js');
  const { llmJson } = await import('../lib/llm.js');
  const fake = path.join(TMP, 'fake-claude.sh');
  fs.writeFileSync(fake, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });

  const config = loadConfig();
  const original = {
    provider: config.llm.provider,
    command: config.llm.command,
    timeoutMs: config.llm.timeoutMs
  };
  config.llm.provider = 'claude-cli';
  config.llm.command = fake;
  config.llm.timeoutMs = 5000;
  try {
    const controller = new AbortController();
    const started = Date.now();
    const pending = llmJson({
      task: 'single',
      prompt: 'test',
      schema: { type: 'object' },
      signal: controller.signal
    });
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(pending, (err) => err.code === 'cancelled');
    assert.ok(Date.now() - started < 3000);
  } finally {
    Object.assign(config.llm, original);
    fs.rmSync(fake, { force: true });
  }
});

test('weekly catch-up stays in the scheduled or night window', async () => {
  const { isWithinWeeklyRunWindow } = await import('../lib/weekly.js');
  const scheduled = new Date(2026, 10, 23, 2, 0, 0);
  assert.equal(isWithinWeeklyRunWindow(new Date(2026, 10, 23, 2, 0, 20), scheduled, 2, 4), true);
  assert.equal(isWithinWeeklyRunWindow(new Date(2026, 10, 23, 9, 0, 0), scheduled, 2, 4), false);
  assert.equal(isWithinWeeklyRunWindow(new Date(2026, 10, 24, 1, 0, 0), scheduled, 2, 4), true);
  assert.equal(isWithinWeeklyRunWindow(new Date(2026, 10, 24, 9, 0, 0), scheduled, 2, 4), false);
  assert.equal(isWithinWeeklyRunWindow(new Date(2026, 10, 24, 1, 0, 0), scheduled, 2, 0), false);
});

test('fixed first-level categories can only be changed by the user', () => {
  const fixed = store.createCategory({
    level: 1,
    name: '固定测试分类',
    description: '测试固定分类',
    createdBy: 'user',
    fixed: true
  });
  assert.equal(Number(fixed.fixed), 1);
  assert.throws(
    () => store.renameCategory(fixed.key, 'Agent 改名', undefined, { actor: 'agent' }),
    /固定分类只能由用户修改/
  );
  assert.throws(
    () => store.archiveCategory(fixed.key, { targetKey: 'ai', actor: 'agent' }),
    /固定分类只能由用户/
  );
  const renamed = store.renameCategory(fixed.key, '用户改名', undefined, { actor: 'user' });
  assert.equal(renamed.name, '用户改名');

  const flexible = store.createCategory({
    level: 1,
    name: '可调整测试分类',
    description: '测试非固定分类',
    createdBy: 'user'
  });
  const agentRenamed = store.renameCategory(flexible.key, 'Agent 改名成功', undefined, { actor: 'agent' });
  assert.equal(agentRenamed.name, 'Agent 改名成功');
  assert.throws(() => store.setCategoryFixed('inbox', false, 'user'), /必须保持固定/);
});

test('purge permanently removes a trashed entry, database rows and raw files', async () => {
  const id = 'x:tweet:purge-1';
  const created = await api('/ingest', {
    method: 'POST',
    body: capture(id, '这条内容之后会被彻底删除。', 'save')
  });
  assert.equal(created.status, 202);
  await waitStatus(id, ['saved']);

  const capturesRoot = path.join(process.env.KB_DATA_DIR, 'captures');
  const filesFor = () => fs
    .readdirSync(capturesRoot, { recursive: true })
    .map((rel) => path.join(capturesRoot, rel))
    .filter((file) => file.endsWith('.json') && fs.readFileSync(file, 'utf8').includes(id));
  assert.equal(filesFor().length, 1);

  const trashed = await api(`/api/entries/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: { deleted: true }
  });
  assert.equal(trashed.status, 200);

  const purged = await api(`/api/entries/${encodeURIComponent(id)}`, { method: 'DELETE' });
  assert.equal(purged.status, 200);
  assert.equal(purged.data.removed.captures, 1);
  assert.equal(filesFor().length, 0);

  const missing = await api(`/api/entries/${encodeURIComponent(id)}`);
  assert.equal(missing.status, 404);
  const trash = await api('/api/entries?deleted=1');
  assert.ok(!trash.data.items.some((item) => item.id === id));
});

test('an entry stores video media and a whole thread', async () => {
  const id = 'x:tweet:thread-1';
  const body = {
    ...capture(id, '这是一串推文的第一条。', 'save'),
    media: [
      {
        type: 'video',
        url: 'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/poster.jpg',
        previewUrl: 'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/poster.jpg',
        posterUrl: 'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/poster.jpg',
        alt: '演示视频',
        width: 1280,
        height: 720,
        durationMs: 12000
      }
    ],
    thread: {
      id: 'thread:test',
      url: 'https://x.com/tester/status/1',
      author: { name: 'Tester', handle: 'tester' },
      tweets: [
        {
          id: 'x:tweet:1',
          url: 'https://x.com/tester/status/1',
          author: { name: 'Tester', handle: 'tester' },
          content: { text: '第一条', language: 'zh' },
          links: [],
          media: []
        },
        {
          id: 'x:tweet:2',
          url: 'https://x.com/tester/status/2',
          author: { name: 'Tester', handle: 'tester' },
          content: { text: '第二条', language: 'zh' },
          links: [],
          media: []
        }
      ]
    }
  };
  const created = await api('/ingest', { method: 'POST', body });
  assert.equal(created.status, 202);
  await waitStatus(id, ['saved']);

  const saved = await entry(id);
  assert.equal(saved.media.length, 1);
  assert.equal(saved.media[0].type, 'video');
  assert.equal(saved.media[0].durationMs, 12000);
  assert.equal(saved.thread.tweets.length, 2);
  assert.equal(saved.thread.tweets[1].content.text, '第二条');
});

test('activity and date filters report daily counts', async () => {
  const activity = await api('/api/activity?days=365');
  assert.equal(activity.status, 200);
  assert.ok(activity.data.totals.added >= 3);
  assert.ok(activity.data.activeDays >= 1);
  assert.ok(activity.data.days.every((day) => typeof day.total === 'number'));
  assert.ok(Array.isArray(activity.data.years));
  assert.ok(activity.data.years.every((year) => Number.isInteger(year)));
  assert.ok(activity.data.years.includes(new Date().getFullYear()));

  const dated = await api('/api/entries?date=2026-11-25');
  assert.equal(dated.status, 200);
  assert.ok(dated.data.items.some((item) => item.source?.published_at === '2026-11-25T09:00:00.000Z'));
});

test('category fixed flag can be toggled through the API', async () => {
  const created = await api('/api/categories', {
    method: 'POST',
    body: { level: 1, name: 'API 固定测试', description: '测试', fixed: true }
  });
  assert.equal(created.status, 201);
  assert.equal(Number(created.data.category.fixed), 1);

  const updated = await api(`/api/categories/${encodeURIComponent(created.data.category.key)}`, {
    method: 'PATCH',
    body: { fixed: false }
  });
  assert.equal(updated.status, 200);
  assert.equal(Number(updated.data.category.fixed), 0);
});

test('weekly agent renames non-fixed L1 directly and proposes fixed L1 changes', async () => {
  const flexible = store.createCategory({
    level: 1,
    name: '周报临时分类',
    description: '可被 agent 调整',
    createdBy: 'user'
  });
  const fixed = store.createCategory({
    level: 1,
    name: '周报固定分类',
    description: '只能由用户调整',
    createdBy: 'user',
    fixed: true
  });

  setMockHandler(({ task, prompt }) => {
    if (task === 'govern') {
      return {
        l1_actions: [
          { action: 'rename', key: flexible.key, name: '周报临时分类改名', reason: '测试直接改名' },
          { action: 'rename', key: fixed.key, name: '周报固定分类改名', reason: '测试固定分类提案' }
        ],
        l2_actions: [],
        l1_proposals: []
      };
    }
    if (task === 'analyze_batch') {
      const entries = extractEntries(prompt);
      return {
        items: entries.map((entry) => ({
          entry_id: entry.entry_id,
          title: entry.title || '周分析标题',
          summary: '周分析摘要',
          category_l1: entry.current_l1 || 'ai',
          category_l2: '',
          tags: ['周分析'],
          key_points: [],
          content_type: 'insight',
          language: 'zh',
          confidence: 0.95,
          reason: '保持分类'
        }))
      };
    }
    if (task === 'summarize') {
      return { summary_md: '总结', themes: [], learning_order: [] };
    }
    if (task === 'report') return { report_md: '# 周报' };
    return singleResult();
  });

  const weekly = await runWeeklyToCompletion();
  assert.equal(weekly.run.status, 'completed');
  const categories = store.listAllCategories({ statuses: ['active'] });
  assert.equal(categories.find((category) => category.key === flexible.key).name, '周报临时分类改名');
  assert.equal(categories.find((category) => category.key === fixed.key).name, '周报固定分类');

  const proposals = store.listProposals({ status: 'pending' });
  assert.ok(
    proposals.some(
      (proposal) => proposal.type === 'l1_rename' && proposal.payload.key === fixed.key
    )
  );

  const rolled = await api(`/api/weekly/${weekly.run.id}/rollback`, { method: 'POST', body: {} });
  assert.equal(rolled.status, 200);
  const after = store.listAllCategories({ statuses: ['active'] });
  assert.equal(after.find((category) => category.key === flexible.key).name, '周报临时分类');
});
