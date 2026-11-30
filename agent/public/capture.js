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
const captureTitle = $('capture-title');
const captureText = $('capture-text');
const captureMode = $('capture-mode');
const sourceUrlInput = $('source-url');
const imageFile = $('image-file');
const uploadStatus = $('upload-status');
const addLinkToggle = $('add-link-toggle');
const addLinkRow = $('add-link-row');
const linkInput = $('link-input');
const addLinkBtn = $('add-link-btn');
const mediaSection = $('media-section');
const mediaGrid = $('media-grid');
const mediaCount = $('media-count');
const linksSection = $('links-section');
const linkList = $('link-list');
const linkCount = $('link-count');
const saveBtn = $('save-btn');
const captureError = $('capture-error');
const resultView = $('result-view');
const resultMessage = $('result-message');
const againBtn = $('again-btn');

const state = {
  token: localStorage.getItem(TOKEN_KEY) || '',
  method: '',
  passwordConfigured: false,
  media: [],
  autoImages: [],
  manualLinks: [],
  autoLinks: [],
  excludedLinks: new Set(),
  excludedImages: new Set(),
  uploading: 0,
  saving: false,
  syncTimer: 0
};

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
    ? '登录后即可把内容保存到家里的知识库。'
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

function hostOf(value) {
  try {
    return new URL(String(value)).hostname.replace(/^www\./, '');
  } catch {
    return '图片';
  }
}

function displayUrl(value) {
  try {
    const url = new URL(String(value));
    const path = url.pathname === '/' ? '' : url.pathname;
    const label = `${url.hostname}${path}`;
    return label.length > 90 ? `${label.slice(0, 87)}…` : label;
  } catch {
    return String(value).slice(0, 90);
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

function allMedia() {
  return [...state.media, ...state.autoImages];
}

function allLinks() {
  const seen = new Set();
  const links = [];
  for (const link of [...state.manualLinks, ...state.autoLinks]) {
    if (seen.has(link.url)) continue;
    seen.add(link.url);
    links.push(link);
  }
  return links;
}

function syncDerived() {
  const urls = urlsFromText(captureText.value);
  const knownMedia = new Set(state.media.map((item) => item.url));
  state.autoImages = urls
    .filter((url) => isImageUrl(url))
    .filter((url) => !state.excludedImages.has(url) && !knownMedia.has(url))
    .map((url) => ({
      key: `auto-image-${url}`,
      kind: 'remote',
      auto: true,
      url,
      name: hostOf(url)
    }));
  const manualLinkUrls = new Set(state.manualLinks.map((link) => link.url));
  state.autoLinks = urls
    .filter((url) => !isImageUrl(url))
    .filter((url) => !state.excludedLinks.has(url) && !manualLinkUrls.has(url))
    .map((url) => ({ url, text: '', auto: true }));
  renderMedia();
  renderLinks();
}

function revokeObjectUrl(item) {
  if (item?.objectUrl) {
    URL.revokeObjectURL(item.objectUrl);
    item.objectUrl = '';
  }
}

function removeMediaItem(item) {
  if (item.auto) {
    state.excludedImages.add(item.url);
  } else {
    revokeObjectUrl(item);
    state.media = state.media.filter((entry) => entry.key !== item.key);
  }
  syncDerived();
}

function renderMedia() {
  const items = allMedia();
  mediaSection.classList.toggle('hidden', !items.length);
  mediaCount.textContent = items.length ? `${items.length} 张` : '';
  const nodes = items.map((item) => {
    const figure = document.createElement('figure');
    figure.className = `capture-media${item.uploading ? ' is-uploading' : ''}`;
    if (!item.uploading) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'capture-remove';
      remove.title = '移除这张图片';
      remove.setAttribute('aria-label', '移除图片');
      remove.textContent = '×';
      remove.addEventListener('click', () => removeMediaItem(item));
      figure.append(remove);
    }
    const image = document.createElement('img');
    image.src = item.objectUrl || item.url;
    image.alt = item.name || '图片';
    image.loading = 'lazy';
    figure.append(image);
    const caption = document.createElement('figcaption');
    caption.textContent = item.kind === 'remote' ? '远程图片' : item.name || '上传的图片';
    figure.append(caption);
    return figure;
  });
  mediaGrid.replaceChildren(...nodes);
}

function removeLink(link) {
  if (link.auto) {
    state.excludedLinks.add(link.url);
  } else {
    state.manualLinks = state.manualLinks.filter((item) => item.url !== link.url);
  }
  syncDerived();
}

function renderLinks() {
  const links = allLinks();
  linksSection.classList.toggle('hidden', !links.length);
  linkCount.textContent = links.length ? `${links.length} 条` : '';
  const nodes = links.map((link) => {
    const chip = document.createElement('span');
    chip.className = 'capture-chip';
    const anchor = document.createElement('a');
    anchor.href = link.url;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.title = link.url;
    anchor.textContent = displayUrl(link.url);
    chip.append(anchor);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'capture-remove';
    remove.title = '移除链接';
    remove.setAttribute('aria-label', '移除链接');
    remove.textContent = '×';
    remove.addEventListener('click', () => removeLink(link));
    chip.append(remove);
    return chip;
  });
  linkList.replaceChildren(...nodes);
}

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
    const tempKey = `upload-${makeId()}`;
    const objectUrl = URL.createObjectURL(file);
    const item = {
      key: tempKey,
      kind: 'upload',
      auto: false,
      url: objectUrl,
      objectUrl,
      name: file.name || '粘贴的图片',
      uploading: true
    };
    state.media.push(item);
    state.uploading += 1;
    renderMedia();
    updateBusy();
    try {
      const data = await api('/api/uploads', {
        method: 'POST',
        headers: { 'Content-Type': mime },
        body: file
      });
      item.url = data.upload?.url || '';
      item.uploadId = data.upload?.id || '';
      item.uploading = false;
      if (!item.url) throw new ApiError('图片上传失败：服务没有返回地址');
      if (state.excludedImages.has(item.url)) state.excludedImages.delete(item.url);
    } catch (err) {
      revokeObjectUrl(item);
      state.media = state.media.filter((entry) => entry.key !== tempKey);
      if (!(err instanceof ApiError && err.status === 401)) showError(err.message);
    } finally {
      state.uploading = Math.max(0, state.uploading - 1);
      renderMedia();
      updateBusy();
    }
  }
}

