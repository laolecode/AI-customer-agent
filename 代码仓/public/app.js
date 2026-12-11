import { qaPage } from './qa-page.js';
import { agentPage } from './agent-page.js';
import { ragPage } from './rag-page.js';
import { dashboardPage } from './dashboard-page.js';
import { withDateBounds } from './date-filters.js';
import { usersPage } from './users-page.js';

const $ = (selector) => document.querySelector(selector);
const pages = {
  '/': ['模型配置', 'model'],
  '/trial': ['Web 试用', 'trial'],
  '/logs': ['对话日志', 'logs'],
  '/qa': ['QA 知识库', 'qa'],
  '/agents': ['Agent 搭建', 'agents'],
  '/rag': ['RAG 知识库', 'rag'],
  '/dashboard': ['数据看板', 'dashboard'],
  '/users': ['用户管理', 'users'],
};
const labels = { qa: 'QA 直答', rag: 'RAG 回答', fallback: '兜底', failed: '执行失败' };
const [title, view] = pages[location.pathname];
const params = new URLSearchParams(location.search);
$('#crumb').textContent = title;
document.title = title + ' · 知答工作台';
document.querySelector('nav a[href="' + location.pathname + '"]').setAttribute('aria-current', 'page');
$('#main').append(document.getElementById(view).content.cloneNode(true));
const { user } = await api('/api/access');
if (user) {
  $('#account-name').textContent = user.name;
  $('#account-name').hidden = $('#account-logout').hidden = false;
  $('#account-logout').addEventListener('click', async () => {
    try {
      await api('/api/logout', undefined, 'POST');
      sessionStorage.removeItem('zhida-trial-session');
      location.replace('/login');
    } catch (cause) {
      status($('#account-name'), cause.message, true);
    }
  });
} else {
  document.body.classList.add('guest-workspace');
  $('#account-login').hidden = false;
  $('.brand').href = '/trial';
}

function element(tag, content = '', className) {
  const node = document.createElement(tag);
  node.textContent = content;
  if (className) node.className = className;
  return node;
}

function status(node, message, failed = false) {
  node.textContent = message;
  node.toggleAttribute('data-error', failed);
}

async function api(path, data, method = data === undefined ? 'GET' : 'POST') {
  const options = data === undefined ? { method, headers: { 'X-Zhida-Request': '1' } } : {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Zhida-Request': '1' },
    body: JSON.stringify(data),
  };
  const response = await fetch(path, options);
  const json = await response.json();
  if (response.status === 401 && location.pathname !== '/trial') location.replace('/login');
  if (!response.ok) throw Object.assign(new Error(json.error || '请求失败。'), { field: json.field, status: response.status });
  return json;
}

function tag(result) {
  return element('span', labels[result], 'tag ' + result);
}

async function model() {
  const form = $('#model-form');
  const feedback = $('#model-status');
  const buttons = [...form.querySelectorAll('button')];
  const picker = form.elements.modelId;
  let models = [];
  function updateStatus() {
    const selected = models.find(({ id }) => id === picker.value);
    $('#configured').textContent = selected?.configured ? '服务端凭据已配置' : '服务端凭据未配置';
  }
  async function refresh() {
    const config = await api('/api/config');
    models = config.models;
    picker.replaceChildren(...models.map(({ id, label }) => new Option(label, id)));
    picker.value = config.selectedModelId ?? '';
    updateStatus();
  }

  async function submit(testing) {
    if (!form.reportValidity()) return;
    const data = Object.fromEntries(new FormData(form));
    [picker, ...buttons].forEach((control) => { control.disabled = true; });
    status(feedback, testing ? '正在测试模型连接…' : '正在保存…');
    try {
      await api(testing ? '/api/config/test' : '/api/config', data);
      if (!testing) await refresh();
      status(feedback, testing ? '连接正常，模型已返回有效响应。' : '模型选择已保存。');
    } catch (cause) {
      status(feedback, cause.message, true);
    } finally {
      [picker, ...buttons].forEach((control) => { control.disabled = !models.length; });
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void submit(false);
  });
  $('#test').addEventListener('click', () => void submit(true));
  picker.addEventListener('change', () => {
    updateStatus();
    status(feedback, '');
  });
  await refresh();
  [picker, ...buttons].forEach((control) => { control.disabled = !models.length; });
}

function evidence(execution) {
  return execution.evidence ? element('div',
    '命中问题：' + execution.evidence.question + '\n标准答案：' + execution.evidence.answer,
    'evidence') : null;
}

function citationLabel({ source, location }) {
  return source + ' · ' + location;
}

function citations(execution) {
  const entries = execution.ragEvidence?.citations || [];
  return [...new Set(entries.map(citationLabel))];
}

