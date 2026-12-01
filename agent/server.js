import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  PUBLIC_DIR,
  isLoopbackHost,
  loadConfig,
  updateConfigFile,
  uploadsDir
} from './lib/config.js';
import { getDb } from './lib/db.js';
import { ingestCapture } from './lib/ingest.js';
import { buildCaseBrief } from './lib/case-brief.js';
import { generateCaseArtifact } from './lib/case-artifact.js';
import { convertIdeaToTask } from './lib/idea-convert.js';
import { convertArtifactItem } from './lib/case-artifact-convert.js';
import { buildAssistantBrief } from './lib/assistant-brief.js';
import { buildAssistantReviewMarkdown } from './lib/assistant-review.js';
import * as store from './lib/store.js';
import {
  authMethod,
  clearSessionCookie,
  cleanupSessions,
  createSession,
  deleteAllSessions,
  deleteSession,
  hashPassword,
  isSecureRequest,
  isSessionAuthorized,
  isTokenAuthorized,
  sessionTokenFromRequest,
  setSessionCookie,
  validatePassword,
  verifyPassword
} from './lib/auth.js';
import { checkLlm } from './lib/llm.js';
import {
  renderEntryForApi,
  renderReportForApi,
  renderSummaryForApi,
  syncAllActiveEntries,
  syncEntryMarkdown,
  writeAllSummaries
} from './lib/markdown.js';
import { cancelEntry, enqueue, getQueueStats, startWorker } from './lib/worker.js';
import {
  approveProposal,
  cancelWeeklyRun,
  rejectProposal,
  resumeWeeklyRun,
  rollbackWeeklyRun,
  startScheduler,
  startWeeklyRun
} from './lib/weekly.js';

const VERSION = '0.1.0';
const MAX_INGEST_BYTES = 2 * 1024 * 1024;
const MAX_API_BYTES = 1024 * 1024;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const UPLOAD_MIME_TYPES = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif'
};
const UPLOAD_EXT_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif'
};
const UPLOAD_FILE_RE = /^\/uploads\/([a-f0-9-]{36}\.(?:png|jpe?g|webp|gif))$/i;

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' https: data: blob:; media-src 'self' https: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'"
  );
}

function sendJson(res, status, data) {
  securityHeaders(res);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.statusCode = status;
  let body = Buffer.from(JSON.stringify(data));
  // 远程访问时 JSON 也要经过隧道；较大的响应先压缩可以减少上行传输时间。
  if (body.length >= 1024 && res.acceptsGzip) {
    body = gzipSync(body, { level: 6 });
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
  }
  res.setHeader('Content-Length', body.length);
  res.end(body);
}

function sendError(res, status, code, message) {
  sendJson(res, status, { ok: false, error: { code, message } });
}

function sendOk(res, data = {}, status = 200) {
  sendJson(res, status, { ok: true, ...data });
}

function isDirectLocal(req) {
  if (!isLoopbackAddress(clientIp(req))) return false;
  return !String(req.headers['x-forwarded-for'] || '').trim();
}

function authorized(req) {
  if (isTokenAuthorized(req) || isSessionAuthorized(req)) return true;
  const config = loadConfig();
  // 配置了 token 时，本机请求也必须带 token；只有密码或完全无鉴权时放行本机直连。
  return !config.token && isDirectLocal(req);
}

function canManageSettings(req) {
  if (isTokenAuthorized(req)) return true;
  return !loadConfig().token && isDirectLocal(req);
}

function canReadUpload(req) {
  if (isTokenAuthorized(req) || isSessionAuthorized(req)) return true;
  // <img> 无法携带 Bearer token；本机回环直连仍可读取上传图片。
  return isDirectLocal(req);
}

function normalizeIp(value) {
  let ip = String(value || '').trim();
  if (!ip) return '';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  return ip.replace(/^\[|\]$/g, '');
}

function isLoopbackAddress(ip) {
  return ip === '::1' || ip === 'localhost' || /^127\./.test(ip);
}

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

function ipMatches(ip, rule) {
  const clean = normalizeIp(rule);
  if (!clean) return false;
  if (clean === ip) return true;
  if (clean.includes('/') && ip.includes('.')) {
    const [base, bitsRaw] = clean.split('/');
    const bits = Number(bitsRaw);
    if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
    const target = ipv4ToInt(ip);
    const network = ipv4ToInt(base);
    if (target === null || network === null) return false;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return ((target & mask) >>> 0) === ((network & mask) >>> 0);
  }
  return false;
}

function clientIp(req) {
  const config = loadConfig();
  const socketIp = normalizeIp(req.socket.remoteAddress);
  if (config.security.trustProxy && isLoopbackAddress(socketIp)) {
    const forwarded = normalizeIp(String(req.headers['x-forwarded-for'] || '').split(',')[0]);
    if (forwarded) return forwarded;
  }
  return socketIp;
}

function assertIpAllowed(ip) {
  const allowed = loadConfig().security.allowedIps;
  if (!Array.isArray(allowed) || !allowed.length) return;
  if (!allowed.some((rule) => ipMatches(ip, rule))) {
    throw new HttpError(403, 'ip_forbidden', '来源 IP 不在允许列表中');
  }
}

const rateBuckets = new Map();
function assertRateLimit(ip) {
  const config = loadConfig();
  if (isLoopbackAddress(ip) && !config.security.trustProxy) return;
  const limit = Number(config.security.rateLimitPerMinute) || 0;
  if (limit <= 0) return;
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket || now - bucket.start >= 60_000) {
    bucket = { start: now, count: 0 };
    rateBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  if (rateBuckets.size > 5000) {
    for (const [key, value] of rateBuckets) {
      if (now - value.start >= 120_000) rateBuckets.delete(key);
    }
  }
  if (bucket.count > limit) {
    throw new HttpError(429, 'rate_limited', '请求过于频繁，请稍后再试');
  }
}

const loginBuckets = new Map();
function assertLoginRateLimit(ip) {
  const now = Date.now();
  let bucket = loginBuckets.get(ip);
  if (!bucket || now - bucket.start >= 15 * 60_000) {
    bucket = { start: now, count: 0 };
    loginBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  if (loginBuckets.size > 2000) {
    for (const [key, value] of loginBuckets) {
      if (now - value.start >= 30 * 60_000) loginBuckets.delete(key);
    }
  }
  if (bucket.count > 10) {
    throw new HttpError(429, 'login_rate_limited', '尝试次数过多，请 15 分钟后再试');
  }
}

function clearLoginBucket(ip) {
  loginBuckets.delete(ip);
}

function requireJsonRequest(req) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw new HttpError(415, 'unsupported_media_type', 'Content-Type 必须是 application/json');
  }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(declared) && declared > limit) {
      reject(new HttpError(413, 'too_large', '请求体超过大小限制'));
      return;
    }
    let size = 0;
    const chunks = [];
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) {
        failed = true;
        req.pause();
        reject(new HttpError(413, 'too_large', '请求体超过大小限制'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (!failed) reject(err);
    });
  });
}

