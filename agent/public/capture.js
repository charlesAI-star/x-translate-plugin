const TOKEN_KEY = 'kb.capture.token';
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const URL_RE = /https?:\/\/[^\s<>"'`）)】\]，。；！？、]+/gi;
const EXT_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif'
};
const UPLOAD_IMAGE_RE = /^\/uploads\/[a-f0-9-]{36}\.(?:png|jpe?g|webp|gif)$/i;
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'IFRAME', 'OBJECT', 'EMBED', 'NOSCRIPT']);
const BLOCK_TAGS = new Set([
  'P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'UL', 'OL', 'BLOCKQUOTE', 'PRE', 'HR', 'FIGURE', 'FIGCAPTION'
]);

const $ = (id) => document.getElementById(id);

const loginView = $('login-view');
const loginForm = $('login-form');
const loginTitle = $('login-title');
const loginHint = $('login-hint');
const loginPassword = $('login-password');
const loginSubmit = $('login-submit');
const loginError = $('login-error');
const tokenToggle = $('token-toggle');
const tokenForm = $('token-form');
const tokenInput = $('token-input');
const editorView = $('editor-view');
const authBadge = $('auth-badge');
const logoutBtn = $('logout-btn');
const captureForm = $('capture-form');
const captureText = $('capture-text');
const captureAgent = $('capture-agent');
const captureCase = $('capture-case');
const captureCaseField = $('capture-case-field');
const captureMode = $('capture-mode');
const sourceUrlInput = $('source-url');
const imageFile = $('image-file');
const uploadStatus = $('upload-status');
const richLink = $('rich-link');
const saveBtn = $('save-btn');
const captureError = $('capture-error');
const resultView = $('result-view');
const resultMessage = $('result-message');
const againBtn = $('again-btn');

const state = {
  token: localStorage.getItem(TOKEN_KEY) || '',
  method: '',
  passwordConfigured: false,
  uploading: 0,
  saving: false,
  lastRange: null
};

// 入口可以通过 ?agent=knowledge 预选专家；未启用或未知的专家回退到默认值。
const requestedAgent = new URLSearchParams(window.location.search).get('agent');
if (requestedAgent && captureAgent) {
  const option = [...captureAgent.options].find(
    (item) => item.value === requestedAgent && !item.disabled
  );
  if (option) captureAgent.value = requestedAgent;
}

class ApiError extends Error {
  constructor(message, { code = '', status = 0 } = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

async function api(path, options = {}) {
  const { json, allow401 = false, headers: rawHeaders, ...rest } = options;
  const headers = new Headers(rawHeaders || {});
  if (state.token) headers.set('Authorization', `Bearer ${state.token}`);
  let body = rest.body;
  if (json !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(json);
  }
  let res;
  try {
    res = await fetch(path, {
      ...rest,
      body,
      headers,
      credentials: 'same-origin'
    });
  } catch {
    throw new ApiError('无法连接知识库服务，请检查网络或本机 agent 是否在运行');
  }
  const text = await res.text();
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = {};
    }
  }
  if (!res.ok) {
    const message = data?.error?.message || `请求失败（${res.status}）`;
    if (res.status === 401 && !allow401) {
      showLogin({
        passwordConfigured: state.passwordConfigured,
        message: '登录已过期，请重新登录'
      });
    }
    throw new ApiError(message, { code: data?.error?.code || '', status: res.status });
  }
  return data;
}

