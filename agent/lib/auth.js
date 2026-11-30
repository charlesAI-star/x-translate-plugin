import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { getDb } from './db.js';
import { loadConfig } from './config.js';
import { nowIso } from './util.js';

export const SESSION_COOKIE = 'kb_session';
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const key = part.slice(0, index).trim();
    if (!key) continue;
    const raw = part.slice(index + 1).trim();
    try {
      out[key] = decodeURIComponent(raw);
    } catch {
      out[key] = raw;
    }
  }
  return out;
}

export function sessionTokenFromRequest(req) {
  return parseCookies(req.headers.cookie)[SESSION_COOKIE] || '';
}

export function isSecureRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https' || Boolean(req.socket && req.socket.encrypted);
}

export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(String(password), salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 64 * 1024 * 1024
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (![N, r, p].every(Number.isInteger) || N < 1024 || r < 1 || p < 1 || N > 1 << 20) return false;
  let salt;
  let expected;
  try {
    salt = Buffer.from(parts[4], 'base64');
    expected = Buffer.from(parts[5], 'base64');
  } catch {
    return false;
  }
  if (!salt.length || !expected.length) return false;
  let actual;
  try {
    actual = scryptSync(String(password), salt, expected.length, {
      N,
      r,
      p,
      maxmem: 128 * N * r * 2
    });
  } catch {
    return false;
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function validatePassword(password) {
  const value = String(password ?? '');
  if (value.length < 8) return { ok: false, error: '密码至少需要 8 位' };
  if (value.length > 200) return { ok: false, error: '密码不能超过 200 位' };
  return { ok: true, password: value };
}

function tokenHash(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

export function createSession(userAgent = '') {
  const config = loadConfig();
  cleanupSessions();
  const token = randomBytes(32).toString('base64url');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + config.auth.sessionDays * 24 * 60 * 60 * 1000);
  getDb().prepare(`
    INSERT INTO sessions (token_hash, created_at, expires_at, last_seen_at, user_agent)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    tokenHash(token),
    now.toISOString(),
    expiresAt.toISOString(),
    now.toISOString(),
    String(userAgent || '').slice(0, 300)
  );
  return { token, expiresAt };
}

export function getSession(token) {
  if (!token) return null;
  const hash = tokenHash(token);
  const row = getDb().prepare('SELECT * FROM sessions WHERE token_hash = ?').get(hash);
  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    getDb().prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash);
    return null;
  }
  if (Date.now() - new Date(row.last_seen_at).getTime() > 60 * 60 * 1000) {
    try {
      getDb().prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(nowIso(), hash);
    } catch {
      // 会话仍然有效，last_seen 更新失败不影响鉴权。
    }
  }
  return row;
}

export function deleteSession(token) {
  if (!token) return;
  getDb().prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(token));
}

export function deleteAllSessions() {
  getDb().prepare('DELETE FROM sessions').run();
}

export function cleanupSessions() {
  try {
    getDb().prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowIso());
  } catch {
    // 清理失败不影响启动。
  }
}

export function isTokenAuthorized(req) {
  const token = String(loadConfig().token || '');
  if (!token) return false;
  const header = String(req.headers.authorization || '');
  if (!header.startsWith('Bearer ')) return false;
  const provided = header.slice(7).trim();
  if (!provided || provided.length !== token.length) return false;
  try {
    return timingSafeEqual(Buffer.from(provided), Buffer.from(token));
  } catch {
    return false;
  }
}

export function isSessionAuthorized(req) {
  return Boolean(getSession(sessionTokenFromRequest(req)));
}

export function authMethod(req) {
  if (isTokenAuthorized(req)) return 'token';
  if (isSessionAuthorized(req)) return 'password';
  return '';
}

export function setSessionCookie(res, token, expiresAt, secure) {
  const maxAge = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`
  ];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}