async function readJson(req, limit = MAX_API_BYTES) {
  const text = await readBody(req, limit);
  if (!text.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid_json', 'JSON 格式无效');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid_json', 'JSON 请求体必须是对象');
  }
  return parsed;
}

function readBuffer(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(declared) && declared > limit) {
      reject(new HttpError(413, 'too_large', '请求体超过大小限制'));
      return;
    }
    let size = 0;
    const chunks = [];
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) {
        failed = true;
        req.pause();
        reject(new HttpError(413, 'too_large', '请求体超过大小限制'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!failed) reject(err);
    });
  });
}

function entryIdFromPath(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseQuery(url) {
  return Object.fromEntries(url.searchParams.entries());
}

function contentTypeFor(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.svg')) return 'image/svg+xml';
  if (file.endsWith('.png')) return 'image/png';
  return 'application/octet-stream';
}

const staticAssetCache = new Map();
const STATIC_ASSETS = new Set(['app.js', 'style.css', 'capture.js', 'capture.css']);

function assetVersion(file) {
  const stat = fs.statSync(file);
  const cached = staticAssetCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.version;
  const raw = fs.readFileSync(file);
  const version = createHash('sha1').update(raw).digest('hex').slice(0, 12);
  staticAssetCache.set(file, {
    mtimeMs: stat.mtimeMs,
    version,
    raw,
    gzip: gzipSync(raw, { level: 9 })
  });
  return version;
}

function versionedHtml(file) {
  const html = fs.readFileSync(file, 'utf8');
  return html.replace(/(["'])\/(app\.js|style\.css|capture\.js|capture\.css)\1/g, (match, quote, name) => {
    const assetFile = path.join(PUBLIC_DIR, name);
    if (!fs.existsSync(assetFile)) return match;
    return `${quote}/${name}?v=${assetVersion(assetFile)}${quote}`;
  });
}

function serveStatic(req, res, pathname) {
  const map = {
    '/': 'index.html',
    '/index.html': 'index.html',
    '/app.js': 'app.js',
    '/style.css': 'style.css',
    '/capture': 'capture.html',
    '/capture/': 'capture.html',
    '/capture.html': 'capture.html',
    '/capture.js': 'capture.js',
    '/capture.css': 'capture.css'
  };
  const rel = map[pathname];
  if (!rel) return false;
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file)) return false;
  const isAsset = STATIC_ASSETS.has(rel);
  const acceptsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
  let body;
  let etag;
  let cacheControl;
  if (isAsset) {
    assetVersion(file);
    const cached = staticAssetCache.get(file);
    etag = `"${cached.version}"`;
    body = acceptsGzip ? cached.gzip : cached.raw;
    // 文件名带内容版本查询串，可以放心长期缓存，部署后自动失效。
    cacheControl = 'public, max-age=31536000, immutable';
  } else {
    const html = versionedHtml(file);
    body = Buffer.from(html);
    etag = `"${createHash('sha1').update(body).digest('hex').slice(0, 12)}"`;
    if (acceptsGzip) body = gzipSync(body, { level: 9 });
    cacheControl = 'no-cache';
  }
  securityHeaders(res);
  res.setHeader('ETag', etag);
  res.setHeader('Vary', 'Accept-Encoding');
  res.setHeader('Cache-Control', cacheControl);
  if (req.headers['if-none-match'] === etag) {
    res.statusCode = 304;
    res.end();
    return true;
  }
  res.setHeader('Content-Type', contentTypeFor(file));
  if (acceptsGzip) res.setHeader('Content-Encoding', 'gzip');
  res.setHeader('Content-Length', body.length);
  res.statusCode = 200;
  res.end(body);
  return true;
}

async function handleHealth(req, res) {
  const config = loadConfig();
  const llm = checkLlm();
  const queue = getQueueStats();
  sendOk(res, {
    service: config.serviceName || 'x-knowledge-agent',
    version: VERSION,
    schema: 'xtr.capture/1',
    authRequired: Boolean(config.token || config.auth.passwordHash),
    llm: llm.ok ? 'ok' : 'unavailable',
    queue: { queued: queue.queued, running: queue.running }
  });
}

async function handleIngest(req, res) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw new HttpError(415, 'unsupported_media_type', 'Content-Type 必须是 application/json');
  }
  if (!authorized(req)) {
    throw new HttpError(401, 'unauthorized', 'Token 无效');
  }
  const body = await readJson(req, MAX_INGEST_BYTES);
  const result = ingestCapture(body);
  if (!result.ok) {
    const status = result.error.code === 'storage_error' ? 500 : 400;
    throw new HttpError(status, result.error.code, result.error.message);
  }
  const status = result.status === 'duplicate' ? 200 : 202;
  sendOk(res, {
    id: result.id,
    agentId: result.agentId,
    status: result.status,
    processingMode: result.processingMode,
    message: result.message,
    ...(result.route ? { route: result.route } : {})
  }, status);
}

async function handleAuthSession(req, res) {
  const method = authMethod(req) || (authorized(req) ? 'local' : '');
  sendOk(res, {
    authenticated: Boolean(method),
    method: method || null,
    passwordConfigured: Boolean(loadConfig().auth.passwordHash)
  });
}

async function handleLogin(req, res) {
  requireJsonRequest(req);
  const config = loadConfig();
  if (!config.auth.passwordHash) {
    throw new HttpError(400, 'password_not_set', '本机还没有设置远程访问密码');
  }
  const ip = clientIp(req);
  assertLoginRateLimit(ip);
  const body = await readJson(req);
  const password = String(body.password ?? '');
  if (!password || !verifyPassword(password, config.auth.passwordHash)) {
    throw new HttpError(401, 'invalid_password', '密码不正确');
  }
  clearLoginBucket(ip);
  const { token, expiresAt } = createSession(req.headers['user-agent']);
  setSessionCookie(res, token, expiresAt, isSecureRequest(req));
  sendOk(res, {
    authenticated: true,
    method: 'password',
    expiresAt: expiresAt.toISOString()
  });
}

async function handleLogout(req, res) {
  deleteSession(sessionTokenFromRequest(req));
  clearSessionCookie(res);
  sendOk(res, { authenticated: false });
}

async function handleGetSettings(req, res) {
  const config = loadConfig();
  sendOk(res, {
    passwordConfigured: Boolean(config.auth.passwordHash),
    sessionDays: config.auth.sessionDays,
    tokenConfigured: Boolean(config.token)
  });
}