function showLogin({ passwordConfigured = state.passwordConfigured, message = '', keepError = false } = {}) {
  state.method = '';
  state.passwordConfigured = Boolean(passwordConfigured);
  editorView.classList.add('hidden');
  loginView.classList.remove('hidden');
  authBadge.classList.add('hidden');
  logoutBtn.classList.add('hidden');

  loginForm.classList.toggle('hidden', !state.passwordConfigured);
  loginTitle.textContent = state.passwordConfigured ? '输入访问密码' : '需要登录';
  loginHint.textContent = state.passwordConfigured
    ? '登录后即可新增内容，也可以切换到知识库查看已有记录。'
    : '本机还没有设置远程访问密码。可以在本机打开 http://127.0.0.1:8787/ 设置密码，或改用 Token 登录。';

  if (message) showLoginError(message);
  else if (!keepError) clearLoginError();

  const showToken = Boolean(state.token) || !state.passwordConfigured;
  tokenForm.classList.toggle('hidden', !showToken);
  tokenToggle.textContent = showToken ? '收起 Token 登录' : '改用 Token 登录';
  if (showToken && state.token) tokenInput.value = state.token;

  loginSubmit.disabled = false;
  if (state.passwordConfigured) loginPassword.focus();
  else if (showToken) tokenInput.focus();
}

function showEditor(method) {
  state.method = method || 'session';
  loginView.classList.add('hidden');
  editorView.classList.remove('hidden');
  clearLoginError();
  const labels = { local: '本机访问', password: '密码登录', token: 'Token 登录' };
  authBadge.textContent = labels[state.method] || '已登录';
  authBadge.classList.remove('hidden');
  logoutBtn.classList.toggle('hidden', state.method === 'local');
  if (!state.saving) captureText.focus({ preventScroll: true });
  loadCaseOptions().catch(() => {});
}

async function loadCaseOptions() {
  if (!captureCase || !captureCaseField) return;
  const requested = new URLSearchParams(window.location.search).get('case') || '';
  const previous = captureCase.value;
  const data = await api('/api/cases?status=open');
  const cases = Array.isArray(data.cases) ? data.cases : [];
  while (captureCase.options.length > 1) captureCase.remove(1);
  for (const item of cases) captureCase.append(new Option(item.title, item.id));
  const target = [requested, previous].find((value) => value && cases.some((item) => item.id === value));
  captureCase.value = target || '';
  captureCaseField.classList.toggle('hidden', cases.length === 0);
}

function showLoginError(message) {
  loginError.textContent = message;
  loginError.classList.remove('hidden');
}

function clearLoginError() {
  loginError.textContent = '';
  loginError.classList.add('hidden');
}

function showError(message) {
  captureError.textContent = message;
  captureError.classList.remove('hidden');
}

function clearError() {
  captureError.textContent = '';
  captureError.classList.add('hidden');
}

function makeId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const random = (Math.random() * 16) | 0;
    const value = char === 'x' ? random : (random & 0x3) | 0x8;
    return value.toString(16);
  });
}

function isHttpUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function isImageUrl(value) {
  try {
    const url = new URL(String(value));
    if (!/^https?:$/.test(url.protocol)) return false;
    if (/\.(?:png|jpe?g|webp|gif)$/i.test(url.pathname)) return true;
    return /^(?:png|jpe?g|webp|gif)$/i.test(url.searchParams.get('format') || '');
  } catch {
    return false;
  }
}

function countChar(text, char) {
  let count = 0;
  for (const item of text) if (item === char) count += 1;
  return count;
}

function trimUrl(value) {
  let url = String(value || '');
  while (url && /[.,;:!?，。；：！？、"'”’]/.test(url.slice(-1))) {
    url = url.slice(0, -1);
  }
  for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']]) {
    while (url.endsWith(close) && countChar(url, close) > countChar(url, open)) {
      url = url.slice(0, -1);
    }
  }
  return url;
}