function ragDetails(execution) {
  if (!execution.ragEvidence) return null;
  const { retrieved, citations } = execution.ragEvidence;
  const box = element('section', '', 'rag-evidence');
  box.append(element('h2', 'RAG 召回与引用'));
  if (!retrieved.length) box.append(element('p', '没有达到阈值的片段。', 'status'));
  for (const chunk of retrieved) {
    const cited = citations.some(({ id }) => id === chunk.id);
    const details = element('details');
    details.open = cited;
    details.append(
      element('summary', citationLabel(chunk) + ' · ' + chunk.score.toFixed(3) + (cited ? ' · 已引用' : '')),
      element('p', chunk.text, 'evidence'),
    );
    box.append(details);
  }
  return box;
}

function trialTrace(execution) {
  const trace = $('#trace');
  trace.replaceChildren(element('h2', '本轮执行'));
  if (!execution) {
    trace.append(element('p', '发送问题后查看意图、回答路径和知识证据。'));
    return;
  }
  const path = element('ol');
  for (const step of execution.path) path.append(element('li', step));
  const details = element('a', '查看本轮日志', 'button');
  details.href = '/logs?id=' + encodeURIComponent(execution.id);
  trace.append(tag(execution.result), path);
  if (execution.intent) trace.append(element('p', '识别意图：' + execution.intent));
  const hit = evidence(execution);
  if (hit) trace.append(hit);
  for (const label of citations(execution)) trace.append(element('p', '引用：' + label));
  if (execution.error) trace.append(element('p', execution.error));
  if (user) trace.append(details);
}

async function trial() {
  const agents = await api('/api/agents');
  const picker = $('#agent');
  const key = 'zhida-trial-session';
  if (!agents.length) {
    sessionStorage.removeItem(key);
    picker.closest('.actions').hidden = true;
    picker.disabled = true;
    $('#new-session').disabled = true;
    $('.panel.trial').hidden = true;
    $('#trial-empty').hidden = false;
    return;
  }
  const editorLink = $('#trial-edit-agent');
  const editorNav = document.querySelector('nav a[href="/agents"]');
  for (const agent of agents) {
    picker.add(new Option(agent.name, agent.id));
  }
  const saved = JSON.parse(sessionStorage.getItem(key) || 'null');
  const wantedAgent = params.get('agent') || saved?.agentId;
  if (agents.some(({ id }) => id === wantedAgent)) picker.value = wantedAgent;
  const messages = $('#messages');
  const older = $('#trial-older');
  const form = $('#chat-form');
  const input = form.elements.question;
  const feedback = $('#chat-status');
  let activeSession;
  let nextBefore = null;

  function render(turns = []) {
    messages.replaceChildren(element('div', '你好，有什么售后问题我可以帮你？', 'bubble'));
    for (const turn of turns) messages.append(turnBubbles(turn));
    messages.scrollTop = messages.scrollHeight;
    trialTrace(turns.at(-1));
    updateSessionBar(turns.length > 0);
  }

  function turnBubbles(turn) {
    const pair = document.createDocumentFragment();
    const reply = element('div', turn.answer, 'bubble');
    if (turn.result === 'failed') reply.classList.add('bubble-failed');
    for (const label of citations(turn)) reply.append(element('div', '来源：' + label, 'bubble-source'));
    pair.append(element('div', turn.question, 'bubble user'), reply);
    return pair;
  }

  function updateSessionBar(hasTurns) {
    const link = $('#trial-session-log');
    $('#trial-session-label').textContent = activeSession ? '会话 ' + activeSession.sessionId : '';
    link.hidden = !hasTurns || !user;
    if (hasTurns) link.href = '/logs?sessionId=' + encodeURIComponent(activeSession.sessionId);
    older.hidden = nextBefore === null;
  }

  function remember(sessionId) {
    activeSession = { agentId: picker.value, sessionId };
    editorLink.href = '/agents?agent=' + encodeURIComponent(activeSession.agentId);
    editorLink.hidden = !user;
    editorNav.href = editorLink.href;
    sessionStorage.setItem(key, JSON.stringify(activeSession));
    params.set('agent', activeSession.agentId);
    params.delete('new');
    history.replaceState(null, '', location.pathname + '?' + params);
  }

  async function start() {
    const response = await api('/api/sessions', { agentId: picker.value });
    remember(response.id);
    nextBefore = null;
    input.value = '';
    render();
  }

  async function perform(operation) {
    const controls = [picker, input, $('#new-session'), ...document.querySelectorAll('.chat button')];
    controls.forEach((control) => { control.disabled = true; });
    status(feedback, '');
    try {
      await operation();
    } catch (cause) {
      if (activeSession) picker.value = activeSession.agentId;
      status(feedback, cause.message, true);
    } finally {
      controls.forEach((control) => { control.disabled = false; });
    }
  }

  await perform(async () => {
    if (!params.has('new') && saved?.agentId === picker.value) {
      try {
        const { session, turns, nextBefore: cursor } = await api('/api/conversations/' + encodeURIComponent(saved.sessionId));
        if (session.agentId === picker.value) {
          remember(session.id);
          nextBefore = cursor;
          render(turns);
          return;
        }
      } catch (cause) {
        if (cause.status !== 404) throw cause;
      }
    }
    await start();
  });

  picker.addEventListener('change', () => void perform(start));
  $('#new-session').addEventListener('click', () => void perform(start));
  older.addEventListener('click', () => void perform(async () => {
    const { turns, nextBefore: cursor } = await api('/api/conversations/' + encodeURIComponent(activeSession.sessionId) + '?before=' + nextBefore);
    const oldHeight = messages.scrollHeight;
    const oldOffset = messages.scrollTop;
    const previous = document.createDocumentFragment();
    for (const turn of turns) previous.append(turnBubbles(turn));
    messages.firstElementChild.after(previous);
    messages.scrollTop = oldOffset + messages.scrollHeight - oldHeight;
    nextBefore = cursor;
    older.hidden = nextBefore === null;
  }));
  for (const button of document.querySelectorAll('.examples button')) {
    button.addEventListener('click', () => {
      input.value = button.textContent;
      input.focus();
    });
  }
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const question = input.value.trim();
    if (!question) return;
    void perform(async () => {
      if (!activeSession) await start();
      status(feedback, 'Agent 正在处理…');
      const execution = await api('/api/turns', { ...activeSession, question });
      input.value = execution.result === 'failed' ? question : '';
      messages.append(turnBubbles(execution));
      messages.scrollTop = messages.scrollHeight;
      trialTrace(execution);
      updateSessionBar(true);
      status(feedback, execution.error ? execution.error + ' 已保留问题，可重新发送。' : '', execution.result === 'failed');
    }).then(() => input.focus());
  });
}