async function handleSetPassword(req, res) {
  requireJsonRequest(req);
  if (!canManageSettings(req)) {
    throw new HttpError(403, 'forbidden', '只有在本机或使用 token 时才能修改密码');
  }
  const body = await readJson(req);
  const nextPassword = body.password === undefined ? '' : String(body.password);
  const clear = body.clear === true || nextPassword === '';
  if (!clear) {
    const check = validatePassword(nextPassword);
    if (!check.ok) throw new HttpError(400, 'weak_password', check.error);
    if (body.confirm !== undefined && String(body.confirm) !== nextPassword) {
      throw new HttpError(400, 'password_mismatch', '两次输入的密码不一致');
    }
  }
  const updated = updateConfigFile((raw) => {
    const auth = raw.auth && typeof raw.auth === 'object' && !Array.isArray(raw.auth) ? raw.auth : {};
    auth.passwordHash = clear ? '' : hashPassword(nextPassword);
    raw.auth = auth;
    return raw;
  });
  deleteAllSessions();
  clearSessionCookie(res);
  sendOk(res, { passwordConfigured: Boolean(updated.auth.passwordHash) });
}

async function handleUpload(req, res) {
  if (!authorized(req)) throw new HttpError(401, 'unauthorized', '需要有效的 Token 或密码登录');
  const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const ext = UPLOAD_MIME_TYPES[mime];
  if (!ext) throw new HttpError(415, 'unsupported_media_type', '只支持 PNG、JPEG、WebP、GIF 图片');
  const buffer = await readBuffer(req, MAX_UPLOAD_BYTES);
  if (!buffer.length) throw new HttpError(400, 'empty_file', '图片内容为空');
  const id = randomUUID();
  const fileName = `${id}.${ext}`;
  const dir = uploadsDir();
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, fileName);
  fs.writeFileSync(filePath, buffer);
  try {
    store.createUpload({ id, fileName, mime, size: buffer.length });
  } catch (err) {
    try {
      fs.rmSync(filePath, { force: true });
    } catch {}
    throw err;
  }
  sendOk(res, {
    upload: { id, url: `/uploads/${fileName}`, mime, size: buffer.length }
  }, 201);
}