function urlsFromText(text) {
  const matches = String(text || '').match(URL_RE) || [];
  const seen = new Set();
  const urls = [];
  for (const match of matches) {
    const url = trimUrl(match);
    if (!url || seen.has(url) || !isHttpUrl(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  return urls;
}

/* Rich text editor */

function editorContains(node) {
  return Boolean(node) && (node === captureText || captureText.contains(node));
}

function rememberSelection() {
  const selection = window.getSelection();
  if (!selection || !selection.rangeCount) return;
  const range = selection.getRangeAt(0);
  if (editorContains(range.commonAncestorContainer)) state.lastRange = range.cloneRange();
}

function restoreSelection() {
  captureText.focus({ preventScroll: true });
  const selection = window.getSelection();
  if (!selection) return;
  if (state.lastRange && editorContains(state.lastRange.commonAncestorContainer)) {
    selection.removeAllRanges();
    selection.addRange(state.lastRange);
    return;
  }
  const range = document.createRange();
  range.selectNodeContents(captureText);
  range.collapse(false);
  selection.removeAllRanges();
  selection.addRange(range);
}

function insertNodeAtSelection(node) {
  restoreSelection();
  const selection = window.getSelection();
  if (!selection || !selection.rangeCount) return;
  const range = selection.getRangeAt(0);
  range.deleteContents();
  range.insertNode(node);
  range.setStartAfter(node);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
  state.lastRange = range.cloneRange();
}

function insertPlainText(text) {
  restoreSelection();
  const selection = window.getSelection();
  if (!selection || !selection.rangeCount) return;
  const range = selection.getRangeAt(0);
  range.deleteContents();
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const fragment = document.createDocumentFragment();
  let last = null;
  lines.forEach((line, index) => {
    if (index > 0) {
      last = document.createElement('br');
      fragment.append(last);
    }
    if (line) {
      last = document.createTextNode(line);
      fragment.append(last);
    }
  });
  if (!last) return;
  range.insertNode(fragment);
  range.setStartAfter(last);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
  state.lastRange = range.cloneRange();
}

function inlineMarkdown(node) {
  if (node.nodeType === Node.TEXT_NODE) {
    return String(node.nodeValue || "")
      .replace(/\u200b/g, "")
      .replace(/\u00a0/g, " ")
      .replace(/\s+/g, ' ');
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  const tag = node.tagName;
  if (SKIP_TAGS.has(tag)) return '';
  const inner = Array.from(node.childNodes).map(inlineMarkdown).join('');
  switch (tag) {
    case 'BR':
      return '\n\n';
    case 'STRONG':
    case 'B':
      return inner.trim() ? `**${inner.trim()}**` : '';
    case 'EM':
    case 'I':
      return inner.trim() ? `*${inner.trim()}*` : '';
    case 'CODE': {
      const value = inner.trim();
      return value ? `\`${value.replace(/`/g, '')}\`` : '';
    }
    case 'A': {
      const href = node.getAttribute('href') || '';
      if (!isHttpUrl(href)) return inner;
      const label = inner.trim() || href;
      return `[${label}](${href})`;
    }
    case 'IMG': {
      const src = node.getAttribute('src') || '';
      if (!isHttpUrl(src) && !UPLOAD_IMAGE_RE.test(src)) return '';
      const alt = String(node.getAttribute('alt') || '').replace(/[\]\n]/g, ' ').trim();
      return `![${alt}](${src})`;
    }
    default:
      return inner;
  }
}

function listMarkdown(node) {
  const ordered = node.tagName === 'OL';
  const items = [];
  for (const child of node.children) {
    if (child.tagName !== 'LI') continue;
    const text = Array.from(child.childNodes)
      .filter((item) => !(item.nodeType === Node.ELEMENT_NODE && (item.tagName === 'UL' || item.tagName === 'OL')))
      .map(inlineMarkdown)
      .join('')
      .trim();
    if (text) items.push(`${ordered ? `${items.length + 1}.` : '-'} ${text}`);
  }
  return items.join('\n');
}

function blockChildren(node) {
  const blocks = [];
  let buffer = [];
  const flush = () => {
    const text = buffer.join('').trim();
    if (text) blocks.push(text);
    buffer = [];
  };
  for (const child of node.childNodes) {
    if (child.nodeType === Node.ELEMENT_NODE && BLOCK_TAGS.has(child.tagName)) {
      flush();
      blocks.push(...blockMarkdown(child));
    } else {
      buffer.push(inlineMarkdown(child));
    }
  }
  flush();
  return blocks;
}

function blockMarkdown(node) {
  const tag = node.tagName;
  if (SKIP_TAGS.has(tag)) return [];
  if (tag === 'HR') return ['---'];
  if (tag === 'PRE') {
    const code = String(node.textContent || '').replace(/\n$/, '');
    return code ? [`\`\`\`\n${code}\n\`\`\``] : [];
  }
  if (/^H[1-6]$/.test(tag)) {
    const level = Number(tag.slice(1));
    const text = inlineMarkdown(node).trim();
    return text ? [`${'#'.repeat(level)} ${text}`] : [];
  }
  if (tag === 'BLOCKQUOTE') {
    const inner = blockChildren(node);
    if (!inner.length) return [];
    const quoted = inner.join('\n\n').split('\n').map((line) => `> ${line}`).join('\n');
    return [quoted];
  }
  if (tag === 'UL' || tag === 'OL') {
    const list = listMarkdown(node);
    return list ? [list] : [];
  }
  if (Array.from(node.children).some((child) => BLOCK_TAGS.has(child.tagName))) {
    return blockChildren(node);
  }
  const text = inlineMarkdown(node).trim();
  return text ? [text] : [];
}

function editorMarkdown() {
  const blocks = [];
  let buffer = [];
  const flush = () => {
    const text = buffer.join('').trim();
    if (text) blocks.push(text);
    buffer = [];
  };
  for (const child of captureText.childNodes) {
    if (child.nodeType === Node.ELEMENT_NODE && BLOCK_TAGS.has(child.tagName)) {
      flush();
      blocks.push(...blockMarkdown(child));
    } else {
      buffer.push(inlineMarkdown(child));
    }
  }
  flush();
  return blocks.filter(Boolean).join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
}

function insertImage(url, alt) {
  const wrapper = document.createElement('div');
  const image = document.createElement('img');
  image.src = url;
  image.alt = alt || '图片';
  image.loading = 'lazy';
  wrapper.append(image);
  insertNodeAtSelection(wrapper);
  clearError();
}

function toggleLink() {
  const raw = window.prompt('输入链接地址（http:// 或 https://）', 'https://');
  if (raw === null) return;
  const url = raw.trim();
  if (!isHttpUrl(url)) {
    showError('链接必须以 http:// 或 https:// 开头');
    return;
  }
  restoreSelection();
  const selection = window.getSelection();
  if (!selection || !selection.rangeCount) return;
  const range = selection.getRangeAt(0);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer';
  if (range.collapsed) {
    anchor.textContent = url;
  } else {
    anchor.append(range.extractContents());
    if (!anchor.textContent.trim()) anchor.textContent = url;
  }
  range.insertNode(anchor);
  range.setStartAfter(anchor);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
  state.lastRange = range.cloneRange();
  clearError();
}

function applyCommand(button) {
  restoreSelection();
  document.execCommand(button.dataset.command, false, button.dataset.value || null);
  rememberSelection();
  clearError();
}

/* Uploads and saving */

function imageMime(file) {
  if (ALLOWED_IMAGE_TYPES.has(file.type)) return file.type;
  const ext = String(file.name || '').split('.').pop().toLowerCase();
  return EXT_MIME[ext] || '';
}

async function uploadFiles(fileList) {
  const files = [...fileList].filter((file) => file && file.size >= 0);
  if (!files.length) return;
  if (!state.method) {
    showLogin({ passwordConfigured: state.passwordConfigured, message: '请先登录再上传图片' });
    return;
  }
  clearError();
  for (const file of files) {
    const mime = imageMime(file);
    if (!mime) {
      showError(`不支持的文件类型${file.name ? `：${file.name}` : ''}，只支持 PNG、JPEG、WebP、GIF`);
      continue;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      showError(`${file.name || '图片'} 超过 10 MB，无法上传`);
      continue;
    }
    state.uploading += 1;
    updateBusy();
    try {
      const data = await api('/api/uploads', {
        method: 'POST',
        headers: { 'Content-Type': mime },
        body: file
      });
      const url = data.upload?.url || '';
      if (!url) throw new ApiError('图片上传失败：服务没有返回地址');
      insertImage(url, file.name || '图片');
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) showError(err.message);
    } finally {
      state.uploading = Math.max(0, state.uploading - 1);
      updateBusy();
    }
  }
}