function renderTurnDetails(execution) {
  const body = $('#detail-body');
  const list = element('dl');
  const rows = [
    ['Agent', execution.agent], ['会话 ID', execution.sessionId], ['消息 ID', execution.messageId],
    ['执行 ID', execution.id], ['配置标识', execution.configId], ['模型', execution.model],
    ['执行时间', formatTime(execution.createdAt)],
    ['意图', execution.intent || '未识别'], ['节点路径', execution.path.join(' → ')],
    ['用户原问', execution.question], ['回答', execution.answer], ['耗时', execution.elapsedMs + ' ms'],
  ];
  if (execution.error) rows.push(['异常原因', execution.error]);
  for (const [key, value] of rows) list.append(element('dt', key), element('dd', value));
  body.replaceChildren(tag(execution.result), list);
  const hit = evidence(execution);
  if (hit) body.append(hit);
  const rag = ragDetails(execution);
  if (rag) body.append(rag);
}

function formatTime(value) {
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

async function logs() {
  const form = $('#log-filter');
  const rows = $('#log-rows');
  const feedback = $('#log-status');
  const dialog = $('#details');
  const turnList = $('#turn-list');
  const detailStatus = $('#detail-status');
  const older = $('#log-older');
  const prev = $('#log-prev');
  const next = $('#log-next');
  let filters = new URLSearchParams();
  let offset = 0;
  let nextOffset = null;
  let pageRequest = 0;
  let detailRequest = 0;
  let conversation;
  const agents = await api('/api/agents?scope=history');
  for (const { id, name, deleted } of agents) {
    form.elements.agentId.add(new Option(deleted ? name + '（已删除）' : name, id));
  }
  for (const input of form.elements) {
    if (input.name && params.has(input.name)) input.value = params.get(input.name);
  }
  const questionFilter = $('#log-question-filter');
  const exactQuestion = form.elements.question.value;
  questionFilter.hidden = !exactQuestion;
  if (exactQuestion) questionFilter.textContent = '筛选问题：' + exactQuestion;

  function currentFilters() {
    const entries = [...new FormData(form)].filter(([, value]) => value.trim());
    const display = new URLSearchParams(entries);
    return { display, query: withDateBounds(display) };
  }

  function selectTurn(execution, button) {
    for (const item of turnList.children) item.setAttribute('aria-pressed', String(item === button));
    renderTurnDetails(execution);
  }

  function renderTurns() {
    const { turns, focus, selected, nextBefore } = conversation;
    const entries = focus && !turns.some(({ id }) => id === focus.id) ? [focus, ...turns] : turns;
    turnList.replaceChildren();
    for (const turn of entries) {
      const button = element('button', '', 'log-turn');
      button.type = 'button';
      button.setAttribute('aria-pressed', String(turn.id === selected));
      button.append(element('strong', turn.question.slice(0, 120)), tag(turn.result), element('small', formatTime(turn.createdAt)));
      button.addEventListener('click', () => {
        conversation.selected = turn.id;
        selectTurn(turn, button);
      });
      turnList.append(button);
    }
    older.hidden = nextBefore === null;
    const selectedTurn = entries.find(({ id }) => id === selected);
    if (selectedTurn) renderTurnDetails(selectedTurn);
  }

  async function openConversation(sessionId, id) {
    const ticket = ++detailRequest;
    status(feedback, '正在读取会话…');
    try {
      const query = id ? '?id=' + encodeURIComponent(id) : '';
      const data = await api('/api/conversations/' + encodeURIComponent(sessionId) + query);
      if (ticket !== detailRequest) return;
      conversation = { sessionId, turns: data.turns, focus: data.focused, nextBefore: data.nextBefore,
        selected: data.focused?.id || data.turns.at(-1)?.id };
      $('#detail-session').textContent = '会话 ' + sessionId;
      $('#detail-body').replaceChildren();
      status(detailStatus, '');
      renderTurns();
      if (!dialog.open) dialog.showModal();
      status(feedback, '');
    } catch (cause) {
      if (ticket === detailRequest) status(feedback, cause.message, true);
    }
  }

  older.addEventListener('click', async () => {
    const previous = conversation;
    older.disabled = true;
    try {
      const page = await api('/api/conversations/' + encodeURIComponent(previous.sessionId) + '?before=' + previous.nextBefore);
      if (conversation !== previous) return;
      previous.turns.unshift(...page.turns);
      previous.nextBefore = page.nextBefore;
      renderTurns();
    } catch (cause) {
      status(detailStatus, cause.message, true);
    } finally {
      older.disabled = false;
    }
  });
  dialog.addEventListener('close', () => { detailRequest++; });

  async function refresh(pageOffset, open = false) {
    const requestId = ++pageRequest;
    status(feedback, '正在查询…');
    const query = new URLSearchParams(filters);
    query.set('offset', pageOffset);
    const { items, nextOffset: cursor } = await api('/api/conversations?' + query);
    if (requestId !== pageRequest) return;
    offset = pageOffset;
    nextOffset = cursor;
    rows.replaceChildren();
    for (const entry of items) {
      const row = element('tr');
      const summary = element('td');
      const question = entry.question.length > 140 ? entry.question.slice(0, 140) + '…' : entry.question;
      summary.append(element('span', question), element('small', entry.sessionId, 'log-session-id'));
      const result = element('td');
      result.append(tag(entry.result), element('small', entry.matchedCount + ' 轮匹配', 'log-session-id'));
      const actions = element('td');
      const details = element('button', '查看会话');
      details.type = 'button';
      details.addEventListener('click', () => void openConversation(entry.sessionId, entry.executionId));
      actions.append(details);
      row.append(summary, element('td', entry.agent), result, element('td', formatTime(entry.latestAt)), actions);
      rows.append(row);
    }
    $('#log-pagination').hidden = offset === 0 && nextOffset === null;
    $('#log-page').textContent = '第 ' + (offset / 30 + 1) + ' 页';
    prev.disabled = offset === 0;
    next.disabled = nextOffset === null;
    status(feedback, items.length ? '' : '没有符合条件的会话。可以修改筛选条件，或到试用页发起对话。');
    if (open && items.length) await openConversation(items[0].sessionId, items[0].executionId);
  }

  async function loadFilters(initial) {
    const { display, query } = currentFilters();
    if (initial && params.has('id')) query.set('id', params.get('id'));
    filters = query;
    if (!initial) history.replaceState(null, '', display.size ? '/logs?' + display : '/logs');
    await refresh(0, initial && (params.has('id') || params.has('sessionId')));
  }

  const runQuery = (operation) => void operation().catch((cause) => status(feedback, cause.message, true));
  prev.addEventListener('click', () => runQuery(() => refresh(Math.max(0, offset - 30))));
  next.addEventListener('click', () => {
    if (nextOffset !== null) runQuery(() => refresh(nextOffset));
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    runQuery(() => loadFilters(false));
  });
  await loadFilters(true);
}

const init = {
  model, trial, logs,
  qa: () => qaPage({ api, element, status }),
  agents: () => agentPage({ api, element, status }),
  rag: () => ragPage({ api, element, status }),
  dashboard: () => dashboardPage({ api, element, status, formatTime }),
  users: () => usersPage({ api, element, status, formatTime, user }),
};
init[view]().catch((cause) => {
  const feedback = document.querySelector('main .status') || element('p', '', 'status');
  if (!feedback.isConnected) $('#main').append(feedback);
  status(feedback, cause.message, true);
});