async function handleUploadFile(req, res, pathname) {
  const match = pathname.match(UPLOAD_FILE_RE);
  if (!match) throw new HttpError(404, 'not_found', '未找到');
  if (!canReadUpload(req)) throw new HttpError(401, 'unauthorized', '需要登录后查看图片');
  const fileName = match[1].toLowerCase();
  const dir = uploadsDir();
  const file = path.join(dir, fileName);
  if (!file.startsWith(`${dir}${path.sep}`) || !fs.existsSync(file)) {
    throw new HttpError(404, 'not_found', '未找到');
  }
  const ext = fileName.split('.').pop();
  securityHeaders(res);
  res.setHeader('Content-Type', UPLOAD_EXT_MIME[ext] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  res.statusCode = 200;
  fs.createReadStream(file).pipe(res);
}

function statusPayload(agentId = '') {
  const config = loadConfig();
  const llm = checkLlm();
  const currentWeekly = store.getActiveWeeklyRun();
  return {
    service: config.serviceName || 'x-knowledge-agent',
    version: VERSION,
    stats: store.getStats({ agentId }),
    inbox: store.getInboxCounts(),
    queue: getQueueStats(),
    llm: llm.ok ? { status: 'ok', provider: llm.provider, version: llm.version } : { status: 'unavailable', provider: llm.provider },
    weekly: {
      enabled: Boolean(config.weekly.enabled),
      dayOfWeek: config.weekly.dayOfWeek,
      hour: config.weekly.hour,
      minute: config.weekly.minute
    },
    currentWeekly: currentWeekly
      ? {
          id: currentWeekly.id,
          status: currentWeekly.status,
          phase: currentWeekly.phase,
          progress: currentWeekly.progress
        }
      : null
  };
}

async function handleStatus(req, res, url) {
  const query = parseQuery(url);
  sendOk(res, statusPayload(query.agent_id));
}

async function handleInbox(req, res, url) {
  const query = parseQuery(url);
  sendOk(res, store.getInbox({ limit: query.limit }));
}

async function handleAssistant(req, res) {
  sendOk(res, store.getAssistantOverview());
}

async function handleAssistantBrief(req, res) {
  const overview = store.getAssistantOverview();
  sendOk(res, {
    markdown: buildAssistantBrief(overview),
    generated_at: new Date().toISOString()
  });
}

async function handleAssistantReview(req, res) {
  const review = store.getAssistantReview();
  sendOk(res, {
    review,
    markdown: buildAssistantReviewMarkdown(review),
    generated_at: new Date().toISOString()
  });
}

async function handleRoutingStats(req, res, url) {
  const query = parseQuery(url);
  sendOk(res, store.getRoutingStats({ days: query.days }));
}

async function handleSearch(req, res, url) {
  const query = parseQuery(url);
  const q = String(query.q || '').trim();
  if (!q) throw new HttpError(400, 'bad_request', '输入要搜索的内容');
  sendOk(res, store.searchLocal({ q, limit: query.limit }));
}

async function handleCases(req, res, url, method) {
  if (method === 'GET') {
    const query = parseQuery(url);
    const status = String(query.status || '');
    if (status && !['open', 'archived'].includes(status)) {
      throw new HttpError(400, 'bad_status', '案例状态无效');
    }
    sendOk(res, { cases: store.listCases({ status }) });
    return;
  }
  const body = await readJson(req);
  const title = String(body.title || '').trim();
  if (!title) throw new HttpError(400, 'bad_request', '案例标题不能为空');
  const item = store.createCase({ title, question: body.question });
  if (!item) throw new HttpError(400, 'bad_request', '案例标题不能为空');
  sendOk(res, { case: item }, 201);
}

async function handleCase(req, res, id, method) {
  if (method === 'GET') {
    const item = store.getCase(id);
    if (!item) throw new HttpError(404, 'not_found', '案例不存在');
    sendOk(res, { case: item });
    return;
  }
  if (method === 'PATCH') {
    const body = await readJson(req);
    let item;
    try {
      item = store.updateCase(id, body);
    } catch (err) {
      throw new HttpError(400, err.code || 'bad_request', err.message);
    }
    if (!item) throw new HttpError(404, 'not_found', '案例不存在');
    sendOk(res, { case: item });
    return;
  }
  if (method === 'DELETE') {
    if (!store.deleteCase(id)) throw new HttpError(404, 'not_found', '案例不存在');
    sendOk(res, { deleted: true });
    return;
  }
  throw new HttpError(405, 'method_not_allowed', '不支持的方法');
}

async function handleCaseEntries(req, res, caseId, method) {
  if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', '不支持的方法');
  const body = await readJson(req);
  const entryId = String(body.entry_id || body.entryId || '').trim();
  if (!entryId) throw new HttpError(400, 'bad_request', '缺少 entry_id');
  let item;
  try {
    item = store.addEntryToCase(caseId, entryId);
  } catch (err) {
    throw new HttpError(err.code === 'entry_not_found' ? 404 : 400, err.code || 'bad_request', err.message);
  }
  if (!item) throw new HttpError(404, 'not_found', '案例不存在');
  sendOk(res, { case: item });
}

async function handleCaseEntry(req, res, caseId, entryId, method) {
  if (method !== 'DELETE') throw new HttpError(405, 'method_not_allowed', '不支持的方法');
  if (!store.getCase(caseId)) throw new HttpError(404, 'not_found', '案例不存在');
  store.removeEntryFromCase(caseId, entryId);
  sendOk(res, { case: store.getCase(caseId) });
}

// 案例笔记只在本机保存和展示，不发送给任何模型提示词。
async function handleCaseNotes(req, res, caseId, noteId, method) {
  if (!noteId) {
    if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', '不支持的方法');
    const body = await readJson(req);
    let note;
    try {
      note = store.addCaseNote(caseId, body.body, 'user');
    } catch (err) {
      throw new HttpError(400, err.code || 'bad_note', err.message);
    }
    if (!note) throw new HttpError(404, 'not_found', '案例不存在');
    sendOk(res, { note }, 201);
    return;
  }
  if (method === 'PATCH') {
    const body = await readJson(req);
    let note;
    try {
      note = store.updateCaseNote(caseId, noteId, body.body, 'user');
    } catch (err) {
      throw new HttpError(400, err.code || 'bad_note', err.message);
    }
    if (!note) throw new HttpError(404, 'not_found', '案例笔记不存在');
    sendOk(res, { note });
    return;
  }
  if (method === 'DELETE') {
    if (!store.deleteCaseNote(caseId, noteId, 'user')) {
      throw new HttpError(404, 'not_found', '案例笔记不存在');
    }
    sendOk(res, { deleted: true });
    return;
  }
  throw new HttpError(405, 'method_not_allowed', '不支持的方法');
}

async function handleCaseBrief(req, res, id) {
  const item = store.getCase(id);
  if (!item) throw new HttpError(404, 'not_found', '案例不存在');
  const agentNames = Object.fromEntries(store.listAgents().map((agent) => [agent.id, agent.name]));
  sendOk(res, buildCaseBrief(item, { agentNames, artifact: item.artifact }));
}

const caseArtifactJobs = new Set();

async function handleCaseArtifact(req, res, id) {
  const item = store.getCase(id);
  if (!item) throw new HttpError(404, 'not_found', '案例不存在');
  if (!(item.entries || []).length) throw new HttpError(400, 'empty_case', '案例还没有条目');
  if (caseArtifactJobs.has(String(id))) throw new HttpError(409, 'busy', '案例纪要正在生成');
  caseArtifactJobs.add(String(id));
  try {
    let generated;
    try {
      generated = await generateCaseArtifact(item);
    } catch (err) {
      if (err.code === 'no_model_entries') throw new HttpError(400, err.code, err.message);
      throw new HttpError(502, 'artifact_failed', `案例纪要生成失败：${err.message || '未知错误'}`);
    }
    const artifact = store.createCaseArtifact({
      caseId: id,
      content: generated.content,
      promptVersion: generated.promptVersion,
      model: generated.model
    });
    if (!artifact) throw new HttpError(409, 'case_deleted', '案例已删除，纪要未保存');
    store.recordEvent({
      type: 'case_artifact',
      actor: 'agent',
      payload: { case_id: String(id), artifact_id: artifact.id }
    });
    sendOk(res, { artifact, case: store.getCase(id) }, 201);
  } finally {
    caseArtifactJobs.delete(String(id));
  }
}

async function handleCaseArtifactConvert(req, res, id) {
  const body = await readJson(req);
  const kind = String(body.kind || '');
  const index = Number(body.index);
  let result;
  try {
    if (!['next_step', 'open_question'].includes(kind)) {
      throw Object.assign(new Error('未知的纪要条目类型'), { code: 'bad_kind' });
    }
    result = convertArtifactItem(id, kind, index);
  } catch (err) {
    const status = ['entry_in_trash'].includes(err.code) ? 409 : err.code === 'not_found' ? 404 : 400;
    throw new HttpError(status, err.code || 'bad_request', err.message);
  }
  if (!result) throw new HttpError(404, 'not_found', '案例不存在');
  sendOk(res, result);
}

function categoriesPayload() {
  return {
    tree: store.buildCategoryTree(),
    all: store.listAllCategories(),
    pendingProposals: store.listProposals({ status: 'pending' })
  };
}

async function handleBootstrap(req, res, url) {
  const method = authMethod(req) || (authorized(req) ? 'local' : '');
  const session = {
    authenticated: Boolean(method),
    method: method || null,
    passwordConfigured: Boolean(loadConfig().auth.passwordHash)
  };
  if (!method) {
    sendOk(res, { session });
    return;
  }
  const query = parseQuery(url);
  const agentId = query.agent_id || '';
  const payload = {
    session,
    status: statusPayload(agentId),
    categories: categoriesPayload(),
    agents: store.listAgents()
  };
  if (query.entries === '1') {
    payload.entries = store.listEntries({
      agentId,
      q: query.q,
      category: query.category,
      status: query.status,
      deleted: query.deleted === '1' || query.deleted === 'true',
      date: query.date,
      sort: query.sort,
      limit: query.limit,
      offset: query.offset
    });
  }
  sendOk(res, payload);
}

async function handleListEntries(req, res, url) {
  const query = parseQuery(url);
  const result = store.listEntries({
    agentId: query.agent_id || '',
    q: query.q,
    category: query.category,
    status: query.status,
    deleted: query.deleted === '1' || query.deleted === 'true',
    date: query.date,
    sort: query.sort,
    limit: query.limit,
    offset: query.offset
  });
  sendOk(res, result);
}

async function handleActivity(req, res, url) {
  const query = parseQuery(url);
  sendOk(res, store.getActivity({ year: query.year || null, days: query.days || 365 }));
}

async function handleDeleteEntry(req, res, id, url) {
  const force = ['1', 'true'].includes(parseQuery(url).force);
  const entry = store.getEntry(id);
  if (!entry) throw new HttpError(404, 'not_found', '条目不存在');
  if (!entry.deleted_at) {
    if (!force) throw new HttpError(409, 'not_in_trash', '条目还在知识库中，请先删除到回收站');
    cancelEntry(id);
    store.softDeleteEntry(id, 'user');
  }
  cancelEntry(id);
  const result = store.purgeEntry(id, { actor: 'user' });
  if (!result) throw new HttpError(404, 'not_found', '条目不存在');
  sendOk(res, result);
}

function entryPayload(entry) {
  const payload = renderEntryForApi(entry);
  if (payload) {
    payload.agent_runs = store.listAgentRuns({ entryId: entry.id, limit: 20 }).items;
    payload.cases = store.listEntryCases(entry.id);
  }
  return payload;
}

async function handleGetEntry(req, res, id) {
  const entry = store.getEntry(id);
  if (!entry) throw new HttpError(404, 'not_found', '条目不存在');
  sendOk(res, { entry: entryPayload(entry) });
}

async function handleAgents(req, res) {
  sendOk(res, { agents: store.listAgents() });
}

async function handleRuns(req, res, url) {
  const query = parseQuery(url);
  sendOk(
    res,
    store.listAgentRuns({
      entryId: query.entry_id,
      agentId: query.agent_id,
      limit: query.limit,
      offset: query.offset
    })
  );
}

async function handleRun(req, res, id) {
  const run = store.getAgentRun(id);
  if (!run) throw new HttpError(404, 'not_found', '运行记录不存在');
  sendOk(res, { run });
}

async function handlePatchEntry(req, res, id) {
  const body = await readJson(req);
  const entry = store.getEntry(id);
  if (!entry) throw new HttpError(404, 'not_found', '条目不存在');
  if (body.deleted === true) {
    cancelEntry(id);
    store.softDeleteEntry(id, 'user');
    syncEntryMarkdown(id);
    sendOk(res, { entry: entryPayload(store.getEntry(id)) });
    return;
  }
  if (body.restore === true) {
    store.restoreEntry(id, 'user');
    const restored = store.getEntry(id);
    if (restored && restored.status === 'pending') enqueue(id);
    syncEntryMarkdown(id);
    sendOk(res, { entry: entryPayload(store.getEntry(id)) });
    return;
  }
  if (body.agent_id !== undefined) {
    const agentId = String(body.agent_id || '').trim();
    const agent = store.getAgent(agentId);
    if (!agent) throw new HttpError(400, 'unknown_agent', `未知的专家：${agentId}`);
    if (!agent.enabled) throw new HttpError(400, 'agent_disabled', `${agent.name} 尚未启用`);
    cancelEntry(id);
    let result;
    try {
      result = store.reassignEntry(id, agentId, { actor: 'user' });
    } catch (err) {
      throw new HttpError(err.code === 'not_found' ? 404 : 400, err.code || 'bad_request', err.message);
    }
    syncEntryMarkdown(id);
    if (result.entry && result.entry.status === 'pending') enqueue(id);
    sendOk(res, { entry: entryPayload(store.getEntry(id)) });
    return;
  }
  if (body.category_l1 !== undefined || body.category_l2 !== undefined) {
    try {
      store.moveEntry(id, {
        category_l1: body.category_l1,
        category_l2: body.category_l2,
        actor: 'user'
      });
      syncEntryMarkdown(id);
    } catch (err) {
      throw new HttpError(err.code === 'not_found' ? 404 : 400, err.code || 'bad_category', err.message);
    }
    sendOk(res, { entry: entryPayload(store.getEntry(id)) });
    return;
  }
  throw new HttpError(400, 'bad_request', '没有可执行的修改');
}

async function handleIdeaFollowUp(req, res, id) {
  const body = await readJson(req);
  let entry;
  try {
    entry = store.setIdeaFollowUp(id, body.action, { days: body.days });
  } catch (err) {
    throw new HttpError(err.code === 'not_ready' ? 409 : 400, err.code || 'bad_request', err.message);
  }
  if (!entry) throw new HttpError(404, 'not_found', '条目不存在');
  sendOk(res, { entry: entryPayload(entry) });
}

async function handleIdeaConvert(req, res, id) {
  await readJson(req);
  let result;
  try {
    result = convertIdeaToTask(id);
  } catch (err) {
    const status = ['not_ready', 'task_in_trash'].includes(err.code)
      ? 409
      : err.code === 'not_found'
        ? 404
        : 400;
    throw new HttpError(status, err.code || 'bad_request', err.message);
  }
  if (!result) throw new HttpError(404, 'not_found', '条目不存在');
  sendOk(res, {
    entry: entryPayload(result.idea),
    task_entry_id: result.task_entry_id,
    created: result.created
  });
}

async function handleTaskComplete(req, res, id, index) {
  const body = await readJson(req);
  let entry;
  try {
    entry = store.setTaskDone(id, index, body.done !== false);
  } catch (err) {
    throw new HttpError(err.code === 'not_ready' ? 409 : 400, err.code || 'bad_request', err.message);
  }
  if (!entry) throw new HttpError(404, 'not_found', '条目不存在');
  sendOk(res, { entry: entryPayload(entry) });
}

async function handleTaskUpdate(req, res, id, index) {
  const body = await readJson(req);
  let entry;
  try {
    entry = store.setTaskUpdate(id, index, { due: body.due, priority: body.priority });
  } catch (err) {
    throw new HttpError(err.code === 'not_ready' ? 409 : 400, err.code || 'bad_request', err.message);
  }
  if (!entry) throw new HttpError(404, 'not_found', '条目不存在');
  sendOk(res, { entry: entryPayload(entry) });
}

async function handleEntryAction(req, res, id, action) {
  const entry = store.getEntry(id);
  if (!entry) throw new HttpError(404, 'not_found', '条目不存在');
  if (entry.deleted_at) throw new HttpError(404, 'not_found', '条目在回收站中');
  if (action === 'retry') {
    if (entry.status === 'processing') throw new HttpError(409, 'busy', '这条内容正在处理');
    store.retryEntry(id);
    enqueue(id);
    sendOk(res, { entry: entryPayload(store.getEntry(id)) });
    return;
  }
  if (action === 'process') {
    const body = await readJson(req);
    const mode = body.mode;
    if (!['classify', 'full'].includes(mode)) {
      throw new HttpError(400, 'bad_mode', 'mode 必须是 classify 或 full');
    }
    if (entry.status === 'processing') throw new HttpError(409, 'busy', '这条内容正在处理');
    store.updateEntryMode(id, mode);
    enqueue(id);
    sendOk(res, { entry: entryPayload(store.getEntry(id)) });
    return;
  }
  if (action === 'notes') {
    const body = await readJson(req);
    try {
      const note = store.addNote(id, body.body, 'user');
      syncEntryMarkdown(id);
      sendOk(res, { note, entry: entryPayload(store.getEntry(id)) }, 201);
    } catch (err) {
      throw new HttpError(400, err.code || 'bad_note', err.message);
    }
    return;
  }
  throw new HttpError(404, 'not_found', '未知操作');
}

async function handleNote(req, res, noteId, method) {
  const note = store.getNote(noteId);
  if (!note) throw new HttpError(404, 'not_found', '想法不存在');
  if (method === 'PATCH') {
    const body = await readJson(req);
    try {
      const updated = store.updateNote(noteId, body.body, 'user');
      syncEntryMarkdown(note.entry_id);
      sendOk(res, { note: updated, entry: entryPayload(store.getEntry(note.entry_id)) });
    } catch (err) {
      throw new HttpError(400, err.code || 'bad_note', err.message);
    }
    return;
  }
  if (method === 'DELETE') {
    store.deleteNote(noteId, 'user');
    syncEntryMarkdown(note.entry_id);
    sendOk(res, { entry: entryPayload(store.getEntry(note.entry_id)) });
    return;
  }
  throw new HttpError(405, 'method_not_allowed', '不支持的方法');
}

async function handleCategories(req, res, method) {
  if (method === 'GET') {
    sendOk(res, categoriesPayload());
    return;
  }
  if (method === 'POST') {
    const body = await readJson(req);
    try {
      const category = store.createCategory({
        level: body.level,
        parentKey: body.parentKey,
        name: body.name,
        description: body.description || '',
        createdBy: 'user',
        fixed: body.fixed === true
      });
      sendOk(res, { category, tree: store.buildCategoryTree() }, 201);
    } catch (err) {
      throw new HttpError(400, err.code || 'bad_category', err.message);
    }
    return;
  }
  throw new HttpError(405, 'method_not_allowed', '不支持的方法');
}

async function handleCategory(req, res, key, method) {
  if (method === 'PATCH') {
    const body = await readJson(req);
    try {
      let category = null;
      if (body.name !== undefined || body.description !== undefined) {
        category = store.renameCategory(key, body.name, body.description);
      }
      if (body.fixed !== undefined) {
        category = store.setCategoryFixed(key, body.fixed === true, 'user');
      }
      if (!category) throw new HttpError(400, 'bad_request', '没有可执行的修改');
      syncAllActiveEntries();
      sendOk(res, { category, tree: store.buildCategoryTree() });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(err.code === 'not_found' ? 404 : 400, err.code || 'bad_category', err.message);
    }
    return;
  }
  if (method === 'DELETE') {
    const body = await readJson(req);
    try {
      const result = store.archiveCategory(key, { targetKey: body.targetKey, actor: 'user' });
      syncAllActiveEntries();
      sendOk(res, { result, tree: store.buildCategoryTree() });
    } catch (err) {
      throw new HttpError(400, err.code || 'bad_category', err.message);
    }
    return;
  }
  throw new HttpError(405, 'method_not_allowed', '不支持的方法');
}

function weeklySummary(run) {
  if (!run) return null;
  return {
    id: run.id,
    week_key: run.week_key,
    trigger: run.trigger,
    status: run.status,
    phase: run.phase,
    progress: run.progress,
    changes: run.changes,
    started_at: run.started_at,
    updated_at: run.updated_at,
    finished_at: run.finished_at,
    error: run.error
  };
}

async function handleWeekly(req, res, url, method) {
  if (method === 'GET' && url.pathname === '/api/weekly') {
    const limit = Number(parseQuery(url).limit) || 30;
    sendOk(res, {
      runs: store.listWeeklyRuns(limit).map(weeklySummary),
      current: weeklySummary(store.getActiveWeeklyRun())
    });
    return;
  }
  if (method === 'GET' && url.pathname === '/api/weekly/current') {
    sendOk(res, { run: weeklySummary(store.getActiveWeeklyRun() || store.getLatestWeeklyRun()) });
    return;
  }
  if (method === 'GET' && url.pathname === '/api/weekly/latest') {
    sendOk(res, { run: weeklySummary(store.getLatestWeeklyRun()) });
    return;
  }
  if (method === 'POST' && url.pathname === '/api/weekly/run') {
    const result = startWeeklyRun({ trigger: 'manual' });
    if (!result.ok) throw new HttpError(409, result.error.code, result.error.message);
    sendOk(res, { run: weeklySummary(result.run) }, 202);
    return;
  }
  throw new HttpError(404, 'not_found', '未知的周报操作');
}

async function handleWeeklyAction(req, res, id, action) {
  if (action === 'cancel') {
    const result = cancelWeeklyRun(id);
    if (!result.ok) throw new HttpError(409, result.error.code, result.error.message);
    sendOk(res, { run: weeklySummary(result.run) });
    return;
  }
  if (action === 'resume') {
    const result = resumeWeeklyRun(id);
    if (!result.ok) throw new HttpError(409, result.error.code, result.error.message);
    sendOk(res, { run: weeklySummary(result.run) });
    return;
  }
  if (action === 'rollback') {
    const result = rollbackWeeklyRun(id);
    if (!result.ok) throw new HttpError(409, result.error.code, result.error.message);
    sendOk(res, result);
    return;
  }
  throw new HttpError(404, 'not_found', '未知的周报操作');
}

async function handleWeeklyDetail(req, res, id) {
  const run = store.getWeeklyRun(id);
  if (!run) throw new HttpError(404, 'not_found', '周报任务不存在');
  const { state, ...rest } = renderReportForApi(run);
  sendOk(res, {
    run: rest,
    proposals: store.listProposals().filter((proposal) => proposal.run_id === run.id)
  });
}

async function handleProposals(req, res, url, method) {
  if (method === 'GET' && url.pathname === '/api/proposals') {
    const status = parseQuery(url).status || null;
    sendOk(res, { proposals: store.listProposals(status ? { status } : {}) });
    return;
  }
  throw new HttpError(404, 'not_found', '未知的提案操作');
}

async function handleProposalAction(req, res, id, action) {
  const result = action === 'approve' ? approveProposal(id) : rejectProposal(id);
  if (!result.ok) throw new HttpError(409, result.error.code, result.error.message);
  sendOk(res, result);
}

async function handleProposalChoose(req, res, id) {
  const body = await readJson(req);
  const proposal = store.getProposal(id);
  if (!proposal) throw new HttpError(404, 'not_found', '提案不存在');
  if (proposal.type !== 'route_choice') {
    throw new HttpError(400, 'not_route_choice', '该提案不支持选择专家');
  }
  if (proposal.status !== 'pending') throw new HttpError(409, 'resolved', '提案已处理');
  const agentId = String(body.agent_id || '').trim();
  const candidates = Array.isArray(proposal.payload?.candidates) ? proposal.payload.candidates : [];
  if (!candidates.some((item) => item.agent_id === agentId)) {
    throw new HttpError(400, 'not_candidate', '只能选择路由给出的候选专家');
  }
  const agent = store.getAgent(agentId);
  if (!agent) throw new HttpError(400, 'unknown_agent', `未知的专家：${agentId}`);
  if (!agent.enabled) throw new HttpError(400, 'agent_disabled', `${agent.name} 尚未启用`);

  const entryId = String(proposal.payload.entry_id || '');
  cancelEntry(entryId);
  let result;
  try {
    result = store.reassignEntry(entryId, agentId, { actor: 'user' });
  } catch (err) {
    if (err.code === 'not_found' || err.code === 'deleted') {
      store.resolveProposal(id, 'rejected');
      throw new HttpError(409, 'entry_unavailable', '条目已删除，无法改派');
    }
    throw new HttpError(400, err.code || 'bad_request', err.message);
  }
  store.resolveProposal(id, 'approved');
  if (result.changed) {
    syncEntryMarkdown(entryId);
    if (result.entry?.status === 'pending') enqueue(entryId);
  }
  sendOk(res, { proposal: store.getProposal(id), entry: entryPayload(store.getEntry(entryId)) });
}

async function handleProposalAnswer(req, res, id) {
  const body = await readJson(req);
  const proposal = store.getProposal(id);
  if (!proposal) throw new HttpError(404, 'not_found', '提案不存在');
  if (proposal.type !== 'agent_question') {
    throw new HttpError(400, 'not_agent_question', '该提案不是专家提问');
  }
  if (proposal.status !== 'pending') throw new HttpError(409, 'resolved', '提案已处理');
  const options = Array.isArray(proposal.payload?.options) ? proposal.payload.options : [];
  const answer = String(body.answer || '').trim();
  if (!options.includes(answer)) {
    throw new HttpError(400, 'not_option', '请选择问题给出的选项');
  }
  const entryId = String(proposal.payload.entry_id || '');
  const entry = store.getEntry(entryId);
  if (!entry || entry.deleted_at) {
    store.resolveProposal(id, 'rejected', { answer: '', reason: 'entry_unavailable' });
    throw new HttpError(409, 'entry_unavailable', '条目已删除，无法回答');
  }
  if (entry.status === 'processing') {
    throw new HttpError(409, 'busy', '这条内容正在整理，请稍后再回答');
  }
  const agent = store.getAgent(proposal.payload.agent_id);
  const keepOption = String(proposal.payload.keep_option || '');
  store.resolveProposal(id, 'approved', { answer });
  store.addNote(entryId, `回答${agent?.name || '专家'}：${answer}`, 'user');
  // 低置信度兜底问题允许用户直接保留结果；其余回答都会触发重新整理。
  if (answer !== keepOption) store.retryEntry(entryId);
  syncEntryMarkdown(entryId);
  if (answer !== keepOption) enqueue(entryId);
  sendOk(res, { proposal: store.getProposal(id), entry: entryPayload(store.getEntry(entryId)) });
}

async function handleSummaries(req, res) {
  sendOk(res, {
    summaries: store.getCategorySummaries().map(renderSummaryForApi)
  });
}

async function handleExportSummaries(req, res) {
  const files = writeAllSummaries();
  sendOk(res, { files });
}

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  const method = req.method || 'GET';

  if (method === 'GET' && pathname.startsWith('/uploads/')) return handleUploadFile(req, res, pathname);
  if (method === 'GET' && pathname === '/health') return handleHealth(req, res);
  if (method === 'POST' && pathname === '/ingest') return handleIngest(req, res);
  if (method === 'POST' && pathname === '/api/auth/login') return handleLogin(req, res);
  if (method === 'GET' && pathname === '/api/auth/session') return handleAuthSession(req, res);
  if (method === 'GET' && pathname === '/api/bootstrap') return handleBootstrap(req, res, url);
  if (method === 'POST' && pathname === '/api/auth/logout') return handleLogout(req, res);

  if (pathname.startsWith('/api/') && !authorized(req)) {
    throw new HttpError(401, 'unauthorized', '需要有效的 Token 或密码登录');
  }
  if (method === 'POST' && pathname === '/api/uploads') return handleUpload(req, res);
  if (pathname.startsWith('/api/') && (method === 'POST' || method === 'PATCH')) {
    requireJsonRequest(req);
  }

  if (method === 'GET' && pathname === '/api/settings') return handleGetSettings(req, res);
  if (method === 'POST' && pathname === '/api/settings/password') return handleSetPassword(req, res);
  if (method === 'GET' && pathname === '/api/status') return handleStatus(req, res, url);
  if (pathname === '/api/assistant/brief') {
    if (method === 'GET') return handleAssistantBrief(req, res);
    throw new HttpError(405, 'method_not_allowed', '不支持的方法');
  }
  if (pathname === '/api/assistant/review') {
    if (method === 'GET') return handleAssistantReview(req, res);
    throw new HttpError(405, 'method_not_allowed', '不支持的方法');
  }
  if (method === 'GET' && pathname === '/api/assistant') return handleAssistant(req, res);
  if (method === 'GET' && pathname === '/api/routing/stats') return handleRoutingStats(req, res, url);
  if (method === 'GET' && pathname === '/api/search') return handleSearch(req, res, url);
  if (method === 'GET' && pathname === '/api/inbox') return handleInbox(req, res, url);
  if (pathname === '/api/cases') {
    if (method === 'GET' || method === 'POST') return handleCases(req, res, url, method);
    throw new HttpError(405, 'method_not_allowed', '不支持的方法');
  }
  if (method === 'GET' && pathname === '/api/activity') return handleActivity(req, res, url);
  if (method === 'GET' && pathname === '/api/agents') return handleAgents(req, res);
  if (method === 'GET' && pathname === '/api/runs') return handleRuns(req, res, url);
  if (method === 'GET' && pathname === '/api/entries') return handleListEntries(req, res, url);
  if (method === 'GET' && pathname === '/api/categories') return handleCategories(req, res, method);
  if (method === 'POST' && pathname === '/api/categories') return handleCategories(req, res, method);
  if (method === 'GET' && pathname === '/api/summaries') return handleSummaries(req, res);
  if (method === 'POST' && pathname === '/api/export/summaries') return handleExportSummaries(req, res);
  if (pathname === '/api/weekly' || pathname === '/api/weekly/current' || pathname === '/api/weekly/latest' || pathname === '/api/weekly/run') {
    return handleWeekly(req, res, url, method);
  }
  if (pathname === '/api/proposals') return handleProposals(req, res, url, method);

  let match = pathname.match(/^\/api\/cases\/([^/]+)\/entries$/);
  if (match) return handleCaseEntries(req, res, entryIdFromPath(match[1]), method);
  match = pathname.match(/^\/api\/cases\/([^/]+)\/brief$/);
  if (match) {
    if (method === 'GET') return handleCaseBrief(req, res, entryIdFromPath(match[1]));
    throw new HttpError(405, 'method_not_allowed', '不支持的方法');
  }
  match = pathname.match(/^\/api\/cases\/([^/]+)\/artifact\/convert$/);
  if (match) {
    if (method === 'POST') return handleCaseArtifactConvert(req, res, entryIdFromPath(match[1]));
    throw new HttpError(405, 'method_not_allowed', '不支持的方法');
  }
  match = pathname.match(/^\/api\/cases\/([^/]+)\/artifact$/);
  if (match) {
    if (method === 'POST') return handleCaseArtifact(req, res, entryIdFromPath(match[1]));
    throw new HttpError(405, 'method_not_allowed', '不支持的方法');
  }
  match = pathname.match(/^\/api\/cases\/([^/]+)\/entries\/([^/]+)$/);
  if (match) {
    return handleCaseEntry(req, res, entryIdFromPath(match[1]), entryIdFromPath(match[2]), method);
  }
  match = pathname.match(/^\/api\/cases\/([^/]+)\/notes(?:\/(\d+))?$/);
  if (match) {
    return handleCaseNotes(req, res, entryIdFromPath(match[1]), match[2], method);
  }
  match = pathname.match(/^\/api\/cases\/([^/]+)$/);
  if (match) return handleCase(req, res, entryIdFromPath(match[1]), method);

  match = pathname.match(/^\/api\/entries\/([^/]+)\/idea\/convert$/);
  if (match) {
    if (method === 'POST') return handleIdeaConvert(req, res, entryIdFromPath(match[1]));
    throw new HttpError(405, 'method_not_allowed', '不支持的方法');
  }
  match = pathname.match(/^\/api\/entries\/([^/]+)\/idea\/follow-up$/);
  if (match) {
    if (method === 'POST') return handleIdeaFollowUp(req, res, entryIdFromPath(match[1]));
    throw new HttpError(405, 'method_not_allowed', '不支持的方法');
  }
  match = pathname.match(/^\/api\/entries\/([^/]+)\/tasks\/(\d+)\/complete$/);
  if (match) {
    if (method === 'POST') return handleTaskComplete(req, res, entryIdFromPath(match[1]), Number(match[2]));
    throw new HttpError(405, 'method_not_allowed', '不支持的方法');
  }
  match = pathname.match(/^\/api\/entries\/([^/]+)\/tasks\/(\d+)\/update$/);
  if (match) {
    if (method === 'POST') return handleTaskUpdate(req, res, entryIdFromPath(match[1]), Number(match[2]));
    throw new HttpError(405, 'method_not_allowed', '不支持的方法');
  }
  match = pathname.match(/^\/api\/entries\/([^/]+)\/(notes|retry|process)$/);
  if (match) {
    if (method === 'POST') return handleEntryAction(req, res, entryIdFromPath(match[1]), match[2]);
    throw new HttpError(405, 'method_not_allowed', '不支持的方法');
  }
  match = pathname.match(/^\/api\/runs\/([^/]+)$/);
  if (match) {
    if (method === 'GET') return handleRun(req, res, entryIdFromPath(match[1]));
    throw new HttpError(405, 'method_not_allowed', '不支持的方法');
  }
  match = pathname.match(/^\/api\/entries\/([^/]+)$/);
  if (match) {
    if (method === 'GET') return handleGetEntry(req, res, entryIdFromPath(match[1]));
    if (method === 'PATCH') return handlePatchEntry(req, res, entryIdFromPath(match[1]));
    if (method === 'DELETE') return handleDeleteEntry(req, res, entryIdFromPath(match[1]), url);
    throw new HttpError(405, 'method_not_allowed', '不支持的方法');
  }
  match = pathname.match(/^\/api\/notes\/(\d+)$/);
  if (match) return handleNote(req, res, Number(match[1]), method);
  match = pathname.match(/^\/api\/categories\/([^/]+)$/);
  if (match) return handleCategory(req, res, entryIdFromPath(match[1]), method);
  match = pathname.match(/^\/api\/weekly\/([^/]+)\/(cancel|resume|rollback)$/);
  if (match) {
    if (method === 'POST') return handleWeeklyAction(req, res, entryIdFromPath(match[1]), match[2]);
    throw new HttpError(405, 'method_not_allowed', '不支持的方法');
  }
  match = pathname.match(/^\/api\/weekly\/([^/]+)$/);
  if (match) {
    if (method === 'GET') return handleWeeklyDetail(req, res, entryIdFromPath(match[1]));
    throw new HttpError(405, 'method_not_allowed', '不支持的方法');
  }
  match = pathname.match(/^\/api\/proposals\/([^/]+)\/(choose|answer|approve|reject)$/);
  if (match) {
    if (method === 'POST') {
      if (match[2] === 'choose') return handleProposalChoose(req, res, match[1]);
      if (match[2] === 'answer') return handleProposalAnswer(req, res, match[1]);
      return handleProposalAction(req, res, match[1], match[2]);
    }
    throw new HttpError(405, 'method_not_allowed', '不支持的方法');
  }

  if (method === 'GET' && serveStatic(req, res, pathname)) return;
  throw new HttpError(404, 'not_found', '未找到');
}