function saveTargetLabel() {
  if (!captureAgent || captureAgent.value === 'knowledge') return '知识库';
  const option = captureAgent.selectedOptions?.[0];
  return option ? option.textContent.trim() : '个人助理';
}

function updateBusy() {
  const busy = state.saving || state.uploading > 0;
  saveBtn.disabled = busy;
  saveBtn.classList.toggle('is-busy', state.saving);
  saveBtn.textContent = state.saving ? '保存中…' : `保存到${saveTargetLabel()}`;
  uploadStatus.textContent = state.uploading ? `${state.uploading} 张图片上传中…` : '';
}

function buildCapture() {
  const text = editorMarkdown();
  const sourceUrl = sourceUrlInput.value.trim();
  const links = urlsFromText(text)
    .filter((url) => !isImageUrl(url))
    .map((url) => ({ url, text: '' }));
  return {
    schema: 'xtr.capture/1',
    id: makeId(),
    capturedAt: new Date().toISOString(),
    agentId: captureAgent?.value || 'knowledge',
    processingMode: captureMode.value,
    source: {
      platform: 'manual',
      type: 'note',
      url: sourceUrl,
      author: null
    },
    content: {
      title: null,
      text,
      format: 'markdown'
    },
    links,
    media: [],
    client: { name: 'kb-capture', version: '2.0.0' }
  };
}