function updateBusy() {
  const busy = state.saving || state.uploading > 0;
  saveBtn.disabled = busy;
  saveBtn.classList.toggle('is-busy', state.saving);
  saveBtn.textContent = state.saving ? '保存中…' : '保存到知识库';
  uploadStatus.textContent = state.uploading ? `${state.uploading} 张图片上传中…` : '';
}

function addManualUrl(value) {
  const url = trimUrl(String(value || '').trim());
  if (!url) return false;
  if (!isHttpUrl(url)) {
    showError('请输入 http:// 或 https:// 开头的链接');
    return false;
  }
  clearError();
  if (isImageUrl(url)) {
    if (!allMedia().some((item) => item.url === url)) {
      state.media.push({
        key: `remote-${url}`,
        kind: 'remote',
        auto: false,
        url,
        name: hostOf(url)
      });
    }
  } else if (!allLinks().some((link) => link.url === url)) {
    state.manualLinks.push({ url, text: '', auto: false });
  }
  syncDerived();
  return true;
}

function buildCapture() {
  const text = captureText.value.trim();
  const title = captureTitle.value.trim();
  const sourceUrl = sourceUrlInput.value.trim();
  const links = allLinks().map((link) => ({ url: link.url, text: link.text || '' }));
  const media = allMedia()
    .filter((item) => !item.uploading && item.url)
    .map((item) => ({ type: 'image', url: item.url, alt: item.name || '' }));
  return {
    schema: 'xtr.capture/1',
    id: makeId(),
    capturedAt: new Date().toISOString(),
    processingMode: captureMode.value,
    source: {
      platform: 'manual',
      type: 'note',
      url: sourceUrl,
      author: null
    },
    content: {
      title: title || null,
      text
    },
    links,
    media,
    client: { name: 'kb-capture', version: '1.0.0' }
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
  syncDerived();
  const text = captureText.value.trim();
  const sourceUrl = sourceUrlInput.value.trim();
  if (!text && !allLinks().length && !allMedia().length) {
    showError('请至少粘贴文字、链接或图片中的一项');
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
    showResult(data.message || '内容已经发送到本机 agent。');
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
  for (const item of state.media) revokeObjectUrl(item);
  captureForm.reset();
  captureMode.value = 'full';
  state.media = [];
  state.autoImages = [];
  state.manualLinks = [];
  state.autoLinks = [];
  state.excludedLinks.clear();
  state.excludedImages.clear();
  state.uploading = 0;
  state.saving = false;
  addLinkRow.classList.add('hidden');
  linkInput.value = '';
  clearError();
  renderMedia();
  renderLinks();
  updateBusy();
  resultView.classList.add('hidden');
  captureForm.classList.remove('hidden');
  captureText.focus();
}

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
  clearTimeout(state.syncTimer);
  state.syncTimer = setTimeout(syncDerived, 220);
});

captureText.addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    event.preventDefault();
    captureForm.requestSubmit();
  }
});

captureTitle.addEventListener('input', clearError);
sourceUrlInput.addEventListener('input', clearError);

imageFile.addEventListener('change', () => {
  const files = [...imageFile.files];
  imageFile.value = '';
  uploadFiles(files);
});

addLinkToggle.addEventListener('click', () => {
  const hidden = addLinkRow.classList.toggle('hidden');
  if (!hidden) linkInput.focus();
});

addLinkBtn.addEventListener('click', () => {
  if (addManualUrl(linkInput.value)) {
    linkInput.value = '';
    addLinkRow.classList.add('hidden');
  }
});

linkInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    addLinkBtn.click();
  }
});

document.addEventListener('paste', (event) => {
  if (editorView.classList.contains('hidden')) return;
  const items = [...(event.clipboardData?.items || [])];
  const files = items
    .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter(Boolean);
  if (!files.length) return;
  if (items.every((item) => item.kind === 'file')) event.preventDefault();
  uploadFiles(files);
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

syncDerived();
updateBusy();
boot();