async function handler(req, res) {
  const started = Date.now();
  let pathname = '/';
  res.acceptsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
  try {
    const url = new URL(req.url, 'http://localhost');
    pathname = url.pathname;
    const ip = clientIp(req);
    assertIpAllowed(ip);
    if (pathname.startsWith('/api/') || pathname === '/ingest') assertRateLimit(ip);
    await route(req, res);
  } catch (err) {
    const invalidUrl = err && err.code === 'ERR_INVALID_URL';
    const status = err instanceof HttpError ? err.status : invalidUrl ? 400 : 500;
    const code = err instanceof HttpError ? err.code : invalidUrl ? 'invalid_url' : 'internal_error';
    const message = err instanceof HttpError ? err.message : invalidUrl ? '请求地址无效' : '服务内部错误';
    if (status === 429) res.setHeader('Retry-After', '60');
    if (!res.headersSent) sendError(res, status, code, message);
    if (status === 413) {
      try {
        req.resume();
      } catch {}
    }
    if (status >= 500) console.error(`[http] ${req.method} ${pathname} ${status}: ${err.message}`);
  } finally {
    console.log(`[http] ${req.method} ${pathname} ${res.statusCode} ${Date.now() - started}ms`);
  }
}

export function startServer() {
  const config = loadConfig();
  if (!isLoopbackHost(config.host) && !config.token && !config.auth.passwordHash) {
    throw new Error('监听非回环地址时必须配置 token 或远程访问密码');
  }
  getDb();
  cleanupSessions();
  store.cleanupOrphanUploads();
  const cleanupTimer = setInterval(() => {
    cleanupSessions();
    store.cleanupOrphanUploads();
  }, 6 * 60 * 60 * 1000);
  cleanupTimer.unref();
  const interrupted = store.markInterruptedWeeklyRuns();
  if (interrupted) console.warn(`[agent] 已将 ${interrupted} 个未完成的周任务标记为中断，可手动恢复`);
  const llm = checkLlm({ force: true });
  console.log(`[llm] ${llm.ok ? '可用' : '不可用'}（${llm.provider}）`);
  startWorker();
  startScheduler();
  const server = http.createServer(handler);
  // 远程访问经过 SSH 反向隧道，长连接可以避免每个请求重新建立隧道通道。
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.listen(config.port, config.host, () => {
    const address = server.address();
    const port = address && typeof address === 'object' ? address.port : config.port;
    console.log(`[agent] http://${config.host}:${port}`);
    console.log('[agent] 插件接收地址：' + `http://${config.host}:${port}/ingest`);
  });
  return server;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const server = startServer();
  const close = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
}