async function handleSave(event) {
  event.preventDefault();
  if (state.saving) return;
  if (state.uploading > 0) {
    showError('图片还在上传，请稍候再保存');
    return;
  }
  clearError();
  const text = editorMarkdown();
  const sourceUrl = sourceUrlInput.value.trim();
  if (!text) {
    showError('请先输入内容或插入图片');
    return;
  }
  if (sourceUrl && !isHttpUrl(sourceUrl)) {
    showError('原文链接必须以 http:// 或 https:// 开头');
    return;
  }
  state.saving = true;
  updateBusy();
  try {
    const data = await api('/ingest', { method: 'POST', json: buildCapture() });
    let message = data.message || '内容已经发送到本机 agent。';
    const caseId = captureCase?.value || '';
    if (caseId && data.id) {
      const label = captureCase.selectedOptions?.[0]?.textContent || '案例';
      try {
        await api(`/api/cases/${encodeURIComponent(caseId)}/entries`, {
          method: 'POST',
          json: { entry_id: data.id }
        });
        message = `已保存，并加入案例「${label}」。`;
      } catch (err) {
        message = `内容已保存，但加入案例失败：${err.message}`;
      }
    }
    showResult(message);
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401)) showError(err.message);
  } finally {
    state.saving = false;
    updateBusy();
  }
}

function showResult(message) {
  captureForm.classList.add('hidden');
  resultView.classList.remove('hidden');
  resultMessage.textContent = message;
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function resetForm() {
  captureForm.reset();
  captureText.replaceChildren();
  captureAgent.value = 'knowledge';
  captureMode.value = 'full';
  state.uploading = 0;
  state.saving = false;
  state.lastRange = null;
  clearError();
  updateBusy();
  resultView.classList.add('hidden');
  captureForm.classList.remove('hidden');
  captureText.focus();
}

/* Auth and events */

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const password = loginPassword.value;
  if (!password) {
    showLoginError('请输入密码');
    return;
  }
  clearLoginError();
  loginSubmit.disabled = true;
  try {
    await api('/api/auth/login', { method: 'POST', json: { password }, allow401: true });
    loginPassword.value = '';
    state.passwordConfigured = true;
    showEditor('password');
  } catch (err) {
    showLoginError(err.message);
    if (err.code === 'password_not_set') {
      state.passwordConfigured = false;
      loginForm.classList.add('hidden');
      tokenForm.classList.remove('hidden');
      loginHint.textContent = '本机还没有设置远程访问密码，可以改用 Token 登录。';
      tokenInput.focus();
    }
  } finally {
    loginSubmit.disabled = false;
  }
});

