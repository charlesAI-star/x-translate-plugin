(() => {
  'use strict';

  const TOKEN_KEY = 'xtr.kb.token';
  const EXPANDED_KEY = 'xtr.kb.expandedCategories';
  const PAGE_SIZE = 30;
  const STATUS_LABELS = {
    pending: '待整理',
    processing: '整理中',
    saved: '仅保存',
    classified: '已分类待分析',
    ready: '已分析',
    failed: '失败',
    done: '完成',
    running: '运行中',
    completed: '已完成',
    interrupted: '已中断',
    cancelled: '已取消'
  };
  const MODE_LABELS = { save: '仅保存', classify: '仅整理', full: '完整分析' };
  const TASK_LABELS = {
    save: '保存',
    classify: '整理分类',
    full: '完整分析',
    idea: '想法梳理',
    task: '任务整理',
    health: '健康记录'
  };
  const IDEA_STAGE_LABELS = { seed: '种子', exploring: '发散中', validating: '验证中', actionable: '可行动' };
  const TASK_PRIORITY_LABELS = { high: '高优先级', medium: '中优先级', low: '低优先级' };
  const KNOWLEDGE_VIEWS = new Set(['entries', 'weekly', 'summaries', 'categories']);
  const KNOWLEDGE_AGENT = 'knowledge';
  const PHASE_LABELS = {
    scan: '扫描',
    govern: '分类治理',
    analyze: '全量分析',
    summarize: '分类总结',
    report: '生成周报',
    done: '完成',
    cancelled: '已取消',
    failed: '失败'
  };

  const state = {
    token: localStorage.getItem(TOKEN_KEY) || '',
    authMethod: '',
    authMode: 'password',
    passwordConfigured: false,
    view: 'assistant',
    category: '',
    status: '',
    deleted: false,
    q: '',
    sort: 'newest',
    date: '',
    limit: PAGE_SIZE,
    items: [],
    total: 0,
    loading: false,
    loadError: null,
    stats: null,
    tree: [],
    all: [],
    agents: [],
    pendingProposals: [],
    inboxCounts: null,
    expert: '',
    caseId: '',
    caseFilter: 'open',
    searchQuery: '',
    expandedCategories: loadExpandedCategories(),
    knowledgeOpen: false,
    entry: null,
    weekly: null,
    currentWeekly: null,
    activity: null,
    activityYear: null,
    activityLoading: false,
    listDirty: false
  };

  let entryPollTimer = null;
  let weeklyPollTimer = null;
  let searchTimer = null;

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (value === true) node.setAttribute(key, '');
      else node.setAttribute(key, value);
    }
    for (const child of children.flat(Infinity)) {
      if (child === undefined || child === null || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function trustedHtml(tag, className, html) {
    const node = el(tag, { class: className });
    node.innerHTML = html || '';
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function badge(text, className = '') {
    return el('span', { class: `badge ${className}`.trim(), text });
  }

  function statusBadge(status) {
    return badge(STATUS_LABELS[status] || status, `status-${status}`);
  }

  function isHttpUrl(value) {
    try {
      const url = new URL(String(value));
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  }

  function isUploadUrl(value) {
    return /^\/uploads\/[a-f0-9-]{36}\.(?:png|jpe?g|webp|gif)$/i.test(String(value || ''));
  }

  function isMediaUrl(value) {
    return isHttpUrl(value) || isUploadUrl(value);
  }

  function fmtDate(value, withTime = true) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('zh-CN', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {})
      }).format(date);
    } catch {
      return String(value);
    }
  }

  function fmtShortDate(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' }).format(date);
    } catch {
      return '';
    }
  }

  function toast(message, type = '') {
    const node = $('#toast');
    if (!node) return;
    node.textContent = message;
    node.className = `toast show ${type}`.trim();
    // 打开的 <dialog> 位于浏览器 top layer，普通 z-index 的提示会被它盖住。
    // 用 manual popover 把 toast 也放进 top layer，保证在设置弹窗之上可见。
    if (typeof node.showPopover === 'function') {
      try {
        if (!node.matches(':popover-open')) node.showPopover();
      } catch {
        // 不支持 popover 时退回普通定位。
      }
    }
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => {
      node.className = 'toast';
      if (typeof node.hidePopover === 'function') {
        try {
          node.hidePopover();
        } catch {
          // 已经关闭时忽略。
        }
      }
    }, type === 'error' ? 4200 : 2600);
  }

  function notifyError(err) {
    if (!err || err.code === 'AUTH_REQUIRED') return;
    toast(err.message || '操作失败', 'error');
  }

  async function run(fn) {
    try {
      return await fn();
    } catch (err) {
      notifyError(err);
      return undefined;
    }
  }

  async function api(path, options = {}) {
    const headers = {};
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    let body;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    let response;
    try {
      response = await fetch(path, { method: options.method || 'GET', headers, body });
    } catch {
      const err = new Error('无法连接本地服务，请确认 agent 已启动');
      err.code = 'network_error';
      throw err;
    }
    const text = await response.text();
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = {};
      }
    }
    if (response.status === 401) {
      if (state.token) {
        state.token = '';
        localStorage.removeItem(TOKEN_KEY);
      }
      state.authMethod = '';
      showAuthDialog(state.passwordConfigured ? 'password' : 'token');
      const err = new Error('登录已过期，请重新登录');
      err.code = 'AUTH_REQUIRED';
      throw err;
    }
    if (!response.ok || data.ok === false) {
      const err = new Error(data?.error?.message || `请求失败（HTTP ${response.status}）`);
      err.code = data?.error?.code || 'http_error';
      err.status = response.status;
      throw err;
    }
    return data;
  }

  /* Dialogs */

  function openDialog(dialog) {
    if (!dialog || dialog.open) return;
    try {
      dialog.showModal();
    } catch {
      dialog.setAttribute('open', '');
    }
  }

  function closeDialog(dialog) {
    if (!dialog || !dialog.open) return;
    dialog.close();
  }

  function closeAllDialogs(except = null) {
    $$('dialog[open]').forEach((dialog) => {
      if (dialog !== except) closeDialog(dialog);
    });
  }

  function updateAuthUi() {
    const canManage = state.authMethod === 'local' || state.authMethod === 'token';
    $('#btn-settings')?.classList.toggle('hidden', !canManage);
    $('#btn-logout')?.classList.toggle('hidden', !state.authMethod || state.authMethod === 'local');
  }

  function showAuthError(message) {
    const node = $('#auth-error');
    if (!node) return;
    node.textContent = message || '';
    node.classList.toggle('hidden', !message);
  }

  function updateAuthDialog() {
    const passwordMode = state.passwordConfigured && state.authMode === 'password';
    $('#auth-password-field')?.classList.toggle('hidden', !passwordMode);
    $('#auth-token-field')?.classList.toggle('hidden', passwordMode);
    const toggle = $('#auth-toggle-mode');
    if (toggle) {
      toggle.classList.toggle('hidden', !state.passwordConfigured);
      toggle.textContent = passwordMode ? '改用 Token 登录' : '改用密码登录';
    }
    const title = $('#auth-title');
    if (title) title.textContent = passwordMode ? '登录个人助理' : '需要访问凭证';
    const hint = $('#auth-hint');
    if (hint) {
      hint.textContent = passwordMode
        ? '输入访问密码后即可查看和新增内容。'
        : state.passwordConfigured
          ? '输入 agent Token 后继续。'
          : '本机还没有设置远程访问密码。可以改用 Token，或先在本机设置页设置密码。';
    }
    const submit = $('#auth-submit');
    if (submit) submit.textContent = passwordMode ? '登录' : '继续';
  }

  function showAuthDialog(mode = '') {
    state.authMode = mode || (state.passwordConfigured && !state.token ? 'password' : 'token');
    if (!state.passwordConfigured) state.authMode = 'token';
    updateAuthDialog();
    showAuthError('');
    closeAllDialogs($('#auth-dialog'));
    openDialog($('#auth-dialog'));
    setTimeout(() => {
      const target = state.authMode === 'password' ? $('#auth-password') : $('#auth-token');
      target?.focus();
    }, 30);
  }

  function renderLoggedOut() {
    const content = $('#content');
    if (!content) return;
    clear(content);
    content.append(
      el(
        'div',
        { class: 'empty' },
        el('h3', { text: '登录后查看知识库' }),
        el('p', { text: '输入远程访问密码或 Token，即可查看已保存的内容并新增笔记。' })
      )
    );
    $('#topbar')?.classList.add('hidden');
  }

  /* Status and categories */

  function applyStatus(data) {
    state.stats = data.stats;
    state.inboxCounts = data.inbox || null;
    state.currentWeekly = data.currentWeekly;
    updateCounts();
    updateLlmStatus(data.llm);
    if (state.currentWeekly) startWeeklyPolling();
  }

  function updateInboxCount(total) {
    const node = $('#count-inbox');
    if (!node) return;
    const value = Number(total) || 0;
    node.textContent = String(value);
    node.classList.toggle('hidden', !value);
  }

  async function refreshStatus() {
    const data = await api(`/api/status?agent_id=${KNOWLEDGE_AGENT}`);
    applyStatus(data);
    return data;
  }

  function updateCounts() {
    const stats = state.stats;
    if (!stats) return;
    const by = stats.byStatus || {};
    const set = (id, value) => {
      const node = $(id);
      if (node) node.textContent = String(value || 0);
    };
    set('#count-all', stats.total);
    set('#count-pending', (by.pending || 0) + (by.processing || 0));
    set('#count-saved', by.saved);
    set('#count-classified', by.classified);
    set('#count-ready', by.ready);
    set('#count-failed', by.failed);
    set('#count-deleted', stats.deleted);
    const proposals = Number(stats.pendingProposals || 0);
    for (const id of ['#count-proposals', '#knowledge-alert']) {
      const node = $(id);
      if (!node) continue;
      node.textContent = String(proposals);
      node.classList.toggle('hidden', !proposals);
    }
    updateInboxCount(state.inboxCounts?.total || 0);
  }

  function updateLlmStatus(llm) {
    const node = $('#llm-status');
    if (!node) return;
    clear(node);
    const ok = llm && llm.status === 'ok';
    node.className = `llm-status ${ok ? 'ok' : 'bad'}`;
    node.append(el('i', { class: 'dot' }));
    node.append(
      document.createTextNode(ok ? 'Claude CLI 可用' : 'Claude CLI 不可用')
    );
    node.title = ok ? `引擎：${llm.provider || 'claude-cli'}` : '请检查 claude 命令是否可用';
  }

  function applyCategories(data) {
    state.tree = data.tree || [];
    state.all = data.all || [];
    state.pendingProposals = data.pendingProposals || [];
    renderCategoryTree();
    const count = state.pendingProposals.length;
    for (const id of ['#count-proposals', '#knowledge-alert']) {
      const node = $(id);
      if (!node) continue;
      node.textContent = String(count);
      node.classList.toggle('hidden', !count);
    }
  }

  async function refreshCategories() {
    const data = await api('/api/categories');
    applyCategories(data);
    return data;
  }

  function applyAgents(agents) {
    state.agents = Array.isArray(agents) ? agents : [];
    updateAgentCount();
    const stateNode = $('#knowledge-state');
    if (stateNode) {
      const knowledge = state.agents.find((agent) => agent.id === 'knowledge');
      const enabled = knowledge ? knowledge.enabled : true;
      stateNode.textContent = enabled ? '已启用' : '未启用';
      stateNode.classList.toggle('off', !enabled);
    }
  }

  function updateAgentCount() {
    const node = $('#count-agents');
    if (!node) return;
    node.textContent = String(state.agents.filter((agent) => agent.enabled).length);
  }

  function agentName(id) {
    const agent = state.agents.find((item) => item.id === id);
    return agent ? agent.name : id;
  }

  function modeLabel(entry) {
    const agentId = entry.agent_id || KNOWLEDGE_AGENT;
    if (entry.processing_mode === 'save') return MODE_LABELS.save;
    if (agentId === 'idea') return '想法整理';
    if (agentId === 'task') return '任务整理';
    if (agentId === 'health') return '健康记录';
    return MODE_LABELS[entry.processing_mode] || entry.processing_mode;
  }

  function formatDuration(ms) {
    if (ms === null || ms === undefined) return '';
    if (ms < 1000) return `${Math.round(ms)} ms`;
    return `${(ms / 1000).toFixed(1)} s`;
  }

  function categoryName(key) {
    const category = state.all.find((item) => item.key === key);
    return category ? category.name : key;
  }

  function loadExpandedCategories() {
    try {
      const parsed = JSON.parse(localStorage.getItem(EXPANDED_KEY) || '[]');
      return new Set(Array.isArray(parsed) ? parsed.filter((key) => typeof key === 'string') : []);
    } catch {
      return new Set();
    }
  }

  function saveExpandedCategories() {
    try {
      localStorage.setItem(EXPANDED_KEY, JSON.stringify([...state.expandedCategories]));
    } catch {
      // 隐私模式下 localStorage 可能不可写，忽略即可。
    }
  }

  function toggleCategory(key) {
    if (state.expandedCategories.has(key)) state.expandedCategories.delete(key);
    else state.expandedCategories.add(key);
    saveExpandedCategories();
    renderCategoryTree();
  }

  function renderCategoryTree() {
    const root = $('#category-tree');
    if (!root) return;
    clear(root);
    if (!state.tree.length) {
      root.append(el('div', { class: 'muted small', text: '还没有分类' }));
      return;
    }
    for (const l1 of state.tree) {
      const group = el('div', { class: 'cat-group' });
      const hasChildren = Boolean(l1.children?.length);
      const expanded = hasChildren && state.expandedCategories.has(l1.key);
      group.classList.toggle('expanded', expanded);
      group.append(categoryRow(l1, 'l1', { hasChildren, expanded }));
      if (expanded) {
        const children = el('div', { class: 'cat-children' });
        for (const l2 of l1.children) children.append(categoryRow(l2, 'l2'));
        group.append(children);
      }
      root.append(group);
    }
  }

  function categoryRow(category, level, options = {}) {
    const active =
      state.view === 'entries' &&
      !state.deleted &&
      !state.status &&
      state.category === category.key;
    const row = el('div', { class: `cat-row ${level} ${active ? 'active' : ''}` });
    if (level === 'l1') {
      if (options.hasChildren) {
        const toggle = el('button', {
          class: 'cat-toggle',
          type: 'button',
          'aria-expanded': options.expanded ? 'true' : 'false',
          'aria-label': options.expanded ? '收起子分类' : '展开子分类',
          title: options.expanded ? '收起子分类' : '展开子分类',
          onclick: (event) => {
            event.stopPropagation();
            toggleCategory(category.key);
          }
        });
        toggle.append(el('span', { class: 'cat-chevron' }));
        row.append(toggle);
      } else {
        row.append(el('span', { class: 'cat-toggle cat-toggle-empty', 'aria-hidden': 'true' }));
      }
    }
    const button = el('button', {
      class: 'cat-name',
      type: 'button',
      title: category.description || category.name,
      onclick: () => filterByCategory(category.key)
    });
    button.append(el('span', { class: 'cat-dot' }));
    button.append(el('span', { text: category.name }));
    if (level === 'l1' && category.fixed) {
      button.append(el('span', { class: 'cat-lock', text: '固定' }));
    }
    row.append(button);
    row.append(el('span', { class: 'cat-count', text: String(category.count || 0) }));
    return row;
  }

  function filterByCategory(key) {
    state.view = 'entries';
    state.category = key;
    state.status = '';
    state.deleted = false;
    state.date = '';
    state.limit = PAGE_SIZE;
    state.items = [];
    state.q = '';
    const search = $('#search');
    if (search) search.value = '';
    updateNav();
    refreshCategories().catch(() => {});
    loadEntries();
  }

  function syncKnowledgeSection() {
    const section = $('#knowledge-section');
    const toggle = $('#knowledge-toggle');
    if (!section) return;
    section.classList.toggle('collapsed', !state.knowledgeOpen);
    if (toggle) toggle.setAttribute('aria-expanded', state.knowledgeOpen ? 'true' : 'false');
  }

  function updateNav() {
    syncKnowledgeSection();
    $$('.nav-item').forEach((button) => button.classList.remove('active'));
    if (state.date) return;
    if (state.view === 'expert') {
      $$('.nav-item').find((button) => button.dataset.view === 'agents')?.classList.add('active');
      return;
    }
    if (state.view === 'case') {
      $$('.nav-item').find((button) => button.dataset.view === 'cases')?.classList.add('active');
      return;
    }
    if (state.view === 'entries') {
      if (state.deleted) {
        const target = $$('.nav-item').find((button) => button.dataset.deleted === '1');
        target?.classList.add('active');
        return;
      }
      if (state.category) return;
      const status = state.status || '';
      const target = $$('.nav-item').find(
        (button) =>
          button.dataset.view === 'entries' &&
          !button.dataset.deleted &&
          (button.dataset.status || '') === status
      );
      target?.classList.add('active');
      return;
    }
    const target = $$('.nav-item').find((button) => button.dataset.view === state.view);
    target?.classList.add('active');
  }

  /* Entries view */

  function entriesQuery() {
    const params = new URLSearchParams();
    params.set('agent_id', KNOWLEDGE_AGENT);
    if (state.q) params.set('q', state.q);
    if (state.category) params.set('category', state.category);
    if (state.status) params.set('status', state.status);
    if (state.deleted) params.set('deleted', '1');
    if (state.date) params.set('date', state.date);
    params.set('sort', state.sort);
    params.set('limit', String(state.limit));
    return params;
  }

  async function loadEntries() {
    state.loading = true;
    state.loadError = null;
    renderEntriesView();
    try {
      const data = await api(`/api/entries?${entriesQuery().toString()}`);
      state.items = data.items || [];
      state.total = data.total || 0;
    } catch (err) {
      state.loadError = err.message || '加载失败';
      if (err.code !== 'AUTH_REQUIRED') notifyError(err);
    } finally {
      state.loading = false;
      renderEntriesView();
    }
  }

  function entriesTitle() {
    if (state.deleted) return '回收站';
    if (state.date) return `${state.date} 的内容`;
    if (state.category) return categoryName(state.category);
    if (!state.status) return '全部内容';
    if (state.status === 'pending,processing') return '待整理';
    return STATUS_LABELS[state.status] || state.status;
  }

  function entriesSubtitle() {
    if (state.loading && !state.items.length) return '正在加载…';
    if (state.deleted) return `共 ${state.total} 条已删除内容，可恢复或彻底忽略。`;
    if (state.date) return `该日期共 ${state.total} 条内容。点击活跃记录中的日期可切换范围。`;
    if (state.category) return `该分类下共 ${state.total} 条内容。`;
    return `共 ${state.total} 条内容。超级复制会自动进入这里。`;
  }

  function renderEntriesView() {
    const content = $('#content');
    if (!content) return;
    clear(content);
    content.append(
      el(
        'div',
        { class: 'page-head' },
        el(
          'div',
          {},
          el('h2', { text: entriesTitle() }),
          el('p', { text: entriesSubtitle() })
        ),
        el(
          'div',
          { class: 'page-actions' },
          state.category
            ? el('button', {
                class: 'btn btn-sm',
                type: 'button',
                text: '清除分类筛选',
                onclick: () => {
                  state.category = '';
                  state.items = [];
                  updateNav();
                  loadEntries();
                }
              })
            : null
        )
      )
    );

    if (state.loading && !state.items.length) {
      const list = el('div', { class: 'entry-list' });
      for (let i = 0; i < 3; i += 1) list.append(el('div', { class: 'skeleton' }));
      content.append(list);
      return;
    }

    if (state.loadError) {
      content.append(
        el(
          'div',
          { class: 'empty' },
          el('h3', { text: '加载失败' }),
          el('p', { text: state.loadError })
        )
      );
      return;
    }

    if (!state.items.length) {
      content.append(emptyEntries());
      return;
    }

    const list = el('div', { class: 'entry-list' });
    for (const entry of state.items) list.append(entryCard(entry));
    content.append(list);

    if (state.items.length < state.total) {
      content.append(
        el('button', {
          class: 'btn load-more',
          type: 'button',
          text: `加载更多（${state.items.length}/${state.total}）`,
          onclick: async () => {
            state.limit += PAGE_SIZE;
            await loadEntries();
          }
        })
      );
    }
  }

  function emptyEntries() {
    if (state.deleted) {
      return el(
        'div',
        { class: 'empty' },
        el('h3', { text: '回收站是空的' }),
        el('p', { text: '删除的条目会先进入这里，不会立刻丢失。' })
      );
    }
    if (state.q) {
      return el(
        'div',
        { class: 'empty' },
        el('h3', { text: '没有匹配的内容' }),
        el('p', { text: '换一个关键词，或清除筛选后再试。' })
      );
    }
    if (state.category || state.status) {
      return el(
        'div',
        { class: 'empty' },
        el('h3', { text: '这里还没有内容' }),
        el('p', { text: '换个分类看看，或在 X 上超级复制一条内容。' })
      );
    }
    return el(
      'div',
      { class: 'empty' },
      el('h3', { text: '知识库还是空的' }),
      el('p', {
        text: '在 X 上使用插件的「超级复制」按钮，内容会自动发送到本地 agent；也可以打开 /capture 粘贴文字、图片和链接。'
      })
    );
  }

  /* Inbox view */

  async function renderInboxView() {
    const content = $('#content');
    if (!content) return;
    clear(content);
    content.append(el('div', { class: 'skeleton', style: 'height:140px' }));
    let data;
    try {
      data = await api('/api/inbox');
    } catch (err) {
      clear(content);
      content.append(
        el(
          'div',
          { class: 'empty' },
          el('h3', { text: '加载失败' }),
          el('p', { text: err.message || '无法读取收件箱' })
        )
      );
      return;
    }
    if (state.view !== 'inbox') return;
    if (data.counts) {
      state.inboxCounts = data.counts;
      updateInboxCount(data.counts.total);
    }
    clear(content);

    const entries = data.entries || [];
    const proposals = data.proposals || [];
    const entriesTotal = Number(data.entriesTotal ?? entries.length);
    const summary = [
      proposals.length ? `${proposals.length} 个提案` : '',
      entriesTotal ? `${entriesTotal} 条待整理内容` : ''
    ].filter(Boolean);

    content.append(
      el(
        'div',
        { class: 'page-head' },
        el(
          'div',
          {},
          el('h2', { text: '收件箱' }),
          el('p', {
            text: summary.length
              ? `待你处理：${summary.join('、')}。`
              : '所有专家的待处理内容和需要你决定的提案都会汇总到这里。'
          })
        )
      )
    );

    if (!entries.length && !proposals.length) {
      content.append(
        el(
          'div',
          { class: 'empty' },
          el('h3', { text: '收件箱是空的' }),
          el('p', { text: '新内容整理完或提案处理完后，这里会自动清空。' })
        )
      );
      return;
    }

    if (proposals.length) {
      content.append(
        el(
          'div',
          { class: 'page-head', style: 'margin-top:8px' },
          el(
            'div',
            {},
            el('h2', { text: '待审批' }),
            el('p', { text: '分类调整、路由确认等需要你决定的操作会先出现在这里。' })
          )
        )
      );
      const list = el('div', { class: 'proposal-list' });
      for (const proposal of proposals) list.append(proposalCard(proposal));
      content.append(list);
    }

    if (entries.length) {
      const byAgent = (data.byAgent || [])
        .map((item) => `${agentName(item.agent_id)} ${item.count} 条`)
        .join(' · ');
      content.append(
        el(
          'div',
          { class: 'page-head', style: 'margin-top:26px' },
          el(
            'div',
            {},
            el('h2', { text: '待整理内容' }),
            el('p', { text: byAgent || '等待各专家处理的内容。' })
          )
        )
      );
      const list = el('div', { class: 'entry-list' });
      for (const item of entries) list.append(entryCard(item, { showAgent: true }));
      content.append(list);
      if (entriesTotal > entries.length) {
        content.append(
          el('p', {
            class: 'muted small',
            text: `只显示最近 ${entries.length} 条，共 ${entriesTotal} 条。`
          })
        );
      }
    }
  }

  /* Assistant view */

  function assistantGreeting() {
    const hour = new Date().getHours();
    if (hour < 6) return '夜深了';
    if (hour < 12) return '早上好';
    if (hour < 18) return '下午好';
    return '晚上好';
  }

  function assistantDateLabel() {
    return new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' });
  }

  function goToGlobalView(view, options = {}) {
    state.view = view;
    state.expert = '';
    state.caseId = '';
    state.knowledgeOpen = Boolean(options.knowledge);
    state.category = '';
    state.status = options.status || '';
    state.deleted = false;
    state.q = '';
    state.date = '';
    updateNav();
    $('#topbar')?.classList.toggle('hidden', view !== 'entries');
    if (view === 'inbox') renderInboxView();
    else if (view === 'cases') renderCasesView();
    else if (view === 'agents') renderAgentsView();
    else if (view === 'activity') renderActivityView();
    else if (view === 'assistant') renderAssistantView();
    else if (view === 'entries') loadEntries();
  }

  function scrollToTarget(selector) {
    const target = document.querySelector(selector);
    if (!target) return false;
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return true;
  }

  function scrollToAssistantSection(selector) {
    if (!scrollToTarget(selector)) goToGlobalView('assistant');
  }

  function assistantSuggestions(data) {
    const counts = data.counts || {};
    const tasks = data.tasks?.day?.counts || {};
    const ideas = data.ideas?.counts || {};
    const items = [];
    if (counts.failed) {
      items.push({ text: `有 ${counts.failed} 条内容处理失败。`, action: '去检查', view: 'entries', status: 'failed', knowledge: true });
    }
    if (counts.pending) {
      items.push({ text: `收件箱有 ${counts.pending} 项待处理。`, action: '去处理', view: 'inbox' });
    }
    if (tasks.overdue) {
      items.push({ text: `有 ${tasks.overdue} 个行动项已逾期。`, action: '查看行动焦点', scroll: '.assistant-tasks' });
    }
    if (counts.casesStale) {
      items.push({ text: `有 ${counts.casesStale} 个案例超过 7 天没有更新。`, action: '去案例', view: 'cases' });
    }
    if (ideas.actionable) {
      items.push({ text: `有 ${ideas.actionable} 个想法可以行动。`, action: '查看想法', scroll: '.assistant-ideas' });
    }
    if (counts.casesEmpty) {
      items.push({ text: `有 ${counts.casesEmpty} 个案例还没有内容。`, action: '去添加', view: 'cases' });
    }
    if (!counts.today) {
      items.push({ text: '今天还没有新增内容，可以记一条。', action: '新增内容', href: '/capture' });
    }
    if (!items.length) {
      items.push({
        text: `今天已新增 ${counts.today || 0} 条内容，近 7 天有 ${counts.runs7d || 0} 次专家运行。`,
        action: '查看活跃记录',
        view: 'activity'
      });
    }
    return items.slice(0, 4);
  }

  async function toggleTaskDone(entryId, index, done, button) {
    if (button) button.disabled = true;
    try {
      const data = await api(`/api/entries/${encodeURIComponent(entryId)}/tasks/${index}/complete`, {
        method: 'POST',
        body: { done }
      });
      return data.entry;
    } catch (err) {
      if (button) button.disabled = false;
      notifyError(err);
      return null;
    }
  }

  async function updateTaskItem(entryId, index, fields, button) {
    if (button) button.disabled = true;
    try {
      const data = await api(`/api/entries/${encodeURIComponent(entryId)}/tasks/${index}/update`, {
        method: 'POST',
        body: fields
      });
      return data.entry;
    } catch (err) {
      if (button) button.disabled = false;
      notifyError(err);
      return null;
    }
  }

  async function setIdeaFollowUpAction(entryId, action, button) {
    if (button) button.disabled = true;
    try {
      const data = await api(`/api/entries/${encodeURIComponent(entryId)}/idea/follow-up`, {
        method: 'POST',
        body: { action }
      });
      return data.entry;
    } catch (err) {
      if (button) button.disabled = false;
      notifyError(err);
      return null;
    }
  }

  async function convertIdeaToTaskAction(entryId, button) {
    if (button) button.disabled = true;
    try {
      const data = await api(`/api/entries/${encodeURIComponent(entryId)}/idea/convert`, {
        method: 'POST',
        body: {}
      });
      return data;
    } catch (err) {
      if (button) button.disabled = false;
      notifyError(err);
      return null;
    }
  }

  function taskBriefSection(tasks) {
    const section = el('section', { class: 'assistant-tasks' });
    const head = el('div', { class: 'assistant-section-head' });
    head.append(el('h3', { text: '行动焦点' }));
    const actions = el('div', { class: 'task-brief-actions' });
    const dayBtn = el('button', { class: 'btn btn-sm btn-primary', type: 'button', text: '今天' });
    const weekBtn = el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: '本周' });
    actions.append(dayBtn, weekBtn);
    head.append(actions);
    section.append(head);

    const body = el('div', { class: 'task-brief-body' });
    const render = (period) => {
      dayBtn.className = period === 'day' ? 'btn btn-sm btn-primary' : 'btn btn-sm btn-ghost';
      weekBtn.className = period === 'week' ? 'btn btn-sm btn-primary' : 'btn btn-sm btn-ghost';
      clear(body);
      const brief = tasks[period];
      body.append(el('p', { class: 'task-brief-summary muted small', text: brief.summary }));
      let shown = 0;
      for (const [key, label] of [
        ['overdue', '已逾期'],
        ['today', '今天'],
        ['upcoming', '未来 7 天'],
        ['unscheduled', '待安排']
      ]) {
        const count = Number(brief.counts?.[key] || 0);
        if (!count) continue;
        shown += count;
        const group = el('div', { class: 'task-brief-group' });
        group.append(
          el(
            'h4',
            {},
            el('span', { text: label }),
            el('span', { class: 'muted small', text: String(count) })
          )
        );
        const list = el('div', { class: 'task-brief-list' });
        for (const item of (brief.groups?.[key] || []).slice(0, 5)) {
          const metas = [TASK_PRIORITY_LABELS[item.priority] || '中优先级'];
          if (item.due) metas.push(item.due);
          if (item.entry_title) metas.push(item.entry_title);
          const row = el('div', { class: 'task-brief-item task-brief-item-row' });
          row.append(
            el(
              'button',
              {
                class: 'task-brief-open',
                type: 'button',
                onclick: () => openEntry(item.entry_id)
              },
              el('span', { class: 'task-brief-title', text: item.title }),
              el('span', { class: 'task-brief-meta muted small', text: metas.join(' · ') })
            )
          );
          const doneBtn = el('button', {
            class: 'task-done-btn',
            type: 'button',
            title: '标记完成',
            'aria-label': `标记完成：${item.title}`,
            text: '完成'
          });
          doneBtn.onclick = async () => {
            const updated = await toggleTaskDone(item.entry_id, item.index, true, doneBtn);
            if (updated) {
              toast('已完成');
              renderAssistantView();
            }
          };
          row.append(doneBtn);
          list.append(row);
        }
        group.append(list);
        if (count > 5) group.append(el('p', { class: 'muted small', text: `还有 ${count - 5} 项` }));
        body.append(group);
      }
      if (!shown) body.append(el('p', { class: 'muted small', text: '没有需要关注的行动项。' }));
    };
    dayBtn.onclick = () => render('day');
    weekBtn.onclick = () => render('week');
    render('day');
    section.append(body);
    return section;
  }

  function ideaFollowUpSection(ideas) {
    const section = el('section', { class: 'assistant-ideas' });
    const head = el('div', { class: 'assistant-section-head' });
    head.append(el('h3', { text: '想法跟进' }));
    head.append(el('span', { class: 'muted small', text: ideas.summary || '' }));
    section.append(head);
    const focus = (ideas.groups || []).filter(
      (group) => ['actionable', 'validating'].includes(group.stage) && group.count
    );
    for (const group of focus) {
      const block = el('div', { class: 'idea-followup-group' });
      block.append(
        el(
          'h4',
          {},
          el('span', { text: group.label }),
          el('span', { class: 'muted small', text: String(group.count) })
        )
      );
      const list = el('div', { class: 'task-brief-list' });
      for (const item of group.items.slice(0, 5)) {
        const meta = item.next_steps?.[0] || item.questions?.[0] || item.summary || '';
        const row = el('div', { class: 'task-brief-item task-brief-item-row' });
        row.append(
          el(
            'button',
            {
              class: 'task-brief-open',
              type: 'button',
              onclick: () => openEntry(item.entry_id)
            },
            el('span', { class: 'task-brief-title', text: item.title }),
            meta ? el('span', { class: 'task-brief-meta muted small', text: meta }) : null
          )
        );
        const snoozeBtn = el('button', {
          class: 'task-done-btn',
          type: 'button',
          title: '暂缓 7 天',
          'aria-label': `暂缓 7 天：${item.title}`,
          text: '暂缓'
        });
        snoozeBtn.onclick = async () => {
          const updated = await setIdeaFollowUpAction(item.entry_id, 'snooze', snoozeBtn);
          if (updated) {
            toast('已暂缓 7 天');
            renderAssistantView();
          }
        };
        if (item.converted_task_id) {
          const linked = el('button', {
            class: 'task-done-btn',
            type: 'button',
            title: '打开已创建的任务条目',
            text: '已转为任务'
          });
          linked.onclick = () => openEntry(item.converted_task_id);
          row.append(linked);
        } else {
          const convertBtn = el('button', {
            class: 'task-done-btn',
            type: 'button',
            title: '转为任务条目',
            'aria-label': `转为任务：${item.title}`,
            text: '转为任务'
          });
          convertBtn.onclick = async () => {
            const data = await convertIdeaToTaskAction(item.entry_id, convertBtn);
            if (data) {
              toast(data.created ? '已创建任务条目，正在整理行动项' : '任务条目已存在');
              renderAssistantView();
            }
          };
          row.append(convertBtn);
        }
        row.append(snoozeBtn);
        list.append(row);
      }
      block.append(list);
      if (group.count > 5) block.append(el('p', { class: 'muted small', text: `还有 ${group.count - 5} 个` }));
      section.append(block);
    }
    const others = (ideas.groups || []).filter(
      (group) => !['actionable', 'validating'].includes(group.stage) && group.count
    );
    if (others.length) {
      section.append(
        el('p', {
          class: 'muted small',
          text: others.map((group) => `${group.label} ${group.count}`).join(' · ')
        })
      );
    }
    const hiddenItems = Array.isArray(ideas.hidden_items) ? ideas.hidden_items : [];
    if (hiddenItems.length) {
      const block = el('div', { class: 'idea-followup-group idea-hidden-group' });
      block.append(
        el(
          'h4',
          {},
          el('span', { text: '已暂缓 / 归档' }),
          el('span', { class: 'muted small', text: String(ideas.counts?.hidden || hiddenItems.length) })
        )
      );
      const list = el('div', { class: 'task-brief-list' });
      for (const item of hiddenItems) {
        const row = el('div', { class: 'task-brief-item task-brief-item-row' });
        const until = item.paused === 'snoozed' && item.snoozed_until
          ? new Date(item.snoozed_until).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
          : '';
        row.append(
          el(
            'button',
            {
              class: 'task-brief-open',
              type: 'button',
              onclick: () => openEntry(item.entry_id)
            },
            el('span', { class: 'task-brief-title', text: item.title }),
            el('span', {
              class: 'task-brief-meta muted small',
              text: item.paused === 'archived' ? '已归档' : `暂缓到 ${until || '稍后'}`
            })
          )
        );
        const restoreBtn = el('button', {
          class: 'task-done-btn',
          type: 'button',
          title: '恢复跟进',
          'aria-label': `恢复跟进：${item.title}`,
          text: '恢复'
        });
        restoreBtn.onclick = async () => {
          const updated = await setIdeaFollowUpAction(item.entry_id, 'restore', restoreBtn);
          if (updated) {
            toast('已恢复跟进');
            renderAssistantView();
          }
        };
        row.append(restoreBtn);
        list.append(row);
      }
      block.append(list);
      if ((ideas.counts?.hidden || 0) > hiddenItems.length) {
        block.append(
          el('p', {
            class: 'muted small',
            text: `还有 ${ideas.counts.hidden - hiddenItems.length} 个未展示`
          })
        );
      }
      section.append(block);
    }
    return section;
  }

  function healthTrendsSection(health) {
    const section = el('section', { class: 'assistant-health' });
    const head = el('div', { class: 'assistant-section-head' });
    head.append(el('h3', { text: '健康趋势' }));
    const actions = el('div', { class: 'task-brief-actions' });
    const weekBtn = el('button', { class: 'btn btn-sm btn-primary', type: 'button', text: '近 7 天' });
    const monthBtn = el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: '近 30 天' });
    actions.append(weekBtn, monthBtn);
    head.append(actions);
    section.append(head);
    const summary = el('p', { class: 'task-brief-summary muted small' });
    const list = el('div', { class: 'health-trend-list' });
    const render = (period) => {
      weekBtn.className = period === 'week' ? 'btn btn-sm btn-primary' : 'btn btn-sm btn-ghost';
      monthBtn.className = period === 'month' ? 'btn btn-sm btn-primary' : 'btn btn-sm btn-ghost';
      const data = health?.[period] || { metrics: [], entries: 0 };
      const metrics = Array.isArray(data.metrics) ? data.metrics : [];
      summary.textContent =
        period === 'week'
          ? health.summary || ''
          : metrics.length
            ? `近 30 天有 ${data.entries} 条健康记录。`
            : '近 30 天还没有可统计的健康记录。';
      clear(list);
      for (const metric of metrics) {
        let value;
        if (metric.type === 'weight') {
          value = `${formatTrendNumber(metric.latest)} ${metric.unit}`;
          if (metric.change) {
            value += ` · 较上次 ${metric.change > 0 ? '+' : ''}${metric.change} ${metric.unit}`;
          }
        } else if (metric.total != null) {
          value = `共 ${formatTrendNumber(metric.total)} ${metric.unit}`;
        } else {
          value = `平均 ${formatTrendNumber(metric.average)} ${metric.unit}`;
        }
        const meta = metric.count > 1 ? `${value} · ${metric.count} 次记录` : value;
        list.append(
          el(
            'button',
            {
              class: 'task-brief-item',
              type: 'button',
              onclick: () => openEntry(metric.latest_entry_id)
            },
            el('span', { class: 'task-brief-title', text: metric.label }),
            el('span', { class: 'task-brief-meta muted small', text: meta })
          )
        );
      }
      if (!metrics.length) {
        list.append(el('p', { class: 'muted small', text: '这段时间还没有健康记录。' }));
      }
    };
    weekBtn.onclick = () => render('week');
    monthBtn.onclick = () => render('month');
    render('week');
    section.append(summary, list);
    section.append(el('p', { class: 'muted small', text: '仅在本机汇总，不构成医疗建议。' }));
    return section;
  }

  function formatTrendNumber(value) {
    return Number(value).toLocaleString('zh-CN');
  }

  async function copyAssistantBrief(button) {
    if (button) button.disabled = true;
    try {
      const data = await api('/api/assistant/brief');
      await writeClipboard(data.markdown);
      toast('助理简报已复制');
    } catch (err) {
      notifyError(err);
    } finally {
      if (button?.isConnected) button.disabled = false;
    }
  }

  function weeklyReviewSection(review) {
    const section = el('section', { class: 'assistant-weekly' });
    const head = el('div', { class: 'assistant-section-head' });
    head.append(el('h3', { text: '本周回顾' }));
    const copyBtn = el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: '复制回顾' });
    copyBtn.onclick = () => copyAssistantReview(copyBtn);
    head.append(el('div', { class: 'task-brief-actions' }, copyBtn));
    section.append(head);

    const tasks = review.tasks || {};
    const ideas = review.ideas || {};
    const cases = review.cases || {};
    const runs = review.runs || {};
    const compare = review.compare || {};
    const compareLabel = (review.days || 7) === 7 ? '较上周' : `较前 ${review.days} 天`;
    const delta = (value) => {
      const change = Number(value);
      if (!Number.isFinite(change) || change === 0) return '';
      return `（${compareLabel} ${change > 0 ? '+' : ''}${change}）`;
    };
    const parts = [
      `完成 ${tasks.completed_count || 0} 个行动项${delta(compare.tasks_completed)}`,
      `新想法 ${ideas.count || 0} 个${delta(compare.ideas)}`,
      `案例更新 ${cases.updated_count || 0} 个${delta(compare.cases_updated)}`
    ];
    if (runs.failed) parts.push(`专家失败 ${runs.failed} 次`);
    section.append(
      el('p', { class: 'task-brief-summary muted small', text: `近 ${review.days || 7} 天：${parts.join(' · ')}` })
    );

    const group = (label, items, renderItem, emptyText) => {
      const box = el('div', { class: 'task-brief-group' });
      box.append(el('h4', { text: label }));
      const list = el('div', { class: 'task-brief-list' });
      if (items.length) {
        for (const item of items) list.append(renderItem(item));
      } else {
        list.append(el('p', { class: 'muted small', text: emptyText }));
      }
      box.append(list);
      return box;
    };

    section.append(
      group(
        '本周完成',
        (tasks.items || []).slice(0, 5),
        (item) => {
          const row = el('button', { class: 'task-brief-item', type: 'button' });
          row.append(
            el('span', { class: 'task-brief-title', text: item.title }),
            el('span', { class: 'task-brief-meta muted small', text: item.entry_title || '' })
          );
          row.onclick = () => openEntry(item.entry_id);
          return row;
        },
        '本周还没有勾选完成的行动项。'
      )
    );

    if ((ideas.items || []).length) {
      section.append(
        group(
          '新想法',
          ideas.items.slice(0, 3),
          (item) => {
            const row = el('button', { class: 'task-brief-item', type: 'button' });
            row.append(
              el('span', { class: 'task-brief-title', text: item.title }),
              el('span', { class: 'task-brief-meta muted small', text: item.stage_label || '待整理' })
            );
            row.onclick = () => openEntry(item.entry_id);
            return row;
          },
          ''
        )
      );
    }

    if ((cases.items || []).length) {
      section.append(
        group(
          '案例变化',
          cases.items.slice(0, 3),
          (item) => {
            const row = el('button', { class: 'task-brief-item', type: 'button' });
            row.append(
              el('span', { class: 'task-brief-title', text: item.title }),
              el('span', {
                class: 'task-brief-meta muted small',
                text: [item.is_new ? '本周新建' : '本周有更新', `${item.entry_count} 条记录`].join(' · ')
              })
            );
            row.onclick = () => openCase(item.id);
            return row;
          },
          ''
        )
      );
    }

    const nextSteps = Array.isArray(review.next_steps) ? review.next_steps : [];
    if (nextSteps.length) {
      const nextGroup = el('div', { class: 'task-brief-group' });
      nextGroup.append(el('h4', { text: '下周建议' }));
      const nextList = el('div', { class: 'task-brief-list' });
      for (const step of nextSteps) {
        nextList.append(el('p', { class: 'weekly-review-step', text: step }));
      }
      nextGroup.append(nextList);
      section.append(nextGroup);
    }

    section.append(
      el('p', { class: 'muted small', text: '只在本机汇总，不调用模型；案例笔记原文不会进入回顾。' })
    );
    return section;
  }

  async function copyAssistantReview(button) {
    if (button) button.disabled = true;
    try {
      const data = await api('/api/assistant/review');
      await writeClipboard(data.markdown);
      toast('每周回顾已复制');
    } catch (err) {
      notifyError(err);
    } finally {
      if (button?.isConnected) button.disabled = false;
    }
  }

  function quickCaptureSection() {
    const section = el('section', { class: 'assistant-quick' });
    const head = el('div', { class: 'assistant-section-head' });
    head.append(
      el('h3', { text: '快速记录' }),
      el('span', { class: 'muted small', text: '先写下来，稍后由专家整理。' })
    );
    section.append(head);
    const form = el('form', { class: 'assistant-quick-form' });
    const input = el('textarea', {
      class: 'assistant-quick-input',
      rows: '2',
      placeholder: '记一条想法、任务或健康记录…',
      'aria-label': '快速记录内容'
    });
    const expert = el('select', { class: 'assistant-quick-agent', 'aria-label': '选择负责专家' });
    for (const [value, label] of [
      ['auto', '助理推荐'],
      ['knowledge', '知识管家'],
      ['idea', '想法教练'],
      ['task', '任务回顾管家'],
      ['health', '健康助手']
    ]) {
      expert.append(el('option', { value, text: label }));
    }
    const submit = el('button', { class: 'btn btn-primary btn-sm', type: 'submit', text: '记录' });
    form.append(input, el('div', { class: 'assistant-quick-actions' }, expert, submit));
    form.onsubmit = async (event) => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text) {
        toast('先写点什么');
        input.focus();
        return;
      }
      submit.disabled = true;
      try {
        await api('/ingest', {
          method: 'POST',
          body: {
            schema: 'xtr.capture/1',
            id: crypto.randomUUID(),
            capturedAt: new Date().toISOString(),
            processingMode: 'full',
            agentId: expert.value,
            source: { platform: 'manual', type: 'note', url: '' },
            content: { title: '', text, format: 'plain' },
            links: [],
            media: []
          }
        });
        toast('已记录，正在整理');
        renderAssistantView();
      } catch (err) {
        submit.disabled = false;
        notifyError(err);
      }
    };
    section.append(form);
    return section;
  }

  function globalSearchSection(initial = '') {
    const section = el('section', { class: 'home-search-section' });
    const form = el('form', { class: 'home-search-form' });
    const input = el('input', {
      type: 'search',
      name: 'q',
      maxlength: '200',
      placeholder: '搜索全部条目、案例和案例笔记…',
      'aria-label': '搜索全部内容'
    });
    input.value = initial;
    form.append(input, el('button', { class: 'btn btn-sm', type: 'submit', text: '搜索' }));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const q = input.value.trim();
      if (q) renderSearchView(q);
    });
    section.append(form);
    return section;
  }

  async function renderSearchView(query) {
    const q = String(query || '').trim();
    if (!q) {
      renderAssistantView();
      return;
    }
    state.view = 'search';
    state.searchQuery = q;
    state.caseId = '';
    state.expert = '';
    updateNav();
    $('#topbar')?.classList.add('hidden');
    const content = $('#content');
    if (!content) return;
    clear(content);
    content.append(
      el(
        'div',
        { class: 'page-head' },
        el(
          'div',
          {},
          el('h2', { text: '搜索' }),
          el('p', { text: `关键词：${q} · 只在本机查找，不调用模型` })
        ),
        el(
          'div',
          { class: 'page-actions' },
          el('button', {
            class: 'btn btn-sm',
            type: 'button',
            text: '返回助理',
            onclick: () => {
              state.view = 'assistant';
              updateNav();
              renderAssistantView();
            }
          })
        )
      )
    );
    content.append(globalSearchSection(q));
    const loading = el('div', { class: 'skeleton', style: 'height:120px' });
    content.append(loading);

    let data;
    try {
      data = await api(`/api/search?q=${encodeURIComponent(q)}`);
    } catch (err) {
      loading.remove();
      content.append(
        el(
          'div',
          { class: 'empty' },
          el('h3', { text: '搜索失败' }),
          el('p', { text: err.message || '无法读取搜索结果' })
        )
      );
      return;
    }
    if (state.view !== 'search' || state.searchQuery !== q) return;
    loading.remove();

    const results = el('div', { class: 'search-results' });
    const addGroup = (title, nodes) => {
      if (!nodes.length) return;
      const section = el('section', { class: 'search-group' });
      section.append(el('h3', { text: title }));
      for (const node of nodes) section.append(node);
      results.append(section);
    };
    addGroup(
      `条目（${data.entries_total || 0}）`,
      (data.entries || []).map((entry) => entryCard(entry, { showAgent: true }))
    );
    addGroup('案例（匹配）', (data.cases || []).map((item) => caseCard(item)));
    addGroup('案例笔记（匹配）', (data.case_notes || []).map((note) => searchNoteCard(note)));
    if (!results.childElementCount) {
      results.append(
        el(
          'div',
          { class: 'empty' },
          el('h3', { text: '没有找到匹配内容' }),
          el('p', { text: '换个关键词试试。会匹配条目标题、摘要、原文、案例标题/问题和案例笔记。' })
        )
      );
    }
    content.append(results);
  }

  function searchNoteCard(note) {
    const card = el('article', {
      class: 'case-card search-note-card',
      tabindex: '0',
      role: 'button',
      'aria-label': `案例笔记：${note.case_title}`
    });
    card.addEventListener('click', () => openCase(note.case_id));
    card.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openCase(note.case_id);
      }
    });
    const head = el('div', { class: 'case-card-head' });
    head.append(el('h3', { text: note.case_title }));
    if (note.case_status === 'archived') head.append(badge('已归档', 'cat'));
    head.append(badge('案例笔记', 'cat'));
    card.append(head);
    card.append(el('p', { class: 'case-note-body search-note-body', text: note.body }));
    card.append(el('p', { class: 'muted small', text: `更新于 ${fmtDate(note.created_at)}` }));
    return card;
  }

  async function renderAssistantView() {
    const content = $('#content');
    if (!content) return;
    clear(content);
    content.append(el('div', { class: 'skeleton', style: 'height:140px' }));
    let data;
    try {
      data = await api('/api/assistant');
    } catch (err) {
      clear(content);
      content.append(
        el(
          'div',
          { class: 'empty' },
          el('h3', { text: '加载失败' }),
          el('p', { text: err.message || '无法读取助理首页' })
        )
      );
      return;
    }
    if (state.view !== 'assistant') return;
    clear(content);
    const counts = data.counts || {};
    const briefBtn = el('button', { class: 'btn btn-sm', type: 'button', text: '复制简报' });
    briefBtn.onclick = () => copyAssistantBrief(briefBtn);
    content.append(
      el(
        'div',
        { class: 'page-head' },
        el(
          'div',
          {},
          el('h2', { text: `${assistantGreeting()}，这是你的助理首页` }),
          el('p', {
            text: `${assistantDateLabel()} · 今日新增 ${counts.today || 0} 条 · 近 7 天 ${counts.runs7d || 0} 次专家运行`
          })
        ),
        el(
          'div',
          { class: 'page-actions' },
          el('a', { class: 'btn btn-primary btn-sm', href: '/capture', text: '新增内容' }),
          briefBtn,
          el('button', {
            class: 'btn btn-sm',
            type: 'button',
            text: '收件箱',
            onclick: () => goToGlobalView('inbox')
          })
        )
      )
    );

    content.append(globalSearchSection());

    content.append(quickCaptureSection());

    const focus = el('section', { class: 'assistant-focus' });
    focus.append(el('h3', { text: '今日焦点' }));
    const focusList = el('div', { class: 'assistant-focus-list' });
    for (const item of assistantSuggestions(data)) {
      const row = el('div', { class: 'assistant-focus-row' });
      row.append(el('span', { text: item.text }));
      if (item.href) {
        row.append(el('a', { class: 'btn btn-sm btn-ghost', href: item.href, text: item.action }));
      } else if (item.scroll) {
        row.append(
          el('button', {
            class: 'btn btn-sm btn-ghost',
            type: 'button',
            text: item.action,
            onclick: () => scrollToAssistantSection(item.scroll)
          })
        );
      } else {
        row.append(
          el('button', {
            class: 'btn btn-sm btn-ghost',
            type: 'button',
            text: item.action,
            onclick: () => goToGlobalView(item.view, { status: item.status, knowledge: item.knowledge })
          })
        );
      }
      focusList.append(row);
    }
    focus.append(focusList);
    content.append(focus);

    const tileRow = el('div', { class: 'stat-row' });
    for (const [label, value] of [
      ['待处理', counts.pending || 0],
      ['今日新增', counts.today || 0],
      ['案例', counts.cases || 0],
      ['近 7 天运行', counts.runs7d || 0]
    ]) {
      tileRow.append(
        el('div', { class: 'stat-tile' }, el('strong', { text: String(value) }), el('span', { text: label }))
      );
    }
    content.append(tileRow);

    if (data.review) content.append(weeklyReviewSection(data.review));

    const taskBrief = data.tasks;
    if (taskBrief?.day?.counts?.total) content.append(taskBriefSection(taskBrief));

    const ideas = data.ideas;
    if (ideas?.counts?.actionable || ideas?.counts?.validating || ideas?.counts?.hidden) {
      content.append(ideaFollowUpSection(ideas));
    }

    const health = data.health;
    if (health?.week?.metrics?.length || health?.month?.metrics?.length) {
      content.append(healthTrendsSection(health));
    }

    const inbox = data.inbox || [];
    if (inbox.length) {
      content.append(
        el(
          'div',
          { class: 'assistant-section-head' },
          el('h3', { text: '待整理内容' }),
          el('button', {
            class: 'btn btn-sm btn-ghost',
            type: 'button',
            text: '查看收件箱',
            onclick: () => goToGlobalView('inbox')
          })
        )
      );
      const list = el('div', { class: 'entry-list' });
      for (const entry of inbox) list.append(entryCard(entry, { showAgent: true }));
      content.append(list);
    }

    const cases = data.cases || [];
    if (cases.length) {
      content.append(
        el(
          'div',
          { class: 'assistant-section-head' },
          el('h3', { text: '最近案例' }),
          el('button', {
            class: 'btn btn-sm btn-ghost',
            type: 'button',
            text: '查看全部案例',
            onclick: () => goToGlobalView('cases')
          })
        )
      );
      const grid = el('div', { class: 'case-grid' });
      for (const item of cases.slice(0, 3)) grid.append(caseCard(item));
      content.append(grid);
    }

    const runs = data.runs || [];
    if (runs.length) {
      content.append(el('div', { class: 'assistant-section-head' }, el('h3', { text: '最近运行' })));
      const section = el('section', { class: 'detail-section agent-runs' });
      const list = el('div', { class: 'run-trace-list' });
      for (const run of runs) {
        list.append(runTraceRow(run, { showEntry: true, onclick: () => openEntry(run.entry_id) }));
      }
      section.append(list);
      content.append(section);
    }

    if (!inbox.length && !cases.length && !runs.length) {
      content.append(
        el(
          'div',
          { class: 'empty' },
          el('h3', { text: '助理还没有内容可以汇总' }),
          el('p', { text: '打开 /capture 记下第一条内容，或使用浏览器扩展的「超级复制」。' })
        )
      );
    }
  }

  /* Cases view */

  function caseAgentChips(agentIds) {
    const row = el('div', { class: 'tag-row' });
    for (const agentId of agentIds || []) row.append(badge(agentName(agentId), 'agent'));
    return row;
  }

  function caseCard(item) {
    const card = el('article', {
      class: 'case-card',
      tabindex: '0',
      role: 'button',
      'aria-label': item.title
    });
    card.addEventListener('click', () => openCase(item.id));
    card.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openCase(item.id);
      }
    });
    const head = el('div', { class: 'case-card-head' });
    head.append(el('h3', { text: item.title }));
    if (item.status === 'archived') head.append(badge('已归档', 'cat'));
    head.append(badge(`${item.entry_count} 条`, 'cat'));
    card.append(head);
    if (item.question) card.append(el('p', { class: 'muted small', text: item.question }));
    if (item.agent_ids?.length) card.append(caseAgentChips(item.agent_ids));
    card.append(el('p', { class: 'muted small', text: `更新于 ${fmtDate(item.updated_at)}` }));
    return card;
  }

  function caseProgressSection(item) {
    const progress = item.progress;
    if (!progress) return null;
    const section = el('section', { class: 'case-progress' });
    section.append(
      el(
        'div',
        { class: 'assistant-section-head' },
        el('h3', { text: '推进建议' }),
        el('span', { class: 'muted small', text: '只在本机汇总' })
      )
    );
    const age =
      progress.age_days === 0
        ? '今天更新'
        : progress.age_days === 1
          ? '昨天更新'
          : `${progress.age_days} 天前更新`;
    const counts = progress.counts || {};
    const parts = [
      item.status === 'archived' ? '已归档' : '进行中',
      age,
      `${counts.entries || 0} 条内容`,
      `${counts.notes || 0} 条笔记`
    ];
    if (counts.has_artifact) parts.push('有专家纪要');
    section.append(
      el('p', { class: 'task-brief-summary muted small', text: parts.join(' · ') })
    );

    const actions = {
      add_entries: { label: '添加内容', run: () => openCasePicker(item) },
      add_conclusion: { label: '去写结论', run: () => scrollToTarget('.case-conclusion') },
      generate_artifact: { label: '去生成纪要', run: () => scrollToTarget('.case-artifact') },
      convert_artifact: { label: '查看纪要', run: () => scrollToTarget('.case-artifact') }
    };
    const list = el('div', { class: 'case-progress-list' });
    for (const suggestion of progress.suggestions || []) {
      const row = el('div', { class: 'case-progress-row' });
      row.append(el('span', { text: suggestion.text }));
      const action = actions[suggestion.key];
      if (action) {
        row.append(
          el('button', {
            class: 'btn btn-sm btn-ghost',
            type: 'button',
            text: action.label,
            onclick: action.run
          })
        );
      }
      list.append(row);
    }
    section.append(list);

    const recent = Array.isArray(progress.recent) ? progress.recent : [];
    if (recent.length) {
      const block = el('div', { class: 'case-progress-recent' });
      block.append(el('h4', { text: '最近变化' }));
      const rows = el('div', { class: 'task-brief-list' });
      const labels = { note: '笔记', artifact: '专家纪要', entry: '加入内容' };
      for (const change of recent) {
        const row = el('button', { class: 'task-brief-item', type: 'button' });
        row.append(
          el('span', { class: 'task-brief-title', text: change.title }),
          el('span', {
            class: 'task-brief-meta muted small',
            text: [labels[change.kind] || '变化', fmtDate(change.at)].filter(Boolean).join(' · ')
          })
        );
        if (change.kind === 'entry' && change.id) {
          row.onclick = () => openEntry(change.id);
        } else if (change.kind === 'note') {
          row.onclick = () => scrollToTarget('.case-notes');
        } else if (change.kind === 'artifact') {
          row.onclick = () => scrollToTarget('.case-artifact');
        }
        rows.append(row);
      }
      block.append(rows);
      section.append(block);
    }
    return section;
  }

  function caseConclusionSection(item) {
    const section = el('section', { class: 'case-conclusion' });
    section.append(
      el(
        'div',
        { class: 'assistant-section-head' },
        el('h3', { text: '案例结论' }),
        el('span', { class: 'muted small', text: '会一起进入案例简报' })
      )
    );
    const textarea = el('textarea', {
      class: 'case-conclusion-input',
      rows: '4',
      maxlength: '2000',
      placeholder: '这个案例目前得出的结论…'
    });
    textarea.value = item.conclusion || '';
    const save = el('button', { class: 'btn btn-sm', type: 'button', text: '保存结论' });
    save.addEventListener('click', async () => {
      save.disabled = true;
      await run(async () => {
        const data = await api(`/api/cases/${encodeURIComponent(item.id)}`, {
          method: 'PATCH',
          body: { conclusion: textarea.value }
        });
        item.conclusion = data.case.conclusion || '';
        textarea.value = item.conclusion;
        toast('案例结论已保存');
      });
      save.disabled = false;
    });
    section.append(textarea, el('div', { class: 'case-conclusion-actions' }, save));
    return section;
  }

  function caseNotesSection(item) {
    const notes = Array.isArray(item.notes) ? item.notes : [];
    const section = el('section', { class: 'case-notes' });
    section.append(
      el(
        'div',
        { class: 'assistant-section-head' },
        el('h3', { text: '案例笔记' }),
        el('span', { class: 'muted small', text: '只在本机保存，不会发送给模型' })
      )
    );
    const list = el('div', { class: 'notes-list' });
    if (!notes.length) {
      list.append(
        el('p', {
          class: 'muted small',
          text: '还没有案例笔记。记下背景、判断或之后要跟进的事。'
        })
      );
    }
    for (const note of notes) list.append(caseNoteItem(item, note));
    section.append(list);

    const form = el('form', { class: 'note-form' });
    const textarea = el('textarea', {
      rows: '3',
      maxlength: '2000',
      placeholder: '写下这个案例的背景、判断或要跟进的事…'
    });
    const actions = el('div', { class: 'note-form-actions' });
    actions.append(el('button', { class: 'btn btn-primary btn-sm', type: 'submit', text: '添加笔记' }));
    form.append(textarea, actions);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const body = textarea.value.trim();
      if (!body) {
        toast('笔记不能为空', 'error');
        return;
      }
      await run(async () => {
        await api(`/api/cases/${encodeURIComponent(item.id)}/notes`, {
          method: 'POST',
          body: { body }
        });
        toast('案例笔记已添加');
        renderCaseView(item.id);
      });
    });
    section.append(form);
    return section;
  }

  function caseNoteItem(item, note) {
    const wrap = el('div', { class: 'note case-note' });
    const head = el('div', { class: 'note-head' });
    head.append(el('span', { text: fmtDate(note.created_at) }));
    head.append(el('span', { class: 'spacer' }));
    const edit = el('button', { class: 'link-btn', type: 'button', text: '编辑' });
    const remove = el('button', { class: 'link-btn', type: 'button', text: '删除' });
    head.append(edit, remove);
    wrap.append(head);
    wrap.append(el('div', { class: 'note-body case-note-body', text: note.body || '' }));

    edit.addEventListener('click', () => {
      clear(wrap);
      const form = el('form', { class: 'note-form' });
      const textarea = el('textarea', { rows: '3', maxlength: '2000' });
      textarea.value = note.body || '';
      const actions = el('div', { class: 'note-form-actions' });
      const cancel = el('button', { class: 'btn btn-sm', type: 'button', text: '取消' });
      const save = el('button', { class: 'btn btn-primary btn-sm', type: 'submit', text: '保存' });
      cancel.addEventListener('click', () => renderCaseView(item.id));
      actions.append(cancel, save);
      form.append(textarea, actions);
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const value = textarea.value.trim();
        if (!value) {
          toast('笔记不能为空', 'error');
          return;
        }
        await run(async () => {
          await api(
            `/api/cases/${encodeURIComponent(item.id)}/notes/${note.id}`,
            { method: 'PATCH', body: { body: value } }
          );
          toast('案例笔记已更新');
          renderCaseView(item.id);
        });
      });
      wrap.append(form);
      textarea.focus();
    });

    remove.addEventListener('click', async () => {
      if (!window.confirm('删除这条案例笔记？')) return;
      await run(async () => {
        await api(`/api/cases/${encodeURIComponent(item.id)}/notes/${note.id}`, {
          method: 'DELETE'
        });
        toast('案例笔记已删除');
        renderCaseView(item.id);
      });
    });

    return wrap;
  }

  function caseArtifactSection(item) {
    const artifact = item.artifact || null;
    const content = artifact?.content || null;
    const section = el('section', { class: 'case-artifact' });
    section.append(
      el(
        'div',
        { class: 'assistant-section-head' },
        el('h3', { text: '专家纪要' }),
        el('span', { class: 'muted small', text: '模型综合案例条目；健康内容不发送' })
      )
    );
    if (content?.summary) {
      section.append(el('p', { text: content.summary }));
      const groups = [
        ['consensus', '共识'],
        ['differences', '分歧'],
        ['next_steps', '下一步'],
        ['open_questions', '开放问题']
      ];
      const convertByKey = {
        next_steps: { kind: 'next_step', label: '转为任务', done: '已转为任务' },
        open_questions: { kind: 'open_question', label: '转为想法', done: '已转为想法' }
      };
      const entryIds = new Set((item.entries || []).map((entry) => entry.id));
      for (const [key, label] of groups) {
        const values = Array.isArray(content[key]) ? content[key] : [];
        if (!values.length) continue;
        const block = el('div', { class: 'case-artifact-list' });
        block.append(el('h4', { text: label }));
        const list = el('ul', {});
        for (let index = 0; index < values.length; index += 1) {
          const value = values[index];
          const convert = convertByKey[key];
          if (!convert) {
            list.append(el('li', { text: value }));
            continue;
          }
          const row = el('li', { class: 'case-artifact-action' });
          row.append(el('span', { text: value }));
          const convertedId = `${item.id}:artifact:${artifact.id}:${convert.kind}:${index}`;
          const converted = entryIds.has(convertedId);
          const convertBtn = el('button', {
            class: 'btn btn-sm btn-ghost case-artifact-convert',
            type: 'button',
            text: converted ? convert.done : convert.label,
            'aria-label': `${converted ? convert.done : convert.label}：${value}`
          });
          if (converted) {
            convertBtn.onclick = () => openEntry(convertedId);
          } else {
            convertBtn.onclick = async () => {
              const data = await convertArtifactItem(item.id, convert.kind, index, convertBtn);
              if (!data) return;
              convertBtn.textContent = convert.done;
              convertBtn.setAttribute('aria-label', `${convert.done}：${value}`);
              convertBtn.disabled = Boolean(data.created);
              toast(
                data.created
                  ? convert.kind === 'next_step'
                    ? '已创建任务条目，正在整理行动项'
                    : '已创建想法条目，正在梳理'
                  : '条目已存在'
              );
              if (data.entry_id) openEntry(data.entry_id);
            };
          }
          row.append(convertBtn);
          list.append(row);
        }
        block.append(list);
        section.append(block);
      }
      if (artifact.created_at) {
        const at = new Date(artifact.created_at).toLocaleString('zh-CN', {
          month: 'numeric',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit'
        });
        section.append(el('p', { class: 'muted small', text: `生成于 ${at}` }));
      }
    } else {
      section.append(
        el('p', { class: 'muted small', text: '还没有专家纪要。案例里至少需要一条非健康内容。' })
      );
    }
    const button = el('button', {
      class: 'btn btn-sm',
      type: 'button',
      text: content?.summary ? '重新生成' : '生成专家纪要'
    });
    button.addEventListener('click', () => generateCaseArtifact(item.id, button));
    section.append(el('div', { class: 'case-conclusion-actions' }, button));
    return section;
  }

  async function convertArtifactItem(caseId, kind, index, button) {
    if (button) button.disabled = true;
    try {
      return await api(`/api/cases/${encodeURIComponent(caseId)}/artifact/convert`, {
        method: 'POST',
        body: { kind, index }
      });
    } catch (err) {
      if (button) button.disabled = false;
      notifyError(err);
      return null;
    }
  }

  async function generateCaseArtifact(caseId, button) {
    if (button.disabled) return;
    const label = button.textContent;
    button.disabled = true;
    button.textContent = '正在生成…';
    await run(async () => {
      await api(`/api/cases/${encodeURIComponent(caseId)}/artifact`, {
        method: 'POST',
        body: {}
      });
      toast('专家纪要已生成');
      renderCaseView(caseId);
    });
    if (button.isConnected) {
      button.disabled = false;
      button.textContent = label;
    }
  }

  async function writeClipboard(value) {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      const area = document.createElement('textarea');
      area.value = value;
      area.style.position = 'fixed';
      area.style.left = '-9999px';
      document.body.append(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
  }

  async function copyCaseBrief(caseId) {
    await run(async () => {
      const data = await api(`/api/cases/${encodeURIComponent(caseId)}/brief`);
      await writeClipboard(data.markdown);
      toast('案例简报已复制');
    });
  }

  function openCase(id) {
    state.view = 'case';
    state.caseId = id;
    state.expert = '';
    state.knowledgeOpen = false;
    updateNav();
    $('#topbar')?.classList.add('hidden');
    renderCaseView(id);
  }

  async function renderCasesView() {
    const content = $('#content');
    if (!content) return;
    clear(content);
    content.append(el('div', { class: 'skeleton', style: 'height:140px' }));
    let data;
    try {
      data = await api(`/api/cases?status=${encodeURIComponent(state.caseFilter)}`);
    } catch (err) {
      clear(content);
      content.append(
        el(
          'div',
          { class: 'empty' },
          el('h3', { text: '加载失败' }),
          el('p', { text: err.message || '无法读取案例' })
        )
      );
      return;
    }
    if (state.view !== 'cases') return;
    clear(content);
    content.append(
      el(
        'div',
        { class: 'page-head' },
        el(
          'div',
          {},
          el('h2', { text: '案例' }),
          el(
            'p',
            { text: '把不同专家的内容放进同一个工作区，围绕一个问题集中查看。案例由你显式创建，不会自动生成。' }
          )
        )
      )
    );

    const form = el('form', { class: 'case-form' });
    form.append(
      el(
        'label',
        { class: 'field' },
        el('span', { text: '标题' }),
        el('input', {
          id: 'case-title',
          name: 'title',
          type: 'text',
          placeholder: '例如：改善睡眠与工作节奏',
          maxlength: '120',
          required: 'required'
        })
      ),
      el(
        'label',
        { class: 'field' },
        el('span', { text: '想回答的问题（可选）' }),
        el('input', {
          id: 'case-question',
          name: 'question',
          type: 'text',
          placeholder: '例如：睡眠和任务完成率有关系吗？',
          maxlength: '500'
        })
      ),
      el('button', { class: 'btn btn-primary', type: 'submit', text: '创建案例' })
    );
    const [titleField, questionField] = $$('input', form);
    const submit = $('button', form);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const title = titleField.value.trim();
      if (!title) return;
      submit.disabled = true;
      try {
        const created = await api('/api/cases', {
          method: 'POST',
          body: { title, question: questionField.value.trim() }
        });
        openCase(created.case.id);
      } catch (err) {
        notifyError(err);
      } finally {
        submit.disabled = false;
      }
    });
    content.append(form);

    const filterRow = el('div', { class: 'task-brief-actions case-filter' });
    for (const [value, label] of [
      ['open', '进行中'],
      ['archived', '已归档']
    ]) {
      const button = el('button', {
        class: `btn btn-sm ${state.caseFilter === value ? 'btn-primary' : 'btn-ghost'}`,
        type: 'button',
        text: label
      });
      button.addEventListener('click', () => {
        if (state.caseFilter === value) return;
        state.caseFilter = value;
        renderCasesView();
      });
      filterRow.append(button);
    }
    content.append(filterRow);

    const cases = data.cases || [];
    if (!cases.length) {
      content.append(
        el(
          'div',
          { class: 'empty' },
          el('h3', { text: state.caseFilter === 'archived' ? '还没有归档案例' : '没有进行中的案例' }),
          el('p', {
            text:
              state.caseFilter === 'archived'
                ? '在案例页把不再活跃的案例归档，之后可以在这里恢复。'
                : '创建一个案例，然后把知识、想法、任务或健康记录加入进去。'
          })
        )
      );
      return;
    }
    const grid = el('div', { class: 'case-grid' });
    for (const item of cases) grid.append(caseCard(item));
    content.append(grid);
  }

  async function renderCaseView(caseId) {
    const content = $('#content');
    if (!content) return;
    clear(content);
    content.append(el('div', { class: 'skeleton', style: 'height:140px' }));
    let data;
    try {
      data = await api(`/api/cases/${encodeURIComponent(caseId)}`);
    } catch (err) {
      clear(content);
      content.append(
        el(
          'div',
          { class: 'empty' },
          el('h3', { text: '加载失败' }),
          el('p', { text: err.message || '无法读取案例' })
        )
      );
      return;
    }
    if (state.view !== 'case' || state.caseId !== caseId) return;
    clear(content);
    const item = data.case;
    const entries = item.entries || [];
    content.append(
      el(
        'div',
        { class: 'page-head' },
        el(
          'div',
          {},
          el('h2', {}, item.title, item.status === 'archived' ? badge('已归档', 'cat') : null),
          el('p', { text: item.question || '围绕这个案例集中查看各专家的内容。' })
        ),
        el(
          'div',
          { class: 'page-actions' },
          el('button', {
            class: 'btn btn-sm',
            type: 'button',
            text: item.status === 'archived' ? '恢复案例' : '归档案例',
            onclick: async (event) => {
              const button = event.currentTarget;
              button.disabled = true;
              await run(async () => {
                const next = item.status === 'archived' ? 'open' : 'archived';
                await api(`/api/cases/${encodeURIComponent(item.id)}`, {
                  method: 'PATCH',
                  body: { status: next }
                });
                toast(next === 'archived' ? '案例已归档' : '案例已恢复');
                renderCaseView(item.id);
              });
              button.disabled = false;
            }
          }),
          el('button', {
            class: 'btn btn-sm',
            type: 'button',
            text: '复制简报',
            onclick: () => copyCaseBrief(item.id)
          }),
          el('button', {
            class: 'btn btn-sm',
            type: 'button',
            text: '返回案例',
            onclick: () => {
              state.view = 'cases';
              state.caseId = '';
              updateNav();
              renderCasesView();
            }
          }),
          el('a', {
            class: 'btn btn-sm',
            href: `/capture?case=${encodeURIComponent(item.id)}`,
            text: '记录新内容'
          }),
          el('button', {
            class: 'btn btn-sm btn-primary',
            type: 'button',
            text: '添加内容',
            onclick: () => openCasePicker(item)
          })
        )
      )
    );
    content.append(el('p', { class: 'muted small', text: `共 ${entries.length} 条内容。` }));
    const progressSection = caseProgressSection(item);
    if (progressSection) content.append(progressSection);
    content.append(caseConclusionSection(item));
    content.append(caseNotesSection(item));
    content.append(caseArtifactSection(item));

    if (!entries.length) {
      content.append(
        el(
          'div',
          { class: 'empty' },
          el('h3', { text: '案例还是空的' }),
          el('p', { text: '点「添加内容」，从已有内容里选择要放进这个案例的条目。' })
        )
      );
      return;
    }

    const groups = new Map();
    for (const entry of entries) {
      const agentId = entry.agent_id || KNOWLEDGE_AGENT;
      if (!groups.has(agentId)) groups.set(agentId, []);
      groups.get(agentId).push(entry);
    }
    for (const [agentId, groupEntries] of groups) {
      const section = el('section', { class: 'case-group' });
      const head = el('div', { class: 'expert-block-head' });
      head.append(el('h4', { text: agentName(agentId) }));
      head.append(badge(`${groupEntries.length} 条`, 'cat'));
      section.append(head);
      const list = el('div', { class: 'case-entry-list' });
      for (const entry of groupEntries) {
        const row = el('div', { class: 'case-entry-row' });
        row.append(entryCard(entry));
        row.append(
          el('button', {
            class: 'btn btn-sm btn-ghost',
            type: 'button',
            text: '移出',
            onclick: async () => {
              try {
                await api(
                  `/api/cases/${encodeURIComponent(caseId)}/entries/${encodeURIComponent(entry.id)}`,
                  { method: 'DELETE' }
                );
                renderCaseView(caseId);
              } catch (err) {
                notifyError(err);
              }
            }
          })
        );
        list.append(row);
      }
      section.append(list);
      content.append(section);
    }
  }

  async function openCasePicker(item) {
    const dialog = $('#case-picker-dialog');
    const body = $('#case-picker-body');
    if (!dialog || !body) return;
    clear(body);
    body.append(el('div', { class: 'skeleton', style: 'height:120px' }));
    openDialog(dialog);
    let data;
    try {
      data = await api('/api/entries?limit=100&sort=updated');
    } catch (err) {
      clear(body);
      body.append(el('p', { class: 'muted', text: err.message || '无法读取内容' }));
      return;
    }
    if (!dialog.open) return;
    clear(body);
    const attached = new Set((item.entries || []).map((entry) => entry.id));
    const candidates = (data.items || []).filter((entry) => !attached.has(entry.id));
    body.append(
      el('p', {
        class: 'muted small',
        text: candidates.length ? '选择要加入案例的内容，列表按最近更新排序。' : '没有可添加的内容。'
      })
    );
    const filter = el('input', {
      type: 'search',
      class: 'case-picker-filter',
      placeholder: '筛选标题、摘要或专家…',
      'aria-label': '筛选内容'
    });
    filter.disabled = !candidates.length;
    body.append(filter);
    const list = el('div', { class: 'case-picker-list' });
    const empty = el('p', { class: 'muted small hidden', text: '没有匹配的内容。' });
    const renderList = (query) => {
      const q = String(query || '').trim().toLowerCase();
      clear(list);
      const matched = q
        ? candidates.filter((entry) => {
            const haystack = [
              entry.title,
              entry.summary,
              entry.agent_id ? agentName(entry.agent_id) : '',
              entry.category_l1_name,
              entry.category_l2_name,
              ...(entry.tags || [])
            ]
              .filter(Boolean)
              .join(' ')
              .toLowerCase();
            return haystack.includes(q);
          })
        : candidates;
      for (const entry of matched) {
        const row = el('button', { class: 'case-picker-row', type: 'button' });
        row.append(el('span', { class: 'case-picker-title', text: entry.title || '未命名内容' }));
        row.append(statusBadge(entry.status));
        row.append(badge(agentName(entry.agent_id || KNOWLEDGE_AGENT), 'agent'));
        row.addEventListener('click', async () => {
          row.disabled = true;
          try {
            await api(`/api/cases/${encodeURIComponent(item.id)}/entries`, {
              method: 'POST',
              body: { entry_id: entry.id }
            });
            closeDialog(dialog);
            renderCaseView(item.id);
          } catch (err) {
            row.disabled = false;
            notifyError(err);
          }
        });
        list.append(row);
      }
      empty.classList.toggle('hidden', !(q && candidates.length && !matched.length));
    };
    filter.addEventListener('input', () => renderList(filter.value));
    renderList('');
    body.append(list, empty);
  }

  function entryCaseSection(entry) {
    const items = Array.isArray(entry.cases) ? entry.cases : [];
    const section = el('section', { class: 'detail-section entry-cases' });
    const head = el('div', { class: 'expert-block-head' });
    head.append(el('h4', { text: '所属案例' }));
    section.append(head);
    if (items.length) {
      const row = el('div', { class: 'tag-row' });
      for (const item of items) {
        row.append(
          el('button', {
            class: 'tag case-chip',
            type: 'button',
            text: item.title,
            onclick: () => {
              closeDialog($('#entry-dialog'));
              openCase(item.id);
            }
          })
        );
      }
      section.append(row);
    } else {
      section.append(el('p', { class: 'muted small', text: '还没有加入任何案例。' }));
    }
    if (!entry.deleted_at) {
      const form = el('form', { class: 'entry-case-add' });
      const select = el('select', { 'aria-label': '选择要加入的案例' });
      select.append(new Option('加载案例中…', ''));
      select.disabled = true;
      const addBtn = el('button', { class: 'btn btn-sm', type: 'submit', text: '加入案例' });
      addBtn.disabled = true;
      form.append(select, addBtn);
      section.append(form);
      api('/api/cases?status=open')
        .then((data) => {
          if (!select.isConnected) return;
          const attached = new Set(items.map((item) => item.id));
          const available = (data.cases || []).filter((item) => !attached.has(item.id));
          while (select.options.length) select.remove(0);
          if (!available.length) {
            select.append(new Option('没有可加入的案例', ''));
            return;
          }
          select.append(new Option('选择案例…', ''));
          for (const item of available) select.append(new Option(item.title, item.id));
          select.disabled = false;
          addBtn.disabled = false;
        })
        .catch(() => {
          if (!select.isConnected) return;
          while (select.options.length) select.remove(0);
          select.append(new Option('案例加载失败', ''));
        });
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const caseId = select.value;
        if (!caseId) {
          toast('先选择一个案例', 'error');
          return;
        }
        addBtn.disabled = true;
        await run(async () => {
          await api(`/api/cases/${encodeURIComponent(caseId)}/entries`, {
            method: 'POST',
            body: { entry_id: entry.id }
          });
          toast('已加入案例');
          const data = await api(`/api/entries/${encodeURIComponent(entry.id)}`);
          state.entry = data.entry;
          renderEntryDetail();
        });
        addBtn.disabled = false;
      });
    }
    return section;
  }

  function entryCard(entry, options = {}) {
    const card = el('article', {
      class: 'entry-card',
      tabindex: '0',
      role: 'button',
      'aria-label': entry.title || '查看内容'
    });
    card.addEventListener('click', () => openEntry(entry.id));
    card.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openEntry(entry.id);
      }
    });

    const top = el('div', { class: 'entry-card-top' });
    top.append(statusBadge(entry.status));
    if (options.showAgent) {
      top.append(badge(agentName(entry.agent_id || KNOWLEDGE_AGENT), 'agent'));
    }
    if (entry.category_l1_name && entry.category_l1 !== 'inbox') {
      top.append(
        badge(
          entry.category_l2_name
            ? `${entry.category_l1_name} · ${entry.category_l2_name}`
            : entry.category_l1_name,
          'cat'
        )
      );
    }
    if (entry.category_source === 'manual') top.append(badge('手动分类', 'manual'));
    if (entry.source?.type === 'note') top.append(badge('手动笔记', 'mode'));
    top.append(badge(modeLabel(entry), 'mode'));
    card.append(top);

    card.append(el('h3', { text: entry.title || '未命名内容' }));
    card.append(
      el('p', {
        class: 'entry-summary',
        text:
          entry.summary ||
          (entry.status === 'saved'
            ? '只保存了原文，还没有整理分类。'
            : entry.status === 'classified'
              ? '已整理标题、分类和标签，还没有生成摘要。'
              : '点击查看原文。')
      })
    );

    if (entry.tags?.length) {
      const tags = el('div', { class: 'tag-row' });
      for (const tag of entry.tags.slice(0, 6)) tags.append(el('span', { class: 'tag', text: tag }));
      card.append(tags);
    }

    const foot = el('div', { class: 'entry-card-foot' });
    const author = entry.source?.author_handle
      ? `@${entry.source.author_handle}`
      : entry.source?.author_name || '';
    if (author) foot.append(el('span', { text: author }));
    const date = fmtDate(entry.source?.published_at || entry.source?.captured_at, false);
    if (date) foot.append(el('span', { text: date }));
    if (entry.note_count) foot.append(el('span', { text: `${entry.note_count} 条想法` }));
    card.append(foot);
    return card;
  }

  /* Entry detail */

  async function openEntry(id) {
    closeAllDialogs($('#entry-dialog'));
    state.entry = null;
    const dialog = $('#entry-dialog');
    const body = $('#entry-body');
    clear(body);
    body.append(el('div', { class: 'skeleton', style: 'height:160px' }));
    openDialog(dialog);
    try {
      const data = await api(`/api/entries/${encodeURIComponent(id)}`);
      state.entry = data.entry;
      renderEntryDetail();
    } catch (err) {
      if (err.code !== 'AUTH_REQUIRED') {
        closeDialog(dialog);
        notifyError(err);
      }
    }
  }

  function runTraceRow(run, options = {}) {
    const row = el(options.onclick ? 'button' : 'div', {
      class: `run-trace-row ${options.onclick ? 'run-trace-button' : ''}`.trim(),
      type: options.onclick ? 'button' : undefined,
      onclick: options.onclick
    });
    const line = el('div', { class: 'run-trace-line' });
    line.append(statusBadge(run.status));
    line.append(el('span', { class: 'run-trace-agent', text: agentName(run.agent_id) }));
    line.append(el('span', { class: 'run-trace-task', text: TASK_LABELS[run.task] || run.task }));
    if (options.showEntry) {
      line.append(
        el('span', {
          class: 'run-trace-entry',
          text: run.entry_title || run.entry_id
        })
      );
    }
    const duration = formatDuration(run.duration_ms);
    if (duration) line.append(el('span', { class: 'run-trace-duration', text: duration }));
    if (!options.showEntry) line.append(el('span', { class: 'spacer' }));
    line.append(el('span', { class: 'muted small', text: fmtDate(run.started_at) }));
    row.append(line);
    if (run.error) row.append(el('div', { class: 'run-trace-error', text: run.error }));
    return row;
  }

  function mediaGallery(media) {
    const gallery = el('div', { class: 'media-grid' });
    for (const item of media || []) {
      const poster = item.posterUrl || item.previewUrl;
      const direct = item.url && item.url !== poster ? item.url : '';
      const fallback = direct || poster;
      if (!isMediaUrl(fallback)) continue;
      const figure = el('figure');
      if (item.type === 'video' && direct) {
        const video = el('video', { controls: true, preload: 'metadata', src: direct });
        if (isMediaUrl(poster)) video.setAttribute('poster', poster);
        figure.append(video);
      } else {
        figure.append(
          el('img', {
            src: fallback,
            alt: item.alt || item.caption || (item.type === 'video' ? '视频封面' : '媒体'),
            loading: 'lazy',
            referrerpolicy: 'no-referrer'
          })
        );
      }
      const caption = el('figcaption');
      caption.append(
        el('a', {
          href: fallback,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: item.alt || item.caption || (item.type === 'video' ? '视频' : '图片')
        })
      );
      if (item.durationMs) {
        caption.append(el('span', { class: 'muted small', text: ` · ${Math.round(item.durationMs / 1000)} 秒` }));
      }
      figure.append(caption);
      gallery.append(figure);
    }
    return gallery;
  }

  function ideaSection(entry) {
    const analysis = entry.analysis || {};
    const section = el('section', { class: 'detail-section idea-detail' });
    const head = el('div', { class: 'expert-block-head' });
    head.append(el('h4', { text: '想法教练' }));
    if (analysis.stage) head.append(badge(IDEA_STAGE_LABELS[analysis.stage] || analysis.stage, 'cat'));
    section.append(head);
    if (analysis.refined_statement) {
      section.append(el('p', { class: 'summary-text', text: analysis.refined_statement }));
    }
    const blocks = [
      ['关键假设', analysis.assumptions],
      ['值得追问', analysis.questions],
      ['下一步', analysis.next_steps]
    ];
    for (const [label, items] of blocks) {
      if (!Array.isArray(items) || !items.length) continue;
      const block = el('div', { class: 'idea-block' });
      block.append(el('h5', { text: label }));
      const list = el('ul', { class: 'point-list' });
      for (const item of items) list.append(el('li', { text: item }));
      block.append(list);
      section.append(block);
    }
    const followUp = analysis.follow_up && typeof analysis.follow_up === 'object' ? analysis.follow_up : {};
    const snoozed =
      followUp.snoozed_until && followUp.snoozed_until > new Date().toISOString()
        ? followUp.snoozed_until
        : null;
    const apply = async (action, button) => {
      const updated = await setIdeaFollowUpAction(entry.id, action, button);
      if (updated) {
        state.entry = updated;
        renderEntryDetail();
        if (state.view === 'assistant') renderAssistantView();
      }
    };
    const actions = el('div', { class: 'idea-followup-actions' });
    if (followUp.converted_task_id) {
      const linked = el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: '已转为任务' });
      linked.onclick = () => openEntry(followUp.converted_task_id);
      actions.append(linked);
    } else {
      const convert = el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: '转为任务' });
      convert.onclick = async () => {
        const data = await convertIdeaToTaskAction(entry.id, convert);
        if (data) {
          toast(data.created ? '已创建任务条目，正在整理行动项' : '任务条目已存在');
          state.entry = data.entry;
          renderEntryDetail();
          if (state.view === 'assistant') renderAssistantView();
        }
      };
      actions.append(convert);
    }
    if (followUp.archived || snoozed) {
      const until = snoozed
        ? new Date(snoozed).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
        : '';
      actions.append(
        el('span', {
          class: 'muted small',
          text: followUp.archived
            ? '已归档，不再出现在想法跟进。'
            : `已暂缓到 ${until}，期间不出现在想法跟进。`
        })
      );
      const restore = el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: '恢复跟进' });
      restore.onclick = () => apply('restore', restore);
      actions.append(restore);
    } else {
      const snooze = el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: '暂缓 7 天' });
      snooze.onclick = () => apply('snooze', snooze);
      const archive = el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: '不再跟进' });
      archive.onclick = () => apply('archive', archive);
      actions.append(snooze, archive);
    }
    section.append(actions);
    return section;
  }

  function taskSection(entry) {
    const analysis = entry.analysis || {};
    const tasks = Array.isArray(analysis.tasks) ? analysis.tasks : [];
    const section = el('section', { class: 'detail-section task-detail' });
    const head = el('div', { class: 'expert-block-head' });
    head.append(el('h4', { text: '任务回顾' }));
    if (tasks.length) head.append(badge(`${tasks.length} 个行动项`, 'cat'));
    section.append(head);
    if (analysis.review_summary) {
      section.append(el('p', { class: 'summary-text', text: analysis.review_summary }));
    }
    if (tasks.length) {
      const list = el('div', { class: 'task-list' });
      tasks.forEach((task, index) => {
        const row = el('div', { class: `task-row ${task.done ? 'task-done' : ''}`.trim() });
        const check = el('button', {
          class: `task-check ${task.done ? 'done' : ''}`.trim(),
          type: 'button',
          title: task.done ? '恢复为未完成' : '标记完成',
          'aria-label': task.done ? `恢复为未完成：${task.title}` : `标记完成：${task.title}`,
          text: task.done ? '✓' : ''
        });
        check.onclick = async () => {
          const updated = await toggleTaskDone(entry.id, index, !task.done, check);
          if (updated) {
            state.entry = updated;
            renderEntryDetail();
            if (state.view === 'assistant') renderAssistantView();
          }
        };
        row.append(check);
        const main = el('div', { class: 'task-main' });
        main.append(el('strong', { text: task.title }));
        if (task.next_action) {
          main.append(el('div', { class: 'muted small', text: `下一步：${task.next_action}` }));
        }
        row.append(main);
        const meta = el('div', { class: 'task-meta' });
        if (task.due) meta.append(badge(`截止 ${task.due}`, 'mode'));
        if (task.priority) {
          meta.append(
            badge(TASK_PRIORITY_LABELS[task.priority] || task.priority, task.priority === 'high' ? 'manual' : 'mode')
          );
        }
        const editBtn = el('button', {
          class: 'btn btn-sm btn-ghost task-edit-btn',
          type: 'button',
          text: '编辑'
        });
        meta.append(editBtn);
        row.append(meta);

        const editor = el('div', { class: 'task-editor hidden' });
        const dueInput = el('input', {
          type: 'date',
          class: 'task-editor-due',
          value: task.due || '',
          'aria-label': '截止日期'
        });
        const prioritySelect = el('select', {
          class: 'select task-editor-priority',
          'aria-label': '优先级'
        });
        for (const [value, label] of [
          ['high', '高优先级'],
          ['medium', '中优先级'],
          ['low', '低优先级']
        ]) {
          const option = el('option', { value, text: label });
          if ((task.priority || 'medium') === value) option.selected = true;
          prioritySelect.append(option);
        }
        const save = el('button', { class: 'btn btn-sm btn-primary', type: 'button', text: '保存' });
        const cancel = el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: '取消' });
        editor.append(
          el('label', { class: 'task-editor-field' }, el('span', { text: '截止日期' }), dueInput),
          el('label', { class: 'task-editor-field' }, el('span', { text: '优先级' }), prioritySelect),
          save,
          cancel
        );
        editBtn.onclick = () => {
          editor.classList.toggle('hidden');
          if (!editor.classList.contains('hidden')) dueInput.focus();
        };
        cancel.onclick = () => editor.classList.add('hidden');
        save.onclick = async () => {
          const updated = await updateTaskItem(
            entry.id,
            index,
            { due: dueInput.value, priority: prioritySelect.value },
            save
          );
          if (updated) {
            toast('已保存');
            state.entry = updated;
            renderEntryDetail();
            if (state.view === 'assistant') renderAssistantView();
          }
        };
        list.append(row, editor);
      });
      section.append(list);
    }
    return section;
  }

  function healthSection(analysis) {
    const metrics = Array.isArray(analysis.metrics) ? analysis.metrics : [];
    const section = el('section', { class: 'detail-section health-detail' });
    const head = el('div', { class: 'expert-block-head' });
    head.append(el('h4', { text: '健康指标' }));
    if (metrics.length) head.append(badge(`${metrics.length} 项`, 'cat'));
    section.append(head);
    if (metrics.length) {
      const list = el('div', { class: 'metric-list' });
      for (const metric of metrics) {
        const row = el('div', { class: 'metric-row' });
        row.append(el('span', { class: 'metric-label', text: metric.label }));
        row.append(el('strong', { class: 'metric-value', text: `${metric.value} ${metric.unit}`.trim() }));
        list.append(row);
      }
      section.append(list);
    }
    section.append(
      el('p', {
        class: 'muted small',
        text: '健康数据只保存在本机；v0 只识别指标，不做云端分析或医疗建议。'
      })
    );
    return section;
  }

  function renderEntryDetail() {
    const entry = state.entry;
    if (!entry) return;
    const badges = $('#entry-badges');
    const title = $('#entry-title');
    const meta = $('#entry-meta');
    const body = $('#entry-body');
    clear(badges);
    clear(meta);
    clear(body);

    if (title) title.textContent = entry.title || '未命名内容';
    badges.append(statusBadge(entry.status));
    if (entry.category_l1_name && entry.category_l1 !== 'inbox') {
      badges.append(
        badge(
          entry.category_l2_name
            ? `${entry.category_l1_name} · ${entry.category_l2_name}`
            : entry.category_l1_name,
          'cat'
        )
      );
    }
    badges.append(badge(agentName(entry.agent_id || KNOWLEDGE_AGENT), 'agent'));
    if (entry.category_source === 'manual') badges.append(badge('手动分类', 'manual'));
    if (entry.source?.type === 'note') badges.append(badge('手动笔记', 'mode'));
    badges.append(badge(modeLabel(entry), 'mode'));
    if (entry.deleted_at) badges.append(badge('已删除', 'status-failed'));

    const author = entry.source?.author_handle
      ? `@${entry.source.author_handle}`
      : entry.source?.author_name || '';
    if (author) meta.append(el('span', { text: author }));
    const date = fmtDate(entry.source?.published_at || entry.source?.captured_at);
    if (date) meta.append(el('span', { text: date }));
    if (isHttpUrl(entry.source?.url)) {
      meta.append(
        el('a', {
          href: entry.source.url,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: entry.source?.type === 'note' ? '打开原文' : '打开原帖'
        })
      );
    }

    if (entry.status === 'processing') {
      body.append(
        el('div', {
          class: 'notice',
          text: '这条内容正在整理中，请稍候；整理完成前请勿删除，删除会中断当前任务。'
        })
      );
    } else if (entry.status === 'saved') {
      body.append(
        el('div', {
          class: 'notice',
          text: '这条内容目前只保存了原文，还没有整理分类和生成摘要。可以点击「完整分析」立即处理。'
        })
      );
    } else if (entry.status === 'classified') {
      body.append(
        el('div', {
          class: 'notice',
          text: '已完成标题、分类和标签，还没有生成摘要与要点。周整理会对全部内容重新分析。'
        })
      );
    }
    if (entry.status === 'failed') {
      body.append(
        el('div', {
          class: 'notice error',
          text: `上次处理失败：${entry.error || '未知错误'}`
        })
      );
    }

    const actions = el('div', { class: 'detail-actions' });
    const agentId = entry.agent_id || KNOWLEDGE_AGENT;
    const isKnowledge = agentId === 'knowledge';
    const isIdea = agentId === 'idea';
    const isTask = agentId === 'task';
    const isHealth = agentId === 'health';
    if (!entry.deleted_at) {
      if (entry.status !== 'processing') {
        if (!isKnowledge) {
          const noun = isTask ? '任务' : '想法';
          const readyLabel = isHealth ? '重新识别指标' : `重新整理${noun}`;
          const idleLabel = isHealth ? '识别指标' : `整理${noun}`;
          actions.append(
            el('button', {
              class: 'btn btn-primary btn-sm',
              type: 'button',
              text: entry.status === 'ready' ? readyLabel : idleLabel,
              onclick: () => processEntry('full')
            })
          );
        } else {
          actions.append(
            el('button', {
              class: 'btn btn-primary btn-sm',
              type: 'button',
              text: entry.status === 'ready' ? '重新完整分析' : '完整分析',
              onclick: () => processEntry('full')
            })
          );
          actions.append(
            el('button', {
              class: 'btn btn-sm',
              type: 'button',
              text: '仅整理分类',
              onclick: () => processEntry('classify')
            })
          );
        }
        if (entry.status === 'failed') {
          actions.append(
            el('button', {
              class: 'btn btn-sm',
              type: 'button',
              text: '重试',
              onclick: () => retryEntry()
            })
          );
        }
      } else {
        actions.append(el('span', { class: 'badge status-processing', text: '正在处理…' }));
      }
      actions.append(
        el('button', {
          class: 'btn btn-danger btn-sm',
          type: 'button',
          text: '删除',
          onclick: () => deleteEntry()
        })
      );
    } else {
      actions.append(
        el('button', {
          class: 'btn btn-primary btn-sm',
          type: 'button',
          text: '恢复',
          onclick: () => restoreEntry()
        })
      );
      actions.append(
        el('button', {
          class: 'btn btn-danger btn-sm',
          type: 'button',
          text: '彻底删除',
          onclick: () => purgeEntry()
        })
      );
    }
    if (isHttpUrl(entry.source?.url)) {
      actions.append(
        el('a', {
          class: 'btn btn-sm',
          href: entry.source.url,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: entry.source?.type === 'note' ? '打开原文' : '查看原帖'
        })
      );
    }
    body.append(actions);

    if (!entry.deleted_at) body.append(agentEditor(entry));
    if (!entry.deleted_at && isKnowledge) body.append(categoryEditor(entry));

    if (isIdea && entry.analysis?.refined_statement) {
      body.append(ideaSection(entry));
    }

    if (isTask && (Array.isArray(entry.analysis?.tasks) || entry.analysis?.review_summary)) {
      body.append(taskSection(entry));
    }

    if (isHealth && Array.isArray(entry.analysis?.metrics)) {
      body.append(healthSection(entry.analysis));
    }

    body.append(entryCaseSection(entry));

    if (entry.summary) {
      const section = el('section', { class: 'detail-section' });
      section.append(el('h4', { text: '摘要' }));
      section.append(el('p', { class: 'summary-text', text: entry.summary }));
      const analysis = entry.analysis || {};
      if (Array.isArray(analysis.key_points) && analysis.key_points.length) {
        const points = el('ul', { class: 'point-list' });
        for (const point of analysis.key_points) points.append(el('li', { text: point }));
        section.append(points);
      }
      const info = el('div', { class: 'meta-line' });
      if (analysis.content_type) info.append(el('span', { text: `类型：${analysis.content_type}` }));
      if (analysis.language) info.append(el('span', { text: `语言：${analysis.language}` }));
      if (entry.tags?.length) {
        const tags = el('div', { class: 'tag-row' });
        for (const tag of entry.tags) tags.append(el('span', { class: 'tag', text: tag }));
        section.append(tags);
      }
      if (info.childNodes.length) section.append(info);
      body.append(section);
    } else if (entry.tags?.length) {
      const section = el('section', { class: 'detail-section' });
      section.append(el('h4', { text: '标签' }));
      const tags = el('div', { class: 'tag-row' });
      for (const tag of entry.tags) tags.append(el('span', { class: 'tag', text: tag }));
      section.append(tags);
      body.append(section);
    }

    body.append(notesSection(entry));

    const original = el('section', { class: 'detail-section' });
    original.append(el('h4', { text: '原文' }));
    const text = entry.content?.text || '';
    if (entry.content?.format === 'markdown' && entry.content?.html) {
      original.append(trustedHtml('div', 'markdown original-rich', entry.content.html));
    } else {
      original.append(
        el('pre', { class: 'original-text', text: text || '（没有正文，可能只有链接或媒体）' })
      );
    }
    if (entry.content?.truncated) {
      original.append(el('p', { class: 'muted small', text: '原文较长，插件保存的是截断后的文本。' }));
    }
    body.append(original);

    if (entry.quoted?.content?.text || entry.quoted?.url) {
      const quoted = el('section', { class: 'detail-section' });
      quoted.append(el('h4', { text: '引用内容' }));
      const quote = el('div', { class: 'quoted-box' });
      const qAuthor = entry.quoted.author?.handle
        ? `@${entry.quoted.author.handle}`
        : entry.quoted.author?.name || '';
      if (qAuthor) quote.append(el('div', { class: 'small muted', text: qAuthor }));
      quote.append(document.createTextNode(entry.quoted.content?.text || ''));
      quoted.append(quote);
      if (isHttpUrl(entry.quoted.url)) {
        quoted.append(
          el('p', {
            class: 'small'
          })
        );
        quoted.lastChild.append(
          el('a', {
            href: entry.quoted.url,
            target: '_blank',
            rel: 'noopener noreferrer',
            text: '打开引用原帖'
          })
        );
      }
      body.append(quoted);
    }

    if (entry.thread?.tweets?.length) {
      const section = el('section', { class: 'detail-section' });
      section.append(el('h4', { text: `推文串（${entry.thread.tweets.length} 条）` }));
      const threadAuthor = entry.thread.author?.handle
        ? `@${entry.thread.author.handle}`
        : entry.thread.author?.name || '';
      if (threadAuthor) section.append(el('p', { class: 'muted small', text: threadAuthor }));
      const list = el('div', { class: 'thread-list' });
      entry.thread.tweets.forEach((tweet, index) => {
        const item = el('div', { class: 'thread-item' });
        item.append(
          el('div', {
            class: 'thread-index',
            text: `${index + 1} / ${entry.thread.tweets.length}${tweet.publishedAt ? ` · ${fmtDate(tweet.publishedAt, false)}` : ''}`
          })
        );
        item.append(el('p', { class: 'thread-text', text: tweet.content?.text || '（这一条没有文本）' }));
        if (tweet.media?.length) item.append(mediaGallery(tweet.media));
        if (isHttpUrl(tweet.url)) {
          item.append(
            el('a', {
              class: 'small',
              href: tweet.url,
              target: '_blank',
              rel: 'noopener noreferrer',
              text: '查看这一条'
            })
          );
        }
        list.append(item);
      });
      section.append(list);
      body.append(section);
    }

    if (entry.links?.length && entry.content?.format !== 'markdown') {
      const section = el('section', { class: 'detail-section' });
      section.append(el('h4', { text: '链接' }));
      const list = el('ul', { class: 'link-list' });
      for (const link of entry.links) {
        if (!isHttpUrl(link.url)) continue;
        list.append(
          el(
            'li',
            {},
            el('a', {
              href: link.url,
              target: '_blank',
              rel: 'noopener noreferrer',
              text: link.text || link.url
            })
          )
        );
      }
      if (list.childNodes.length) section.append(list);
      body.append(section);
    }

    if (entry.media?.length) {
      const section = el('section', { class: 'detail-section' });
      section.append(el('h4', { text: '媒体' }));
      const gallery = mediaGallery(entry.media);
      if (gallery.childNodes.length) {
        section.append(gallery);
        body.append(section);
      }
    }

    if (entry.l1_summary?.content_html) {
      const section = el('section', { class: 'detail-section' });
      const details = el('details', {});
      details.append(el('summary', { class: 'muted', text: '查看所属分类的总结' }));
      details.append(trustedHtml('div', 'markdown', entry.l1_summary.content_html));
      section.append(details);
      body.append(section);
    }

    const runs = Array.isArray(entry.agent_runs) ? entry.agent_runs : [];
    if (runs.length) {
      const section = el('section', { class: 'detail-section' });
      section.append(el('h4', { text: '处理轨迹' }));
      const list = el('div', { class: 'run-trace-list' });
      for (const run of runs) list.append(runTraceRow(run));
      section.append(list);
      body.append(section);
    }

    const metaGrid = el('dl', { class: 'meta-grid' });
    const metaItems = [
      ['条目 ID', entry.id],
      ['采集时间', fmtDate(entry.source?.captured_at)],
      ['处理模式', modeLabel(entry)],
      ['分类来源', entry.category_source === 'manual' ? '手动' : '自动'],
      ['最近更新', fmtDate(entry.updated_at)],
      ['Markdown', entry.markdown_path || '尚未导出']
    ];
    for (const [label, value] of metaItems) {
      const wrap = el('div');
      wrap.append(el('dt', { text: label }));
      wrap.append(el('dd', { text: value || '—' }));
      metaGrid.append(wrap);
    }
    body.append(metaGrid);
  }

  function categoryEditor(entry) {
    const section = el('section', { class: 'detail-section' });
    section.append(el('h4', { text: '分类' }));
    const row = el('div', { class: 'category-editor' });

    const l1Select = el('select', { class: 'select', 'aria-label': '一级分类' });
    for (const category of state.tree) {
      l1Select.append(
        el('option', { value: category.key, text: category.name, selected: category.key === entry.category_l1 })
      );
    }
    if (!state.tree.some((category) => category.key === entry.category_l1)) {
      l1Select.append(
        el('option', { value: entry.category_l1, text: entry.category_l1_name || entry.category_l1 })
      );
      l1Select.value = entry.category_l1;
    }

    const l2Select = el('select', { class: 'select', 'aria-label': '二级分类' });
    const fillL2 = (l1Key, selected) => {
      clear(l2Select);
      l2Select.append(el('option', { value: '', text: '未细分' }));
      const l1 = state.tree.find((category) => category.key === l1Key);
      for (const child of l1?.children || []) {
        l2Select.append(el('option', { value: child.key, text: child.name }));
      }
      if (selected && !Array.from(l2Select.options).some((option) => option.value === selected)) {
        const known = state.all.find((category) => category.key === selected);
        l2Select.append(el('option', { value: selected, text: known?.name || selected }));
      }
      l2Select.value = selected || '';
    };
    fillL2(entry.category_l1, entry.category_l2 || '');
    l1Select.addEventListener('change', () => fillL2(l1Select.value, ''));

    const save = el('button', {
      class: 'btn btn-sm',
      type: 'button',
      text: '保存分类',
      onclick: async () => {
        await run(async () => {
          const data = await api(`/api/entries/${encodeURIComponent(entry.id)}`, {
            method: 'PATCH',
            body: {
              category_l1: l1Select.value,
              category_l2: l2Select.value || null
            }
          });
          state.entry = data.entry;
          state.listDirty = true;
          toast('分类已更新');
          await Promise.all([refreshCategories(), refreshStatus()]);
          renderEntryDetail();
        });
      }
    });

    row.append(l1Select, l2Select, save);
    section.append(row);
    section.append(el('p', { class: 'muted small', text: '手动修改后，每周全量整理仍可能重新分类，并会在周报中标注。' }));
    return section;
  }

  function agentEditor(entry) {
    const section = el('section', { class: 'detail-section agent-editor' });
    const head = el('div', { class: 'expert-block-head' });
    head.append(el('h4', { text: '负责专家' }));
    head.append(badge(agentName(entry.agent_id || KNOWLEDGE_AGENT), 'agent'));
    section.append(head);

    const current = entry.agent_id || KNOWLEDGE_AGENT;
    const row = el('div', { class: 'category-editor' });
    const select = el('select', { class: 'select', 'aria-label': '负责专家' });
    for (const agent of state.agents.filter((item) => item.enabled)) {
      select.append(el('option', { value: agent.id, text: agent.name }));
    }
    select.value = current;
    const button = el('button', {
      class: 'btn btn-sm',
      type: 'button',
      text: '改派并重新整理',
      onclick: async () => {
        if (select.value === current) {
          toast('已经由这个专家负责');
          return;
        }
        button.disabled = true;
        await run(async () => {
          const data = await api(`/api/entries/${encodeURIComponent(entry.id)}`, {
            method: 'PATCH',
            body: { agent_id: select.value }
          });
          state.entry = data.entry;
          state.listDirty = true;
          toast(`已改派给${agentName(select.value)}`);
          await Promise.all([refreshStatus(), refreshCategories()]);
          renderEntryDetail();
          pollEntry(entry.id);
        });
        button.disabled = false;
      }
    });
    row.append(select, button);
    section.append(row);
    section.append(
      el('p', {
        class: 'muted small',
        text: '改派会清空当前专家的整理结果，并把原文重新交给新专家处理。'
      })
    );
    return section;
  }

  function notesSection(entry) {
    const section = el('section', { class: 'detail-section' });
    section.append(el('h4', { text: `我的想法${entry.notes?.length ? `（${entry.notes.length}）` : ''}` }));
    const list = el('div', { class: 'notes-list' });
    if (!entry.notes?.length) {
      list.append(el('p', { class: 'muted small', text: '还没有想法。记录你当时的判断，周整理会把它作为上下文。' }));
    }
    for (const note of entry.notes || []) list.append(noteItem(note));
    section.append(list);

    if (!entry.deleted_at) {
      const form = el('form', { class: 'note-form' });
      const textarea = el('textarea', {
        rows: '3',
        maxlength: '2000',
        placeholder: '写下你的想法、疑问或之后要跟进的事…'
      });
      const actions = el('div', { class: 'note-form-actions' });
      actions.append(
        el('button', {
          class: 'btn btn-primary btn-sm',
          type: 'submit',
          text: '添加想法'
        })
      );
      form.append(textarea, actions);
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const body = textarea.value.trim();
        if (!body) {
          toast('想法不能为空', 'error');
          return;
        }
        await run(async () => {
          const data = await api(`/api/entries/${encodeURIComponent(entry.id)}/notes`, {
            method: 'POST',
            body: { body }
          });
          state.entry = data.entry;
          state.listDirty = true;
          toast('想法已添加');
          renderEntryDetail();
        });
      });
      section.append(form);
    }
    return section;
  }

  function noteItem(note) {
    const wrap = el('div', { class: 'note' });
    const head = el('div', { class: 'note-head' });
    head.append(el('span', { text: fmtDate(note.created_at) }));
    head.append(el('span', { class: 'spacer' }));
    const edit = el('button', { class: 'link-btn', type: 'button', text: '编辑' });
    const remove = el('button', { class: 'link-btn', type: 'button', text: '删除' });
    head.append(edit, remove);
    wrap.append(head);
    const body = trustedHtml('div', 'note-body', note.body_html || '');
    wrap.append(body);

    edit.addEventListener('click', () => {
      clear(wrap);
      const form = el('form', { class: 'note-form' });
      const textarea = el('textarea', { rows: '3', maxlength: '2000' });
      textarea.value = note.body || '';
      const actions = el('div', { class: 'note-form-actions' });
      const cancel = el('button', { class: 'btn btn-sm', type: 'button', text: '取消' });
      const save = el('button', { class: 'btn btn-primary btn-sm', type: 'submit', text: '保存' });
      cancel.addEventListener('click', () => renderEntryDetail());
      actions.append(cancel, save);
      form.append(textarea, actions);
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const value = textarea.value.trim();
        if (!value) {
          toast('想法不能为空', 'error');
          return;
        }
        await run(async () => {
          const data = await api(`/api/notes/${note.id}`, {
            method: 'PATCH',
            body: { body: value }
          });
          state.entry = data.entry;
          toast('想法已更新');
          renderEntryDetail();
        });
      });
      wrap.append(form);
      textarea.focus();
    });

    remove.addEventListener('click', async () => {
      if (!window.confirm('删除这条想法？')) return;
      await run(async () => {
        const data = await api(`/api/notes/${note.id}`, { method: 'DELETE' });
        state.entry = data.entry;
        toast('想法已删除');
        renderEntryDetail();
      });
    });

    return wrap;
  }

  async function processEntry(mode) {
    const entry = state.entry;
    if (!entry) return;
    const label = mode === 'full' ? '完整分析' : '整理分类';
    await run(async () => {
      const data = await api(`/api/entries/${encodeURIComponent(entry.id)}/process`, {
        method: 'POST',
        body: { mode }
      });
      state.entry = data.entry;
      state.listDirty = true;
      toast(`已加入队列：${label}`);
      renderEntryDetail();
      pollEntry(entry.id);
      refreshStatus().catch(() => {});
    });
  }

  async function retryEntry() {
    const entry = state.entry;
    if (!entry) return;
    await run(async () => {
      const data = await api(`/api/entries/${encodeURIComponent(entry.id)}/retry`, {
        method: 'POST',
        body: {}
      });
      state.entry = data.entry;
      toast('已重新加入队列');
      renderEntryDetail();
      pollEntry(entry.id);
    });
  }

  async function deleteEntry() {
    const entry = state.entry;
    if (!entry) return;
    const message = entry.status === 'processing'
      ? '这条内容正在整理，删除会中断本次任务。确定移入回收站？'
      : '删除这条内容？会先进入回收站。';
    if (!window.confirm(message)) return;
    await run(async () => {
      await api(`/api/entries/${encodeURIComponent(entry.id)}`, {
        method: 'PATCH',
        body: { deleted: true }
      });
      state.listDirty = true;
      toast('已移入回收站');
      closeDialog($('#entry-dialog'));
      await Promise.all([refreshStatus(), refreshCategories()]);
      if (state.view === 'entries') loadEntries();
    });
  }

  async function restoreEntry() {
    const entry = state.entry;
    if (!entry) return;
    await run(async () => {
      const data = await api(`/api/entries/${encodeURIComponent(entry.id)}`, {
        method: 'PATCH',
        body: { restore: true }
      });
      state.entry = data.entry;
      state.listDirty = true;
      toast('已恢复');
      renderEntryDetail();
      await Promise.all([refreshStatus(), refreshCategories()]);
    });
  }

  async function purgeEntry() {
    const entry = state.entry;
    if (!entry) return;
    if (
      !window.confirm(
        `彻底删除「${entry.title || entry.id}」？\n\n数据库记录、原始 JSON 和 Markdown 文件都会被删除，无法恢复。`
      )
    ) {
      return;
    }
    await run(async () => {
      await api(`/api/entries/${encodeURIComponent(entry.id)}`, { method: 'DELETE' });
      state.listDirty = true;
      toast('已彻底删除');
      closeDialog($('#entry-dialog'));
      await Promise.all([refreshStatus(), refreshCategories()]);
      if (state.view === 'entries') loadEntries();
    });
  }

  function pollEntry(id) {
    if (entryPollTimer) clearInterval(entryPollTimer);
    let attempts = 0;
    entryPollTimer = setInterval(async () => {
      attempts += 1;
      try {
        const data = await api(`/api/entries/${encodeURIComponent(id)}`);
        const entry = data.entry;
        if (!entry) {
          clearInterval(entryPollTimer);
          entryPollTimer = null;
          return;
        }
        if (state.entry && state.entry.id === id && $('#entry-dialog')?.open) {
          state.entry = entry;
          renderEntryDetail();
        }
        if (!['pending', 'processing'].includes(entry.status) || attempts > 60) {
          clearInterval(entryPollTimer);
          entryPollTimer = null;
          refreshStatus().catch(() => {});
          refreshCategories().catch(() => {});
          if (state.view === 'entries') loadEntries();
        }
      } catch {
        if (attempts > 10) {
          clearInterval(entryPollTimer);
          entryPollTimer = null;
        }
      }
    }, 2000);
  }

  /* Agents */

  function agentCard(agent) {
    const card = el('article', { class: `agent-card ${agent.enabled ? '' : 'disabled'}`.trim() });
    const head = el('div', { class: 'agent-head' });
    const main = el('div', { class: 'agent-main' });
    const titleRow = el('div', { class: 'agent-title' });
    titleRow.append(el('h3', { text: agent.name }));
    titleRow.append(agent.enabled ? badge('已启用', 'status-ready') : badge('规划中', 'mode'));
    main.append(titleRow);
    main.append(el('p', { class: 'muted small', text: agent.description || `${agent.domain} 领域` }));
    head.append(main);
    const stats = el('div', { class: 'agent-stats' });
    stats.append(el('strong', { text: String(agent.run_count || 0) }));
    stats.append(el('span', { text: '次运行' }));
    head.append(stats);
    card.append(head);

    const accepts = Array.isArray(agent.scope?.accepts) ? agent.scope.accepts : [];
    if (accepts.length) {
      const tags = el('div', { class: 'tag-row' });
      for (const item of accepts) tags.append(el('span', { class: 'tag', text: item }));
      card.append(tags);
    }

    const meta = el('div', { class: 'meta-line' });
    meta.append(el('span', { text: `领域：${agent.domain}` }));
    if (agent.prompt_version) meta.append(el('span', { text: `提示词：${agent.prompt_version}` }));
    if (agent.output_schema?.version) meta.append(el('span', { text: `输出：${agent.output_schema.version}` }));
    meta.append(
      el('span', {
        text: agent.last_run_at ? `最近运行：${fmtDate(agent.last_run_at)}` : '还没有运行记录'
      })
    );
    card.append(meta);
    if (agent.enabled) {
      const actions = el('div', { class: 'agent-actions' });
      actions.append(
        el('button', {
          class: 'btn btn-sm',
          type: 'button',
          text: '查看内容',
          onclick: () => openExpert(agent.id)
        })
      );
      card.append(actions);
    }
    return card;
  }

  function routingStatsSection(stats) {
    const section = el('section', { class: 'detail-section routing-stats' });
    const head = el('div', { class: 'assistant-section-head' });
    head.append(el('h3', { text: '路由校准' }));
    const actions = el('div', { class: 'task-brief-actions' });
    const buttons = [];
    const load = async (days) => {
      if (days === stats.days) return;
      buttons.forEach((button) => (button.disabled = true));
      try {
        const next = await api(`/api/routing/stats?days=${days}`);
        section.replaceWith(routingStatsSection(next));
      } catch (err) {
        buttons.forEach((button) => (button.disabled = false));
        notifyError(err);
      }
    };
    for (const days of [7, 30, 90]) {
      const button = el('button', {
        class: days === stats.days ? 'btn btn-sm btn-primary' : 'btn btn-sm btn-ghost',
        type: 'button',
        text: `近 ${days} 天`
      });
      button.onclick = () => load(days);
      buttons.push(button);
      actions.append(button);
    }
    head.append(actions);
    section.append(head);
    section.append(el('p', { class: 'muted small', text: stats.summary }));
    if (stats.agents?.length) {
      const list = el('div', { class: 'routing-agent-list' });
      for (const item of stats.agents) {
        list.append(
          el(
            'div',
            { class: 'routing-agent-row' },
            el('span', { text: agentName(item.agent_id) }),
            el('span', {
              class: 'muted small',
              text: `${item.count} 次${item.changed ? ` · ${item.changed} 条后来改派` : ''}`
            })
          )
        );
      }
      section.append(list);
    }
    section.append(
      el('p', {
        class: 'muted small',
        text: '统计来自本地路由事件和改派记录，只用于观察规则是否准确，不会自动调整规则。'
      })
    );
    return section;
  }

  async function renderAgentsView() {
    const content = $('#content');
    if (!content) return;
    clear(content);
    content.append(el('div', { class: 'skeleton', style: 'height:120px' }));
    let agentsData;
    let runsData;
    let routingData;
    try {
      [agentsData, runsData, routingData] = await Promise.all([
        api('/api/agents'),
        api('/api/runs?limit=10'),
        api('/api/routing/stats')
      ]);
    } catch (err) {
      clear(content);
      content.append(el('div', { class: 'empty' }, el('h3', { text: '加载失败' }), el('p', { text: err.message })));
      return;
    }
    applyAgents(agentsData.agents);
    clear(content);
    content.append(
      el(
        'div',
        { class: 'page-head' },
        el(
          'div',
          {},
          el('h2', { text: '专家' }),
          el('p', {
            text: '主助理按内容领域选择专家；每个专家只处理自己声明的范围，并记录每次运行轨迹。'
          })
        )
      )
    );

    if (!state.agents.length) {
      content.append(
        el(
          'div',
          { class: 'empty' },
          el('h3', { text: '还没有登记专家' }),
          el('p', { text: '启动服务后会自动登记内置专家。' })
        )
      );
      return;
    }

    if (routingData) content.append(routingStatsSection(routingData));

    const grid = el('div', { class: 'agent-grid' });
    for (const agent of state.agents) grid.append(agentCard(agent));
    content.append(grid);

    const runs = runsData.items || [];
    if (runs.length) {
      const section = el('section', { class: 'detail-section agent-runs' });
      section.append(el('h4', { text: '最近运行' }));
      const list = el('div', { class: 'run-trace-list' });
      for (const run of runs) {
        list.append(runTraceRow(run, { showEntry: true, onclick: () => openEntry(run.entry_id) }));
      }
      section.append(list);
      content.append(section);
    }
  }

  function openExpert(agentId) {
    state.view = 'expert';
    state.expert = agentId;
    state.knowledgeOpen = false;
    state.listDirty = false;
    updateNav();
    $('#topbar')?.classList.add('hidden');
    renderExpertView(agentId);
  }

  async function renderExpertView(agentId) {
    const content = $('#content');
    if (!content) return;
    clear(content);
    content.append(el('div', { class: 'skeleton', style: 'height:140px' }));
    const agent = state.agents.find((item) => item.id === agentId) || {
      id: agentId,
      name: agentName(agentId),
      description: ''
    };
    let data;
    try {
      data = await api(`/api/entries?agent_id=${encodeURIComponent(agentId)}&limit=50&sort=newest`);
    } catch (err) {
      clear(content);
      content.append(
        el(
          'div',
          { class: 'empty' },
          el('h3', { text: '加载失败' }),
          el('p', { text: err.message || '无法读取内容' })
        )
      );
      return;
    }
    if (state.view !== 'expert' || state.expert !== agentId) return;
    clear(content);
    const total = Number(data.total || 0);
    content.append(
      el(
        'div',
        { class: 'page-head' },
        el(
          'div',
          {},
          el('h2', { text: agent.name }),
          el('p', { text: agent.description || `${agent.name}的内容` })
        ),
        el(
          'div',
          { class: 'page-actions' },
          el('button', {
            class: 'btn btn-sm',
            type: 'button',
            text: '返回专家',
            onclick: () => {
              state.view = 'agents';
              state.expert = '';
              updateNav();
              renderAgentsView();
            }
          })
        )
      )
    );
    content.append(el('p', { class: 'muted small', text: `共 ${total} 条内容。` }));
    const items = data.items || [];
    if (!items.length) {
      content.append(
        el(
          'div',
          { class: 'empty' },
          el('h3', { text: '这里还没有内容' }),
          el('p', {
            text:
              agentId === 'idea'
                ? '在采集页选择「想法教练」保存一条想法，梳理结果会出现在这里。'
                : '在采集页新增内容后会出现在这里。'
          })
        )
      );
      return;
    }
    const list = el('div', { class: 'entry-list' });
    for (const item of items) list.append(entryCard(item));
    content.append(list);
    if (total > items.length) {
      content.append(el('p', { class: 'muted small', text: `只显示最近 ${items.length} 条，共 ${total} 条。` }));
    }
  }

  /* Activity */

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function dateKey(date) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }

  function parseDateKey(value) {
    const [year, month, day] = String(value).split('-').map(Number);
    return new Date(year, month - 1, day);
  }

  function activityLevel(total) {
    if (!total) return 0;
    if (total >= 10) return 4;
    if (total >= 6) return 3;
    if (total >= 3) return 2;
    return 1;
  }

  function filterByDate(value) {
    state.view = 'entries';
    state.date = value;
    state.category = '';
    state.status = '';
    state.deleted = false;
    state.q = '';
    state.limit = PAGE_SIZE;
    state.items = [];
    const search = $('#search');
    if (search) search.value = '';
    updateNav();
    $('#topbar')?.classList.remove('hidden');
    loadEntries();
  }

  async function renderActivityView() {
    const content = $('#content');
    if (!content) return;
    clear(content);
    content.append(
      el(
        'div',
        { class: 'page-head' },
        el(
          'div',
          {},
          el('h2', { text: '活跃记录' }),
          el('p', { text: '每天的知识库活动：新增内容、想法、分类调整与每周整理。' })
        )
      )
    );
    content.append(el('div', { class: 'muted small', text: '正在加载…' }));
    state.activityLoading = true;
    try {
      const query = state.activityYear ? `?year=${encodeURIComponent(state.activityYear)}` : '?days=365';
      const data = await api(`/api/activity${query}`);
      state.activity = data;
      drawActivity(data);
    } catch (err) {
      if (err.code !== 'AUTH_REQUIRED') {
        clear(content);
        content.append(
          el('div', { class: 'empty' }, el('h3', { text: '加载失败' }), el('p', { text: err.message }))
        );
      }
    } finally {
      state.activityLoading = false;
    }
  }

  function drawActivity(data) {
    const content = $('#content');
    if (!content) return;
    clear(content);

    const yearSet = new Set(
      (Array.isArray(data.years) ? data.years : [])
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value >= 2000 && value <= 2100)
    );
    yearSet.add(new Date().getFullYear());
    const activeYear = Number(state.activityYear);
    if (Number.isInteger(activeYear) && activeYear >= 2000 && activeYear <= 2100) {
      yearSet.add(activeYear);
    }
    const years = [...yearSet].sort((a, b) => b - a);
    const rangeSelect = el(
      'select',
      {
        class: 'select',
        'aria-label': '选择时间范围',
        onchange: (event) => {
          const value = event.target.value;
          state.activityYear = value === 'recent' ? null : Number(value);
          renderActivityView();
        }
      },
      el('option', { value: 'recent', text: '最近一年' }),
      years.map((year) => el('option', { value: String(year), text: `${year} 年` }))
    );
    rangeSelect.value =
      Number.isInteger(activeYear) && activeYear >= 2000 && activeYear <= 2100
        ? String(activeYear)
        : 'recent';
    const controls = el('div', { class: 'activity-controls' }, rangeSelect);

    content.append(
      el(
        'div',
        { class: 'page-head' },
        el(
          'div',
          {},
          el('h2', { text: '活跃记录' }),
          el('p', { text: '每天的知识库活动：新增内容、想法、分类调整与每周整理。' })
        ),
        controls
      )
    );

    const totals = data.totals || {};
    const tiles = [
      ['活跃天数', data.activeDays || 0],
      ['新增内容', totals.added || 0],
      ['想法笔记', totals.notes || 0],
      ['分类调整', totals.moves || 0],
      ['每周整理', totals.weekly || 0],
      ['AI 分析', totals.analyzed || 0]
    ];
    const tileRow = el('div', { class: 'stat-row' });
    for (const [label, value] of tiles) {
      tileRow.append(
        el(
          'div',
          { class: 'stat-tile' },
          el('strong', { text: String(value) }),
          el('span', { text: label })
        )
      );
    }
    content.append(tileRow);

    const card = el('section', { class: 'heatmap-card' });
    card.append(el('h3', { text: state.activityYear ? `${state.activityYear} 年活动` : '最近 365 天' }));
    card.append(heatmap(data));

    const legend = el('div', { class: 'heatmap-legend' });
    legend.append(el('span', { text: '少' }));
    for (let level = 0; level <= 4; level += 1) {
      legend.append(el('i', { class: `heatmap-cell level-${level}` }));
    }
    legend.append(el('span', { text: '多' }));
    card.append(legend);
    content.append(card);
  }

  function heatmap(data) {
    const body = el('div', { class: 'heatmap-body' });
    const weekdays = el('div', { class: 'heatmap-weekdays' });
    for (const label of ['', '一', '', '三', '', '五', '']) {
      weekdays.append(el('span', { text: label }));
    }
    const scroll = el('div', { class: 'heatmap-scroll' });
    const months = el('div', { class: 'heatmap-months' });
    const grid = el('div', { class: 'heatmap-grid' });

    const byDate = new Map((data.days || []).map((item) => [item.date, item]));
    const start = parseDateKey(data.start);
    const end = parseDateKey(data.end);
    const firstCell = new Date(start);
    firstCell.setDate(firstCell.getDate() - firstCell.getDay());
    const lastCell = new Date(end);
    lastCell.setDate(lastCell.getDate() + (6 - lastCell.getDay()));

    const monthLabels = [];
    let lastMonth = -1;
    const cursor = new Date(firstCell);
    while (cursor <= lastCell) {
      const key = dateKey(cursor);
      const inRange = cursor >= start && cursor <= end;
      const info = byDate.get(key);
      const total = info?.total || 0;
      const cell = el('div', {
        class: `heatmap-cell level-${inRange ? activityLevel(total) : 'empty'}`,
        title: activityTitle(key, info, inRange)
      });
      if (inRange) {
        cell.dataset.date = key;
        cell.addEventListener('click', () => filterByDate(key));
      }
      grid.append(cell);

      if (inRange && cursor.getDate() === 1 && cursor.getMonth() !== lastMonth) {
        lastMonth = cursor.getMonth();
        const offset = Math.round((cursor - firstCell) / 86400000);
        monthLabels.push({ column: Math.floor(offset / 7) + 1, text: `${cursor.getMonth() + 1}月` });
      }
      cursor.setDate(cursor.getDate() + 1);
    }
    for (const label of monthLabels) {
      months.append(el('span', { style: `grid-column:${label.column}`, text: label.text }));
    }

    scroll.append(months, grid);
    body.append(weekdays, scroll);
    return body;
  }

  function activityTitle(key, info, inRange) {
    if (!inRange) return '';
    if (!info || (!info.total && !info.analyzed)) return `${key}：没有活动`;
    const parts = [`${key}：${info.total || 0} 次活动`];
    if (info.added) parts.push(`新增 ${info.added}`);
    if (info.notes) parts.push(`想法 ${info.notes}`);
    if (info.moves) parts.push(`分类调整 ${info.moves}`);
    if (info.weekly) parts.push(`周整理 ${info.weekly}`);
    if (info.analyzed) parts.push(`AI 分析 ${info.analyzed}`);
    return parts.join('\n');
  }

  /* Weekly */

  async function loadWeeklyData() {
    const [weekly, proposals] = await Promise.all([
      api('/api/weekly?limit=30'),
      api('/api/proposals?status=pending')
    ]);
    state.weekly = weekly;
    state.pendingProposals = proposals.proposals || [];
    state.currentWeekly = weekly.current || null;
    if (state.currentWeekly) startWeeklyPolling();
    return weekly;
  }

  async function renderWeeklyView() {
    const content = $('#content');
    if (!content) return;
    clear(content);
    content.append(el('div', { class: 'skeleton', style: 'height:140px' }));
    try {
      await loadWeeklyData();
    } catch (err) {
      clear(content);
      content.append(
        el(
          'div',
          { class: 'empty' },
          el('h3', { text: '加载失败' }),
          el('p', { text: err.message || '无法读取周报' })
        )
      );
      return;
    }
    clear(content);

    const head = el(
      'div',
      { class: 'page-head' },
      el(
        'div',
        {},
        el('h2', { text: '每周整理' }),
        el('p', { text: '全量重新分析所有内容，调整二级分类，并生成分类总结和周报。' })
      ),
      el(
        'div',
        { class: 'page-actions' },
        el('button', {
          class: 'btn btn-primary',
          type: 'button',
          text: state.currentWeekly ? '整理进行中' : '立即整理',
          disabled: Boolean(state.currentWeekly),
          onclick: () => runWeeklyNow()
        })
      )
    );
    content.append(head);

    if (state.currentWeekly) content.append(activeRunCard(state.currentWeekly));

    if (state.pendingProposals.length) {
      content.append(
        el('div', { class: 'page-head', style: 'margin-top:24px' }, el('div', {}, el('h2', { text: '待确认的一级分类调整' }), el('p', { text: '一级分类不会由 agent 自动修改。' })))
      );
      const list = el('div', { class: 'proposal-list' });
      for (const proposal of state.pendingProposals) list.append(proposalCard(proposal));
      content.append(list);
    }

    const runs = state.weekly?.runs || [];
    content.append(
      el('div', { class: 'page-head', style: 'margin-top:26px' }, el('div', {}, el('h2', { text: '历史周报' })))
    );
    if (!runs.length) {
      content.append(
        el(
          'div',
          { class: 'empty' },
          el('h3', { text: '还没有周报' }),
          el('p', { text: '点击「立即整理」开始第一次全量整理。也可以等待每周一 02:00 的自动任务。' })
        )
      );
      return;
    }
    const list = el('div', { class: 'run-list' });
    for (const summary of runs) {
      const changes = summary.changes?.counts || {};
      const card = el('button', { class: 'run-card', type: 'button' });
      card.addEventListener('click', () => openWeekly(summary.id));
      const main = el('div', { class: 'run-main' });
      const titleRow = el('div', { class: 'badge-row' });
      titleRow.append(el('h3', { text: `${summary.week_key} 周报` }));
      titleRow.append(statusBadge(summary.status));
      main.append(titleRow);
      main.append(
        el('p', {
          text: `${summary.trigger === 'auto' ? '自动' : '手动'} · ${PHASE_LABELS[summary.phase] || summary.phase || '—'} · 重新分析 ${changes.analyzed || 0} 条 · 调整分类 ${changes.category_changes || 0} 条`
        })
      );
      const side = el('div', { class: 'run-side' });
      side.append(el('div', { text: fmtDate(summary.started_at) }));
      if (summary.changes?.manual_overrides?.length) {
        side.append(el('div', { text: `${summary.changes.manual_overrides.length} 条手动分类被覆盖` }));
      }
      card.append(main, side);
      list.append(card);
    }
    content.append(list);
  }

  function activeRunCard(run) {
    const box = el('div', { class: 'active-run' });
    const head = el('div', { class: 'active-run-head' });
    head.append(el('h3', { text: '正在整理知识库' }));
    head.append(statusBadge(run.status));
    head.append(el('span', { class: 'spacer' }));
    if (run.status === 'interrupted') {
      head.append(
        el('button', {
          class: 'btn btn-primary btn-sm',
          type: 'button',
          text: '恢复',
          onclick: () => runWeeklyAction(run.id, 'resume')
        })
      );
    }
    if (run.status === 'running') {
      head.append(
        el('button', {
          class: 'btn btn-sm',
          type: 'button',
          text: '取消',
          onclick: () => runWeeklyAction(run.id, 'cancel')
        })
      );
    }
    box.append(head);
    const progress = run.progress || {};
    const total = Number(progress.total) || 0;
    const done = Number(progress.done) || 0;
    const percent = total ? Math.min(100, Math.round((done / total) * 100)) : run.status === 'completed' ? 100 : 8;
    const bar = el('div', { class: 'progress' });
    bar.append(el('span', { style: `width:${percent}%` }));
    box.append(bar);
    box.append(
      el('div', {
        class: 'muted small',
        text: `${progress.label || PHASE_LABELS[run.phase] || run.phase || '准备中'} ${total ? `· ${done}/${total}` : ''}`
      })
    );
    return box;
  }

  async function runWeeklyNow() {
    if (state.currentWeekly) {
      toast('已有整理任务在进行');
      return;
    }
    if (!window.confirm('开始全量整理？会调用 Claude CLI 分析所有内容，可能需要较长时间。')) return;
    await run(async () => {
      await api('/api/weekly/run', { method: 'POST', body: {} });
      toast('每周整理已开始');
      await refreshStatus();
      if (state.view === 'weekly') renderWeeklyView();
      startWeeklyPolling();
    });
  }

  async function runWeeklyAction(id, action) {
    const labels = { cancel: '取消整理', resume: '恢复整理', rollback: '撤销本次分类调整' };
    if (action === 'rollback') {
      if (!window.confirm('撤销本次整理对条目分类的调整？条目的摘要和标签不会被还原。')) return;
    } else if (action === 'cancel') {
      if (!window.confirm('取消正在进行的整理？已完成的部分会保留。')) return;
    }
    await run(async () => {
      await api(`/api/weekly/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: {} });
      toast(`${labels[action]}成功`);
      await refreshStatus();
      if (state.view === 'weekly') renderWeeklyView();
      if ($('#weekly-dialog')?.open) openWeekly(id);
      if (action !== 'resume') stopWeeklyPolling();
    });
  }

  function startWeeklyPolling() {
    if (weeklyPollTimer) return;
    weeklyPollTimer = setInterval(async () => {
      try {
        const data = await api('/api/weekly/current');
        const run = data.run;
        state.currentWeekly = run && ['running', 'interrupted'].includes(run.status) ? run : null;
        if (!state.currentWeekly) {
          stopWeeklyPolling();
          await refreshStatus().catch(() => {});
          if (state.view === 'weekly') renderWeeklyView();
          return;
        }
        if (state.view === 'weekly') await renderWeeklyView();
      } catch {
        stopWeeklyPolling();
      }
    }, 4000);
  }

  function stopWeeklyPolling() {
    if (weeklyPollTimer) clearInterval(weeklyPollTimer);
    weeklyPollTimer = null;
  }

  async function openWeekly(id) {
    closeAllDialogs($('#weekly-dialog'));
    const dialog = $('#weekly-dialog');
    dialog.dataset.runId = id;
    const body = $('#weekly-body');
    clear(body);
    body.append(el('div', { class: 'skeleton', style: 'height:200px' }));
    openDialog(dialog);
    try {
      const data = await api(`/api/weekly/${encodeURIComponent(id)}`);
      renderWeeklyDialog(data.run, data.proposals || []);
    } catch (err) {
      if (err.code !== 'AUTH_REQUIRED') {
        closeDialog(dialog);
        notifyError(err);
      }
    }
  }

  function renderWeeklyDialog(run, proposals) {
    if (!run) return;
    const badges = $('#weekly-badges');
    const title = $('#weekly-title');
    const meta = $('#weekly-meta');
    const body = $('#weekly-body');
    clear(badges);
    clear(meta);
    clear(body);

    title.textContent = `${run.week_key} 知识周报`;
    badges.append(statusBadge(run.status));
    badges.append(badge(run.trigger === 'auto' ? '自动触发' : '手动触发', 'mode'));
    meta.append(el('span', { text: `开始 ${fmtDate(run.started_at)}` }));
    if (run.finished_at) meta.append(el('span', { text: `结束 ${fmtDate(run.finished_at)}` }));

    const actions = el('div', { class: 'detail-actions' });
    if (['running', 'interrupted'].includes(run.status)) {
      if (run.status === 'running') {
        actions.append(
          el('button', {
            class: 'btn btn-sm',
            type: 'button',
            text: '取消',
            onclick: () => runWeeklyAction(run.id, 'cancel')
          })
        );
      } else {
        actions.append(
          el('button', {
            class: 'btn btn-primary btn-sm',
            type: 'button',
            text: '恢复',
            onclick: () => runWeeklyAction(run.id, 'resume')
          })
        );
      }
    }
    if (run.changes?.category_changes?.length || run.changes?.l2_actions?.length) {
      actions.append(
        el('button', {
          class: 'btn btn-sm',
          type: 'button',
          text: '撤销本次分类调整',
          onclick: () => runWeeklyAction(run.id, 'rollback')
        })
      );
    }
    body.append(actions);

    if (run.status === 'running' || run.status === 'interrupted') {
      body.append(activeRunCard(run));
    }

    if (proposals.length) {
      body.append(el('h4', { class: 'section-label', text: '一级分类提案' }));
      const list = el('div', { class: 'proposal-list' });
      for (const proposal of proposals) list.append(proposalCard(proposal));
      body.append(list);
    }

    if (run.changes?.l2_actions?.length) {
      body.append(el('h4', { class: 'section-label', text: '二级分类调整' }));
      const list = el('div', { class: 'run-changes' });
      for (const action of run.changes.l2_actions) {
        const text = {
          create: `新建「${action.name}」于 ${action.parent_name || action.parent_key}`,
          rename: `「${action.from}」改名为「${action.to}」`,
          merge: `「${action.from}」合并到「${action.into}」`,
          archive: `归档「${action.name}」`
        }[action.action] || action.action;
        list.append(
          el(
            'div',
            { class: 'change-row' },
            el('strong', { text }),
            el('div', { class: 'muted small', text: action.reason || '' })
          )
        );
      }
      body.append(list);
    }

    const categoryChanges = run.changes?.category_changes || [];
    if (categoryChanges.length) {
      body.append(el('h4', { class: 'section-label', text: '条目重新分类' }));
      const list = el('div', { class: 'run-changes' });
      for (const change of categoryChanges) {
        const row = el('div', { class: 'change-row' });
        const line = el('div', {});
        line.append(el('strong', { text: change.title || change.entry_id }));
        if (change.manual_override) line.append(badge('手动分类被覆盖', 'manual'));
        row.append(line);
        const from = change.from?.l1_name || change.from?.l1 || '';
        const fromL2 = change.from?.l2_name ? ` · ${change.from.l2_name}` : '';
        const to = change.to?.l1_name || change.to?.l1 || '';
        const toL2 = change.to?.l2_name ? ` · ${change.to.l2_name}` : '';
        const path = el('div', { class: 'muted small' });
        path.append(document.createTextNode(`${from}${fromL2}`));
        path.append(el('span', { class: 'arrow', text: '→' }));
        path.append(document.createTextNode(`${to}${toL2}`));
        if (change.reason) path.append(document.createTextNode(` · ${change.reason}`));
        row.append(path);
        list.append(row);
      }
      body.append(list);
    }

    if (run.changes?.errors?.length) {
      body.append(el('h4', { class: 'section-label', text: '异常' }));
      const list = el('div', { class: 'run-changes' });
      for (const error of run.changes.errors) {
        list.append(
          el('div', { class: 'change-row' }, el('div', { class: 'muted small', text: error.message || String(error) }))
        );
      }
      body.append(list);
    }

    if (run.report_html) {
      body.append(el('h4', { class: 'section-label', text: '周报正文' }));
      body.append(trustedHtml('div', 'markdown weekly-report', run.report_html));
    } else {
      body.append(
        el('div', { class: 'empty' }, el('p', { text: '周报还没有生成。任务完成后会显示在这里。' }))
      );
    }
  }

  function proposalCard(proposal) {
    const payload = proposal.payload || {};
    const isRouteChoice = proposal.type === 'route_choice';
    const isAgentQuestion = proposal.type === 'agent_question';
    const card = el('div', { class: 'proposal' });
    const head = el('div', { class: 'proposal-head' });
    const badgeLabel = isRouteChoice
      ? '确认负责专家'
      : isAgentQuestion
        ? '专家提问'
        : proposal.type === 'l1_create'
          ? '新建一级分类'
          : '归档一级分类';
    head.append(
      badge(badgeLabel, isRouteChoice || isAgentQuestion ? 'agent' : proposal.type === 'l1_create' ? 'cat' : 'manual')
    );
    head.append(
      el('strong', {
        text: isRouteChoice
          ? payload.title || '选择负责专家'
          : isAgentQuestion
            ? payload.title || '需要你的决定'
            : payload.name || payload.key || '未命名'
      })
    );
    card.append(head);
    if (isAgentQuestion) {
      card.append(
        el('p', {
          class: 'muted small',
          text: `${agentName(payload.agent_id)}：${payload.question || ''}`
        })
      );
      const choices = el('div', { class: 'proposal-candidates' });
      for (const option of payload.options || []) {
        choices.append(
          el('button', {
            class: 'btn btn-sm',
            type: 'button',
            text: option,
            onclick: () => answerQuestion(proposal.id, option)
          })
        );
      }
      card.append(choices);
    } else if (isRouteChoice) {
      card.append(
        el('p', {
          class: 'muted small',
          text: `当前建议：${agentName(payload.suggested_agent)}。路由有多个同分候选，请选择负责专家。`
        })
      );
      const choices = el('div', { class: 'proposal-candidates' });
      for (const candidate of payload.candidates || []) {
        choices.append(
          el('button', {
            class: `btn btn-sm${candidate.agent_id === payload.suggested_agent ? ' btn-primary' : ''}`,
            type: 'button',
            text: `交给${agentName(candidate.agent_id)}`,
            onclick: () => chooseRouteProposal(proposal.id, candidate.agent_id)
          })
        );
      }
      card.append(choices);
    } else {
      if (payload.description) card.append(el('p', { text: payload.description }));
      if (proposal.type === 'l1_archive') {
        card.append(el('p', { text: `迁移到：${payload.target_name || payload.target_key || '—'}` }));
      }
      card.append(el('p', { text: payload.reason || '' }));
    }
    if (proposal.status === 'pending') {
      const actions = el('div', { class: 'proposal-actions' });
      if (!isRouteChoice && !isAgentQuestion) {
        actions.append(
          el('button', {
            class: 'btn btn-primary btn-sm',
            type: 'button',
            text: '批准',
            onclick: () => resolveProposal(proposal.id, 'approve')
          })
        );
      }
      actions.append(
        el('button', {
          class: 'btn btn-sm',
          type: 'button',
          text: isRouteChoice ? '保留当前专家' : isAgentQuestion ? '暂时跳过' : '拒绝',
          onclick: () => resolveProposal(proposal.id, 'reject')
        })
      );
      card.append(actions);
    } else {
      if (isAgentQuestion && proposal.resolution?.answer) {
        card.append(el('p', { class: 'muted small', text: `我的回答：${proposal.resolution.answer}` }));
      }
      card.append(
        badge(
          proposal.status === 'approved' ? (isAgentQuestion ? '已回答' : '已批准') : '已拒绝',
          'mode'
        )
      );
    }
    return card;
  }

  async function chooseRouteProposal(id, agentId) {
    if (!window.confirm(`改派给${agentName(agentId)}并重新整理？`)) return;
    await run(async () => {
      await api(`/api/proposals/${encodeURIComponent(id)}/choose`, {
        method: 'POST',
        body: { agent_id: agentId }
      });
      toast(`已改派给${agentName(agentId)}`);
      await refreshStatus();
      if (state.view === 'inbox') renderInboxView();
    });
  }

  async function answerQuestion(id, answer) {
    await run(async () => {
      await api(`/api/proposals/${encodeURIComponent(id)}/answer`, {
        method: 'POST',
        body: { answer }
      });
      toast('已回答，专家会结合回答重新整理');
      await refreshStatus();
      if (state.view === 'inbox') renderInboxView();
    });
  }

  async function resolveProposal(id, action) {
    if (action === 'approve' && !window.confirm('批准这个一级分类调整？')) return;
    await run(async () => {
      await api(`/api/proposals/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: {} });
      toast(action === 'approve' ? '提案已批准' : '提案已拒绝');
      await refreshCategories();
      await refreshStatus();
      if (state.view === 'weekly') renderWeeklyView();
      else if (state.view === 'inbox') renderInboxView();
      const dialog = $('#weekly-dialog');
      if (dialog?.open) {
        const runId = dialog.dataset.runId;
        if (runId) openWeekly(runId);
      }
    });
  }

  /* Summaries */

  async function renderSummariesView() {
    const content = $('#content');
    if (!content) return;
    clear(content);
    content.append(el('div', { class: 'skeleton', style: 'height:120px' }));
    let data;
    try {
      data = await api('/api/summaries');
    } catch (err) {
      clear(content);
      content.append(el('div', { class: 'empty' }, el('h3', { text: '加载失败' }), el('p', { text: err.message })));
      return;
    }
    clear(content);
    content.append(
      el(
        'div',
        { class: 'page-head' },
        el(
          'div',
          {},
          el('h2', { text: '分类总结' }),
          el('p', { text: '每次全量整理后按一级分类重新生成，按二级分类分节。' })
        ),
        el(
          'div',
          { class: 'page-actions' },
          el('button', {
            class: 'btn',
            type: 'button',
            text: '导出 Markdown',
            onclick: () =>
              run(async () => {
                const result = await api('/api/export/summaries', { method: 'POST', body: {} });
                toast(`已导出 ${result.files?.length || 0} 个文件`);
              })
          })
        )
      )
    );

    const summaries = data.summaries || [];
    if (!summaries.length) {
      content.append(
        el(
          'div',
          { class: 'empty' },
          el('h3', { text: '还没有分类总结' }),
          el('p', { text: '运行一次每周整理后，agent 会为每个一级分类生成总结。' })
        )
      );
      return;
    }

    const grid = el('div', { class: 'summary-grid' });
    for (const summary of summaries) {
      const card = el('article', { class: 'summary-card' });
      const head = el('div', { class: 'badge-row' });
      head.append(el('h3', { text: summary.category_name || summary.category_key }));
      head.append(badge(`${summary.entry_count || 0} 条`, 'mode'));
      card.append(head);
      card.append(
        el('div', { class: 'muted small', text: `生成于 ${fmtDate(summary.generated_at)}` })
      );
      card.append(trustedHtml('div', 'markdown', summary.content_html || ''));
      const themes = summary.themes || [];
      if (themes.length) {
        const tags = el('div', { class: 'tag-row', style: 'margin-top:10px' });
        for (const theme of themes) tags.append(el('span', { class: 'tag', text: theme }));
        card.append(tags);
      }
      if (summary.learning_order?.length) {
        const list = el('ol', { class: 'point-list', style: 'margin-top:10px' });
        for (const item of summary.learning_order) list.append(el('li', { text: item }));
        card.append(el('h4', { class: 'section-label', text: '学习顺序' }), list);
      }
      card.append(
        el('button', {
          class: 'btn btn-sm',
          type: 'button',
          text: '查看分类内容',
          style: 'margin-top:12px',
          onclick: () => filterByCategory(summary.category_key)
        })
      );
      grid.append(card);
    }
    content.append(grid);
  }

  /* Categories management */

  async function renderCategoriesView() {
    const content = $('#content');
    if (!content) return;
    clear(content);
    try {
      await refreshCategories();
    } catch (err) {
      content.append(el('div', { class: 'empty' }, el('h3', { text: '加载失败' }), el('p', { text: err.message })));
      return;
    }
    clear(content);
    content.append(
      el(
        'div',
        { class: 'page-head' },
        el(
          'div',
          {},
          el('h2', { text: '分类管理' }),
          el('p', { text: '一级分类由你掌控；二级分类可以手动维护，每周整理也会自动调整。' })
        ),
        el(
          'div',
          { class: 'page-actions' },
          el('button', {
            class: 'btn btn-primary',
            type: 'button',
            text: '新建分类',
            onclick: () => openCategoryDialog({ mode: 'create' })
          })
        )
      )
    );

    const tree = state.tree || [];
    if (!tree.length) {
      content.append(el('div', { class: 'empty' }, el('h3', { text: '还没有分类' })));
      return;
    }
    const table = el('div', { class: 'cat-table' });
    for (const l1 of tree) {
      table.append(manageRow(l1, 'l1'));
      for (const l2 of l1.children || []) table.append(manageRow(l2, 'l2'));
    }
    content.append(table);

    const archived = state.all.filter((category) => category.status === 'archived');
    if (archived.length) {
      content.append(el('h3', { class: 'section-label', text: '已归档' }));
      const list = el('div', { class: 'cat-table' });
      for (const category of archived) {
        const row = el('div', { class: 'cat-manage-row' });
        const name = el('div', { class: 'cat-manage-name' });
        name.append(el('strong', { text: category.name }));
        name.append(el('p', { text: category.description || '' }));
        row.append(name);
        row.append(badge('已归档', 'mode'));
        list.append(row);
      }
      content.append(list);
    }
  }

  function manageRow(category, level) {
    const row = el('div', { class: `cat-manage-row ${level}` });
    const name = el('div', { class: 'cat-manage-name' });
    name.append(el('strong', { text: category.name }));
    name.append(el('p', { text: category.description || '—' }));
    row.append(name);
    row.append(badge(`${category.count || 0} 条`, 'mode'));
    if (level === 'l1' && category.fixed) row.append(badge('固定', 'fixed'));
    if (category.created_by === 'agent') row.append(badge('agent 创建', 'mode'));
    const actions = el('div', { class: 'cat-manage-actions' });
    if (level === 'l1') {
      actions.append(
        el('button', {
          class: 'btn btn-sm',
          type: 'button',
          text: '加二级',
          onclick: () => openCategoryDialog({ mode: 'create', parentKey: category.key })
        })
      );
      if (category.key !== 'inbox') {
        actions.append(
          el('button', {
            class: 'btn btn-sm',
            type: 'button',
            text: category.fixed ? '取消固定' : '固定',
            onclick: () => toggleFixed(category)
          })
        );
      }
    }
    actions.append(
      el('button', {
        class: 'btn btn-sm',
        type: 'button',
        text: '编辑',
        onclick: () => openCategoryDialog({ mode: 'edit', category })
      })
    );
    if (category.key !== 'inbox') {
      actions.append(
        el('button', {
          class: 'btn btn-sm btn-danger',
          type: 'button',
          text: '归档',
          onclick: () => openArchiveDialog(category)
        })
      );
    }
    row.append(actions);
    return row;
  }

  async function toggleFixed(category) {
    await run(async () => {
      await api(`/api/categories/${encodeURIComponent(category.key)}`, {
        method: 'PATCH',
        body: { fixed: !category.fixed }
      });
      toast(category.fixed ? '已取消固定' : '已固定，周整理只能提出调整建议');
      await renderCategoriesView();
    });
  }

  function openCategoryDialog({ mode, category = null, parentKey = null }) {
    const dialog = $('#category-dialog');
    const form = $('#category-form');
    form.reset();
    $('#category-key').value = category?.key || '';
    $('#category-dialog-title').textContent = mode === 'edit' ? '编辑分类' : '新建分类';
    $('#category-dialog-hint').textContent =
      mode === 'edit'
        ? '修改名称或说明，不会影响已有条目。'
        : '固定的一级分类只能由你调整；其他一级分类 Agent 可在每周整理时自行创建、改名或归档。';

    const levelSelect = $('#category-level');
    const parentSelect = $('#category-parent');
    clear(parentSelect);
    for (const l1 of state.tree) {
      parentSelect.append(el('option', { value: l1.key, text: l1.name }));
    }
    levelSelect.value = category ? String(category.level) : parentKey ? '2' : '2';
    parentSelect.value = category?.parent_key || parentKey || state.tree[0]?.key || '';
    levelSelect.disabled = Boolean(category);
    $('#category-level-field').classList.toggle('hidden', Boolean(category));
    $('#category-parent-field').classList.toggle('hidden', levelSelect.value === '1');
    const fixedField = $('#category-fixed-field');
    const fixedInput = $('#category-fixed');
    fixedInput.checked = Boolean(category?.fixed);
    fixedInput.disabled = category?.key === 'inbox';
    const syncFixedField = () => {
      const isL1 = levelSelect.value === '1';
      fixedField.classList.toggle('hidden', !isL1);
      if (!isL1) fixedInput.checked = false;
    };
    syncFixedField();
    if (category) {
      $('#category-name').value = category.name || '';
      $('#category-desc').value = category.description || '';
      $('#category-parent-field').classList.toggle('hidden', category.level === 1);
    }

    levelSelect.onchange = () => {
      $('#category-parent-field').classList.toggle('hidden', levelSelect.value === '1');
      syncFixedField();
    };

    form.onsubmit = (event) => {
      event.preventDefault();
      run(async () => {
        const name = $('#category-name').value.trim();
        const description = $('#category-desc').value.trim();
        if (!name) {
          toast('分类名称不能为空', 'error');
          return;
        }
        if (mode === 'edit') {
          await api(`/api/categories/${encodeURIComponent(category.key)}`, {
            method: 'PATCH',
            body: {
              name,
              description,
              ...(category.level === 1 ? { fixed: fixedInput.checked } : {})
            }
          });
          toast('分类已更新');
        } else {
          const level = Number(levelSelect.value);
          await api('/api/categories', {
            method: 'POST',
            body: {
              level,
              parentKey: level === 2 ? parentSelect.value : null,
              name,
              description,
              fixed: level === 1 && fixedInput.checked
            }
          });
          toast('分类已创建');
        }
        closeDialog(dialog);
        await refreshCategories();
        await refreshStatus();
        if (state.view === 'categories') renderCategoriesView();
      });
    };

    openDialog(dialog);
  }

  function openArchiveDialog(category) {
    const dialog = $('#archive-dialog');
    const form = $('#archive-form');
    form.reset();
    $('#archive-key').value = category.key;
    $('#archive-desc').textContent = `「${category.name}」下的条目会迁移到目标分类，分类本身会归档，不会删除内容。`;
    const select = $('#archive-target');
    clear(select);
    if (category.level === 2) {
      select.append(el('option', { value: '', text: '迁回父分类（未细分）' }));
      const parent = state.tree.find((l1) => l1.key === category.parent_key);
      for (const sibling of parent?.children || []) {
        if (sibling.key !== category.key) {
          select.append(el('option', { value: sibling.key, text: sibling.name }));
        }
      }
    } else {
      for (const l1 of state.tree) {
        if (l1.key !== category.key) {
          select.append(el('option', { value: l1.key, text: l1.name }));
        }
      }
    }
    $('#archive-target-field').classList.toggle('hidden', category.level === 2 && select.options.length <= 1);
    form.onsubmit = (event) => {
      event.preventDefault();
      run(async () => {
        if (category.level === 1 && !select.value) {
          toast('一级分类归档需要选择迁移目标', 'error');
          return;
        }
        await api(`/api/categories/${encodeURIComponent(category.key)}`, {
          method: 'DELETE',
          body: { targetKey: select.value || null }
        });
        toast('分类已归档');
        closeDialog(dialog);
        await refreshCategories();
        await refreshStatus();
        if (state.view === 'categories') renderCategoriesView();
      });
    };
    openDialog(dialog);
  }

  /* Settings */

  function updateEndpoint() {
    const input = $('#settings-endpoint');
    if (input) input.value = `${window.location.origin}/ingest`;
  }

  async function checkConnection() {
    const statusNode = $('#settings-status');
    if (statusNode) statusNode.textContent = '检查中…';
    try {
      const healthResponse = await fetch('/health');
      const health = await healthResponse.json();
      let apiText = '';
      if (state.token) {
        try {
          await api('/api/status');
          apiText = '，Token 有效';
        } catch {
          apiText = '，Token 无效';
        }
      }
      if (statusNode) {
        statusNode.textContent = `服务正常（v${health.version || '?'}），Claude CLI ${
          health.llm === 'ok' ? '可用' : '不可用'
        }${apiText}`;
      }
    } catch {
      if (statusNode) statusNode.textContent = '无法连接服务';
    }
  }

  const PASSWORD_MASK = '••••••••••••';
  let passwordConfigured = false;
  let passwordMasked = false;
  let passwordDirty = false;

  function passwordFields() {
    return [$('#settings-password'), $('#settings-password-confirm')].filter(Boolean);
  }

  function passwordToggleFor(input) {
    return input ? document.querySelector(`[data-password-toggle="${input.id}"]`) : null;
  }

  function resetPasswordToggle(input) {
    if (!input) return;
    input.type = 'password';
    const button = passwordToggleFor(input);
    if (!button) return;
    button.textContent = '显示';
    button.setAttribute('aria-label', '显示密码');
  }

  function setPasswordBadge(configured) {
    const stateNode = $('#settings-password-state');
    if (stateNode) stateNode.textContent = configured ? '已设置' : '未设置';
    const clearButton = $('#btn-clear-password');
    if (clearButton) clearButton.disabled = !configured;
  }

  function applyPasswordMask(configured, { force = false } = {}) {
    passwordConfigured = Boolean(configured);
    const inputs = passwordFields();
    if (!force && (passwordDirty || inputs.includes(document.activeElement))) return;
    passwordMasked = passwordConfigured;
    passwordDirty = false;
    for (const input of inputs) {
      input.value = passwordConfigured ? PASSWORD_MASK : '';
      resetPasswordToggle(input);
    }
  }

  function resetPasswordForm() {
    passwordConfigured = false;
    passwordMasked = false;
    passwordDirty = false;
    for (const input of passwordFields()) {
      input.value = '';
      resetPasswordToggle(input);
    }
    setPasswordBadge(false);
  }

  function beginPasswordEdit() {
    if (!passwordMasked) return;
    passwordMasked = false;
    passwordDirty = false;
    for (const input of passwordFields()) input.value = '';
  }

  function maybeRestorePasswordMask() {
    if (!passwordConfigured || passwordDirty) return;
    const inputs = passwordFields();
    if (inputs.some((input) => input.value)) return;
    passwordMasked = true;
    for (const input of inputs) {
      input.value = PASSWORD_MASK;
      resetPasswordToggle(input);
    }
  }

  function togglePasswordVisibility(button) {
    const input = document.getElementById(button.dataset.passwordToggle || '');
    if (!input) return;
    if (input.value === PASSWORD_MASK) {
      toast('密码只保存哈希，无法查看原文；输入新密码可覆盖');
      return;
    }
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    button.textContent = show ? '隐藏' : '显示';
    button.setAttribute('aria-label', show ? '隐藏密码' : '显示密码');
  }

  async function refreshPasswordSettings() {
    try {
      const data = await api('/api/settings');
      setPasswordBadge(data.passwordConfigured);
      applyPasswordMask(data.passwordConfigured);
    } catch {
      const stateNode = $('#settings-password-state');
      if (stateNode) stateNode.textContent = '无法读取';
    }
  }

  async function saveRemotePassword() {
    const passwordInput = $('#settings-password');
    const confirmInput = $('#settings-password-confirm');
    const password = passwordInput?.value || '';
    const confirm = confirmInput?.value || '';
    if (passwordMasked || (passwordConfigured && !passwordDirty)) {
      toast('密码已设置；要修改请输入新密码');
      passwordInput?.focus();
      return;
    }
    if (password.length < 8) {
      toast('密码至少需要 8 位');
      passwordInput?.focus();
      return;
    }
    if (password !== confirm) {
      toast('两次输入的密码不一致');
      confirmInput?.focus();
      return;
    }
    const button = $('#btn-save-password');
    if (button) button.disabled = true;
    try {
      const data = await api('/api/settings/password', { method: 'POST', body: { password, confirm } });
      setPasswordBadge(data.passwordConfigured);
      applyPasswordMask(data.passwordConfigured, { force: true });
      for (const input of passwordFields()) input.blur();
      toast('远程访问密码已设置，密码框以星号显示');
    } catch (err) {
      notifyError(err);
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function clearRemotePassword() {
    if (!window.confirm('清除后，其他设备将无法再用密码登录（Token 仍可使用）。确定清除？')) return;
    const button = $('#btn-clear-password');
    if (button) button.disabled = true;
    try {
      const data = await api('/api/settings/password', { method: 'POST', body: { clear: true } });
      setPasswordBadge(data.passwordConfigured);
      applyPasswordMask(data.passwordConfigured, { force: true });
      for (const input of passwordFields()) input.blur();
      toast('远程访问密码已清除');
    } catch (err) {
      notifyError(err);
    } finally {
      if (button) button.disabled = !passwordConfigured;
    }
  }

  /* Event wiring */

  function bindEvents() {
    for (const button of $$('.nav-item')) {
      button.addEventListener('click', () => {
        const view = button.dataset.view || 'entries';
        state.view = view;
        state.expert = '';
        state.caseId = '';
        state.knowledgeOpen = KNOWLEDGE_VIEWS.has(view);
        state.category = '';
        state.status = button.dataset.status || '';
        state.deleted = button.dataset.deleted === '1';
        state.limit = PAGE_SIZE;
        state.items = [];
        state.q = '';
        state.date = '';
        const search = $('#search');
        if (search) search.value = '';
        if (view !== 'entries') {
          state.category = '';
        }
        updateNav();
        $('#topbar')?.classList.toggle('hidden', view !== 'entries');
        if (view === 'entries') loadEntries();
        else if (view === 'assistant') renderAssistantView();
        else if (view === 'inbox') renderInboxView();
        else if (view === 'cases') renderCasesView();
        else if (view === 'weekly') renderWeeklyView();
        else if (view === 'summaries') renderSummariesView();
        else if (view === 'categories') renderCategoriesView();
        else if (view === 'agents') renderAgentsView();
        else if (view === 'activity') renderActivityView();
      });
    }

    $('#knowledge-toggle')?.addEventListener('click', () => {
      state.knowledgeOpen = !state.knowledgeOpen;
      syncKnowledgeSection();
    });

    $('#btn-refresh')?.addEventListener('click', () => {
      refreshStatus().catch(notifyError);
      refreshCategories().catch(notifyError);
      if (state.view === 'entries') loadEntries();
      else if (state.view === 'assistant') renderAssistantView();
      else if (state.view === 'inbox') renderInboxView();
      else if (state.view === 'cases') renderCasesView();
      else if (state.view === 'case') renderCaseView(state.caseId);
      else if (state.view === 'search') renderSearchView(state.searchQuery);
      else if (state.view === 'weekly') renderWeeklyView();
      else if (state.view === 'summaries') renderSummariesView();
      else if (state.view === 'categories') renderCategoriesView();
      else if (state.view === 'agents') renderAgentsView();
      else if (state.view === 'activity') renderActivityView();
    });

    const search = $('#search');
    search?.addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.q = search.value.trim();
        state.limit = PAGE_SIZE;
        state.items = [];
        if (state.view !== 'entries') {
          state.view = 'entries';
          state.knowledgeOpen = true;
          state.category = '';
          state.status = '';
          state.deleted = false;
          state.date = '';
          $('#topbar')?.classList.remove('hidden');
          updateNav();
        }
        loadEntries();
      }, 260);
    });

    $('#sort-select')?.addEventListener('change', (event) => {
      state.sort = event.target.value;
      state.items = [];
      loadEntries();
    });

    $('#btn-new-capture')?.addEventListener('click', () => {
      window.location.href = '/capture?agent=knowledge';
    });

    $('#btn-logout')?.addEventListener('click', async () => {
      try {
        await api('/api/auth/logout', { method: 'POST', body: {} });
      } catch {
        // 即使服务端退出失败，也要清掉本机凭证。
      }
      state.token = '';
      localStorage.removeItem(TOKEN_KEY);
      state.authMethod = '';
      window.location.reload();
    });

    $('#btn-add-category')?.addEventListener('click', () => openCategoryDialog({ mode: 'create' }));
    $('#btn-settings')?.addEventListener('click', () => {
      $('#settings-token').value = state.token;
      updateEndpoint();
      $('#settings-status').textContent = '未检查';
      resetPasswordForm();
      refreshPasswordSettings().catch(() => {});
      openDialog($('#settings-dialog'));
    });
    $('#btn-test')?.addEventListener('click', () => checkConnection());
    $('#btn-save-password')?.addEventListener('click', () => saveRemotePassword());
    $('#btn-clear-password')?.addEventListener('click', () => clearRemotePassword());
    for (const button of $$('[data-password-toggle]')) {
      button.addEventListener('click', () => togglePasswordVisibility(button));
    }
    for (const input of [$('#settings-password'), $('#settings-password-confirm')]) {
      input?.addEventListener('focus', beginPasswordEdit);
      input?.addEventListener('input', () => { passwordDirty = true; });
      input?.addEventListener('blur', maybeRestorePasswordMask);
      input?.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          saveRemotePassword();
        }
      });
    }
    $('#btn-copy-endpoint')?.addEventListener('click', async () => {
      const value = $('#settings-endpoint')?.value || '';
      try {
        await navigator.clipboard.writeText(value);
        toast('接收地址已复制');
      } catch {
        $('#settings-endpoint')?.select();
        toast('请手动复制');
      }
    });

    $('#settings-form')?.addEventListener('submit', (event) => {
      event.preventDefault();
      state.token = $('#settings-token').value.trim();
      if (state.token) localStorage.setItem(TOKEN_KEY, state.token);
      else localStorage.removeItem(TOKEN_KEY);
      closeDialog($('#settings-dialog'));
      toast('设置已保存');
      bootstrap();
    });

    $('#auth-toggle-mode')?.addEventListener('click', () => {
      state.authMode = state.authMode === 'password' ? 'token' : 'password';
      updateAuthDialog();
      showAuthError('');
      const target = state.authMode === 'password' ? $('#auth-password') : $('#auth-token');
      target?.focus();
    });

    $('#auth-form')?.addEventListener('submit', async (event) => {
      event.preventDefault();
      showAuthError('');
      const submit = $('#auth-submit');
      if (submit) submit.disabled = true;
      try {
        if (state.authMode === 'password') {
          const password = $('#auth-password')?.value || '';
          if (!password) {
            showAuthError('请输入访问密码');
            return;
          }
          const response = await fetch('/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password })
          });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) {
            throw new Error(data?.error?.message || '密码不正确');
          }
          const input = $('#auth-password');
          if (input) input.value = '';
          state.authMethod = 'password';
        } else {
          const token = $('#auth-token')?.value.trim() || '';
          if (!token) {
            showAuthError('请输入 Token');
            return;
          }
          state.token = token;
          localStorage.setItem(TOKEN_KEY, token);
          const session = await api('/api/auth/session');
          if (!session.authenticated) {
            state.token = '';
            localStorage.removeItem(TOKEN_KEY);
            throw new Error('Token 无效或已被更换');
          }
          state.authMethod = session.method || 'token';
        }
        closeDialog($('#auth-dialog'));
        await bootstrap();
      } catch (err) {
        showAuthError(err.message || '登录失败');
      } finally {
        if (submit) submit.disabled = false;
      }
    });

    $$('[data-close]').forEach((button) => {
      button.addEventListener('click', () => closeDialog(button.closest('dialog')));
    });

    for (const dialog of $$('dialog')) {
      dialog.addEventListener('click', (event) => {
        if (event.target === dialog) closeDialog(dialog);
      });
      dialog.addEventListener('close', () => {
        if (dialog.id === 'entry-dialog') {
          if (entryPollTimer) {
            clearInterval(entryPollTimer);
            entryPollTimer = null;
          }
          if (state.listDirty && state.view === 'entries') {
            state.listDirty = false;
            loadEntries();
          } else if (state.listDirty && state.view === 'inbox') {
            state.listDirty = false;
            renderInboxView();
          } else if (state.listDirty && state.view === 'expert') {
            state.listDirty = false;
            renderExpertView(state.expert);
          } else if (state.listDirty && state.view === 'case') {
            state.listDirty = false;
            renderCaseView(state.caseId);
          } else if (state.listDirty && state.view === 'assistant') {
            state.listDirty = false;
            renderAssistantView();
          }
        }
      });
    }
  }

  async function bootstrap() {
    let data;
    try {
      // 首屏把会话、状态、分类和列表合并成一次请求，减少远程访问的往返次数。
      const params = new URLSearchParams();
      params.set('agent_id', KNOWLEDGE_AGENT);
      if (state.view === 'entries') {
        params.set('entries', '1');
        for (const [key, value] of entriesQuery()) params.set(key, value);
      }
      data = await api(`/api/bootstrap?${params.toString()}`);
    } catch (err) {
      const content = $('#content');
      if (content) {
        clear(content);
        content.append(
          el(
            'div',
            { class: 'empty' },
            el('h3', { text: '无法连接知识库服务' }),
            el('p', { text: err.message || '请检查网络或本机 agent 是否在运行' })
          )
        );
      }
      return;
    }
    const session = data.session || {};
    state.passwordConfigured = Boolean(session.passwordConfigured);
    state.authMethod = session.method || '';
    updateAuthUi();
    if (!session.authenticated) {
      renderLoggedOut();
      showAuthDialog(state.passwordConfigured ? 'password' : 'token');
      return;
    }
    if (data.status) applyStatus(data.status);
    if (data.categories) applyCategories(data.categories);
    if (data.agents) applyAgents(data.agents);
    updateNav();
    $('#topbar')?.classList.toggle('hidden', state.view !== 'entries');
    if (state.view === 'entries') {
      if (data.entries) {
        state.items = data.entries.items || [];
        state.total = data.entries.total || 0;
        renderEntriesView();
      } else {
        loadEntries();
      }
    } else if (state.view === 'assistant') renderAssistantView();
    else if (state.view === 'inbox') renderInboxView();
    else if (state.view === 'cases') renderCasesView();
    else if (state.view === 'case') renderCaseView(state.caseId);
    else if (state.view === 'weekly') renderWeeklyView();
    else if (state.view === 'summaries') renderSummariesView();
    else if (state.view === 'categories') renderCategoriesView();
    else if (state.view === 'agents') renderAgentsView();
    else if (state.view === 'activity') renderActivityView();
    updateEndpoint();
  }

  bindEvents();
  updateEndpoint();
  bootstrap();
})();