tokenToggle.addEventListener('click', () => {
  const hidden = tokenForm.classList.toggle('hidden');
  tokenToggle.textContent = hidden ? '改用 Token 登录' : '收起 Token 登录';
  if (!hidden) tokenInput.focus();
});

tokenForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const token = tokenInput.value.trim();
  if (!token) {
    showLoginError('请输入 Token');
    return;
  }
  clearLoginError();
  state.token = token;
  localStorage.setItem(TOKEN_KEY, token);
  try {
    const data = await api('/api/auth/session', { allow401: true });
    if (!data.authenticated) {
      state.token = '';
      localStorage.removeItem(TOKEN_KEY);
      throw new ApiError('Token 无效或已被更换');
    }
    showEditor(data.method || 'token');
  } catch (err) {
    showLoginError(err.message);
  }
});

logoutBtn.addEventListener('click', async () => {
  try {
    await api('/api/auth/logout', { method: 'POST', json: {} });
  } catch {
    // 本地退出失败也要清掉前端状态。
  }
  state.token = '';
  localStorage.removeItem(TOKEN_KEY);
  tokenInput.value = '';
  showLogin({
    passwordConfigured: state.passwordConfigured,
    message: '已退出登录'
  });
});

captureText.addEventListener('input', () => {
  clearError();
  rememberSelection();
});

captureText.addEventListener('keyup', rememberSelection);
captureText.addEventListener('mouseup', rememberSelection);

captureText.addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    event.preventDefault();
    captureForm.requestSubmit();
  }
});

document.addEventListener('selectionchange', () => {
  const selection = window.getSelection();
  if (selection?.rangeCount && editorContains(selection.anchorNode)) rememberSelection();
});

for (const button of document.querySelectorAll('[data-command]')) {
  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('click', () => applyCommand(button));
}

richLink.addEventListener('mousedown', (event) => event.preventDefault());
richLink.addEventListener('click', toggleLink);

document.execCommand('styleWithCSS', false, false);

sourceUrlInput.addEventListener('input', clearError);
captureAgent?.addEventListener('change', updateBusy);

imageFile.addEventListener('change', () => {
  const files = [...imageFile.files];
  imageFile.value = '';
  uploadFiles(files);
});

document.addEventListener('paste', (event) => {
  if (editorView.classList.contains('hidden')) return;
  const items = [...(event.clipboardData?.items || [])];
  const files = items
    .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter(Boolean);
  if (files.length) {
    event.preventDefault();
    uploadFiles(files);
    return;
  }
  const plain = event.clipboardData?.getData('text/plain') || '';
  const html = event.clipboardData?.getData('text/html') || '';
  const text = plain || (html ? new DOMParser().parseFromString(html, 'text/html').body.innerText : '');
  if (!text) return;
  event.preventDefault();
  insertPlainText(text);
});

editorView.addEventListener('dragover', (event) => {
  if (![...(event.dataTransfer?.items || [])].some((item) => item.kind === 'file')) return;
  event.preventDefault();
  editorView.classList.add('is-dragover');
});

editorView.addEventListener('dragleave', (event) => {
  if (event.target === editorView) editorView.classList.remove('is-dragover');
});

editorView.addEventListener('drop', (event) => {
  editorView.classList.remove('is-dragover');
  const files = [...(event.dataTransfer?.files || [])].filter((file) => file.type.startsWith('image/'));
  if (!files.length) return;
  event.preventDefault();
  uploadFiles(files);
});

captureForm.addEventListener('submit', handleSave);
againBtn.addEventListener('click', resetForm);

async function boot() {
  try {
    const data = await api('/api/auth/session', { allow401: true });
    state.passwordConfigured = Boolean(data.passwordConfigured);
    if (data.authenticated) {
      showEditor(data.method || 'session');
    } else {
      showLogin({
        passwordConfigured: state.passwordConfigured,
        message: state.token ? '保存的 Token 已失效，请重新登录' : ''
      });
    }
  } catch (err) {
    showLogin({ message: err.message, keepError: true });
  }
}

updateBusy();
boot();
