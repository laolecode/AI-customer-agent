import { mountAgentCanvas } from './agent-canvas.js';
import { contextWindows, defaultContext } from './context-settings.js';

const fallbackLabel = '兜底回复';

export async function agentPage({ api, element, status }) {
  const $ = (selector) => document.querySelector(selector);
  const fields = $('#agent-fields');
  const feedback = $('#agent-status');
  const picker = $('#agent-list');
  const lastAgentKey = 'zhida-agent-editor-selection';
  const trial = $('#agent-trial');
  const save = $('#agent-save');
  const deleteAgent = $('#agent-delete');
  const deleteDialog = $('#agent-delete-dialog');
  const run = $('#agent-run');
  const debug = $('#agent-debug');
  const debugForm = $('#agent-debug-form');
  let debugSessionId;
  let [agents, scenes, libraries] = await Promise.all([api('/api/agents'), api('/api/qa'), api('/api/rag')]);
  let draft;
  let selected = 'start';
  const qaOptions = scenes.flatMap((scene) => scene.intents.map((intent) =>
    [intent.id, scene.name + ' / ' + intent.name]));
  const ragOptions = libraries.map(({ id, name }) => [id, name]);
  function targets() {
    const choices = draft.nodes.map((node) => [node.id, node.name || '未命名节点']);
    if (draft.classifierEnabled !== false) choices.push(['classifier', '意图分类（内置）']);
    return [...choices, ['fallback', fallbackLabel]];
  }
  const canvas = mountAgentCanvas({
    element, choose, deleteNode,
    changeTarget(field, target) {
      if (field === 'entry' || field === 'defaultTarget') draft[field] = target;
      else {
        const [nodeId, output] = field.split(':');
        if (!output) draft.routes.find(({ id }) => id === field).target = target;
        else {
          const node = draft.nodes.find(({ id }) => id === nodeId);
          if (output === 'next' || output === 'defaultTarget') node[output] = target;
          else node.routes.find(({ id }) => id === output).target = target;
        }
      }
      render();
      status(feedback, '连接已修改，保存后生效。');
    },
  });

  function button(label, action, className) {
    const node = element('button', label, className);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  }

  function choose(section) {
    selected = section;
    render();
  }

  function renderGraph() {
    canvas.render(draft, selected, {
      qaName: (id) => qaOptions.find(([key]) => key === id)?.[1],
      ragName: (id) => ragOptions.find(([key]) => key === id)?.[1],
    });
  }

  function field(path, label, value, onInput, options = {}) {
    const wrapper = element('label', label);
    const control = element(options.choices ? 'select' : options.multiline ? 'textarea' : 'input');
    if (options.choices) {
      if (!options.requiredChoice) control.add(new Option('请选择', ''));
      for (const [id, name] of options.choices) control.add(new Option(name, id));
      if (value && !options.choices.some(([id]) => id === value)) {
        control.add(new Option('已失效，请重新选择', value));
      }
    } else {
      control.maxLength = options.max || 100;
    }
    control.value = value ?? '';
    control.dataset.field = path;
    control.disabled = Boolean(options.disabled);
    control.addEventListener(options.choices ? 'change' : 'input', () => {
      onInput(control.value);
      control.removeAttribute('aria-invalid');
      status(feedback, '');
    });
    wrapper.append(control);
    return wrapper;
  }

  function configField(path, label, options) {
    return field(path, label, draft[path], (value) => {
      draft[path] = value;
      renderGraph();
    }, options);
  }

  function renderFields() {
    fields.replaceChildren();
    const title = $('#agent-section');
    const index = draft.nodes.findIndex(({ id }) => id === selected);
    const node = draft.nodes[index];
    const builtInClassifier = selected === 'classifier' && draft.classifierEnabled !== false;
    $('#agent-delete-node').hidden = !node && !builtInClassifier;
    $('#agent-context').setAttribute('aria-pressed', String(selected === null));
    if (selected === null) {
      title.textContent = '会话上下文';
      fields.append(
        field('context.recentTurns', '保留原文的轮数', String(draft.context.recentTurns),
          (value) => { draft.context.recentTurns = Number(value); },
          { choices: contextWindows.map((n) => [String(n), '最近 ' + n + ' 轮']), requiredChoice: true }),
        element('p', '每轮包含一次提问和回复。更早的问答会按下方提示词合并为摘要，和最近的原文一起交给模型。', 'status'),
        field('context.prompt', '上下文压缩提示词', draft.context.prompt,
          (value) => { draft.context.prompt = value; }, { multiline: true, max: 4000 }),
        element('p', '保存 Agent 后，新会话使用这组设置。', 'status'),
      );
      return;
    }
    if (selected === 'start') {
      title.textContent = '开始';
      fields.append(
        configField('name', 'Agent 名称'),
        configField('entry', '入口去向', { choices: targets() }),
        element('p', '使用工作台的统一模型配置。', 'status'),
      );
      return;
    }

    const path = 'nodes.' + index;
    if (builtInClassifier || node?.type === 'classifier') {
      const config = node || draft;
      const prefix = node ? path + '.' : '';
      const promptKey = node ? 'prompt' : 'classifierPrompt';
      title.textContent = node?.name || '意图分类';
      if (node) fields.append(nodeName(node, path, title));
      fields.append(field(prefix + promptKey, '分类提示词', config[promptKey],
        (value) => { config[promptKey] = value; }, { multiline: true, max: 4000 }));
      config.routes.forEach((route, index) => {
        const group = element('details', '', 'agent-route');
        const heading = element('summary', route.name || '新意图分支');
        const routePath = prefix + 'routes.' + index;
        group.append(
          heading,
          field(routePath + '.name', '意图名称', route.name, (name) => {
            route.name = name;
            heading.textContent = name || '新意图分支';
            renderGraph();
          }),
          field(routePath + '.description', '意图说明', route.description, (description) => {
            route.description = description;
          }, { max: 1000 }),
          field(routePath + '.target', '分支目标', route.target, (target) => {
            route.target = target;
            renderGraph();
          }, { choices: targets().filter(([id]) => id !== selected) }),
          button('移除分支', () => {
            config.routes.splice(index, 1);
            render();
          }),
        );
        fields.append(group);
      });
      const add = button('添加意图分支', () => {
        config.routes.push({ id: crypto.randomUUID(), name: '', description: '', target: '' });
        render();
        const input = fields.querySelector('[data-field="' + prefix + 'routes.' + (config.routes.length - 1) + '.name"]');
        input.closest('details').open = true;
        input.focus();
      }, 'agent-add-route');
      add.dataset.field = prefix + 'routes';
      add.disabled = config.routes.length >= 24;
      fields.append(add, field(prefix + 'defaultTarget', '默认去向', config.defaultTarget, (value) => {
        config.defaultTarget = value;
        renderGraph();
      }, { choices: targets().filter(([id]) => id !== selected) }));
      return;
    }

    if (selected === 'fallback') {
      title.textContent = fallbackLabel;
      fields.append(configField('fallback', '兜底话术', { multiline: true, max: 4000 }));
      return;
    }

    title.textContent = node.name || '新节点';
    fields.append(nodeName(node, path, title));
    if (node.type === 'reply') {
      fields.append(field(path + '.reply', '回复话术', node.reply, (value) => { node.reply = value; }, { multiline: true, max: 4000 }));
    } else {
      fields.append(field(path + '.prompt', '节点提示词', node.prompt, (value) => { node.prompt = value; }, { multiline: true, max: 4000 }));
      if (node.type === 'prompt') fields.append(element('p', '用提示词处理用户问题，再把处理后的文本交给下游节点。', 'status'));
      if (node.type !== 'prompt') fields.append(
        field(path + '.qaIntentId', 'QA 二层意图', node.qaIntentId, (id) => { node.qaIntentId = id; renderGraph(); }, { choices: qaOptions }),
        field(path + '.ragLibraryId', 'RAG 知识库', node.ragLibraryId, (id) => { node.ragLibraryId = id; renderGraph(); }, { choices: ragOptions }),
      );
      fields.append(field(path + '.next', node.type === 'prompt' ? '处理后去向' : '知识未命中去向',
        node.next ?? 'fallback', (id) => { node.next = id; renderGraph(); },
        { choices: targets().filter(([id]) => id !== selected) }));
    }
  }

  function nodeName(node, path, title) {
    return field(path + '.name', '节点名称', node.name, (value) => {
      node.name = value;
      title.textContent = value || '新节点';
      renderGraph();
    });
  }

  function deleteNode(id) {
    if (workspace.getAttribute('aria-busy') === 'true') return;
    const builtInClassifier = id === 'classifier' && draft.classifierEnabled !== false;
    const node = draft.nodes.find((item) => item.id === id);
    if (!builtInClassifier && !node) return;
    const name = builtInClassifier ? '意图分类（内置）' : node.name || '未命名节点';
    const branchNotice = builtInClassifier || node.type === 'classifier' ? '该节点的意图分支也会删除。' : '';
    if (!window.confirm('删除节点「' + name + '」？\n' + branchNotice + '指向它的连线将改接到「兜底回复」。点击「保存 Agent」后生效。')) return;
    if (builtInClassifier) {
      draft.classifierEnabled = false;
      draft.classifierPrompt = '';
      draft.routes = [];
      draft.defaultTarget = 'fallback';
    } else {
      draft.nodes = draft.nodes.filter((item) => item.id !== id);
    }
    for (const item of [draft, ...draft.nodes]) {
      for (const route of item.routes || []) if (route.target === id) route.target = 'fallback';
      for (const key of ['entry', 'defaultTarget', 'next']) if (item[key] === id) item[key] = 'fallback';
    }
    choose('start');
    fields.querySelector('[data-field="entry"]').focus();
    status(feedback, '已从草稿删除「' + name + '」，点击「保存 Agent」后生效。');
  }

  function render() {
    renderGraph();
    renderFields();
    syncActions();
  }

  function syncActions() {
    deleteAgent.hidden = !draft.id;
    trial.hidden = !draft.id;
    run.disabled = !draft.id;
    if (draft.id) trial.href = '/trial?agent=' + encodeURIComponent(draft.id) + '&new=1';
    for (const button of document.querySelectorAll('[data-add-node]')) button.disabled = draft.nodes.length >= 24;
  }

  function fillPicker() {
    picker.replaceChildren(new Option('新建 Agent', ''));
    for (const { id, name } of agents) picker.add(new Option(name, id));
    picker.value = draft.id || '';
    const url = new URL(location.href);
    if (draft.id) {
      url.searchParams.set('agent', draft.id);
      sessionStorage.setItem(lastAgentKey, draft.id);
    }
    else url.searchParams.delete('agent');
    history.replaceState(null, '', url);
  }

  function create() {
    canvas.reset();
    draft = {
      context: { ...defaultContext },
      name: '', entry: 'classifier', classifierPrompt: '', routes: [], nodes: [],
      defaultTarget: 'fallback', fallback: '暂时没有找到可以确认的答案。请补充问题的具体情况。',
    };
    fillPicker();
    choose('start');
    canvas.fit();
    status(feedback, '');
  }

  async function load(id) {
    draft = await api('/api/agents/' + encodeURIComponent(id));
    draft.context ??= { ...defaultContext };
    canvas.reset(draft.layout);
    fillPicker();
    choose('start');
    canvas.fit();
    status(feedback, '');
  }

  function showError(cause) {
    if (cause.field) {
      const [part, index] = cause.field.split('.');
      if (part === 'context') choose(null);
      else if (part === 'nodes' && index !== undefined) choose(draft.nodes[Number(index)].id);
      else if (draft.classifierEnabled !== false && ['routes', 'classifierPrompt', 'defaultTarget'].includes(part)) choose('classifier');
      else if (part === 'fallback') choose('fallback');
      else choose('start');
      const control = [...fields.querySelectorAll('[data-field]')].find((input) => input.dataset.field === cause.field);
      const group = control?.closest('details');
      if (group) group.open = true;
      control?.setAttribute('aria-invalid', 'true');
      control?.focus();
    }
    status(feedback, cause.message, true);
  }

  function addNode(type) {
    const names = { prompt: '提示词处理', classifier: '意图分类', answer: '知识问答', reply: '固定回复' };
    const id = crypto.randomUUID();
    const node = { id, name: names[type], type, prompt: '' };
    if (type === 'answer') Object.assign(node, { qaIntentId: '', ragLibraryId: '', next: 'fallback' });
    if (type === 'prompt') node.next = 'fallback';
    if (type === 'reply') node.reply = '';
    if (type === 'classifier') Object.assign(node, { routes: [], defaultTarget: 'fallback' });
    draft.nodes.push(node);
    $('.agent-palette').open = false;
    choose(id);
    fields.querySelector('textarea')?.focus();
  }

  const workspace = $('.agent-editor');
  function act(operation, pendingMessage) {
    const controls = [...document.querySelectorAll('#main input, #main select, #main textarea, #main button')]
      .filter((control) => !control.disabled);
    controls.forEach((control) => { control.disabled = true; });
    workspace.setAttribute('aria-busy', 'true');
    status(feedback, pendingMessage);
    return operation().catch(showError).finally(() => {
      controls.forEach((control) => { control.disabled = false; });
      workspace.removeAttribute('aria-busy');
      syncActions();
    });
  }

  picker.addEventListener('change', () => {
    if (picker.value) act(() => load(picker.value), '正在读取配置…');
    else create();
  });
  $('#agent-new').addEventListener('click', create);
  deleteAgent.addEventListener('click', () => {
    if (!draft.id) return;
    const saved = agents.find(({ id }) => id === draft.id);
    $('#agent-delete-message').textContent = '确定删除「' + (saved?.name || draft.name) + '」吗？删除立即生效，已有会话将停止接收新问题。历史日志和关联知识库会保留。';
    deleteDialog.showModal();
  });
  $('#agent-delete-cancel').addEventListener('click', () => deleteDialog.close());
  $('#agent-delete-confirm').addEventListener('click', () => {
    const { id, version } = draft;
    deleteDialog.close();
    act(async () => {
      try {
        await api('/api/agents/' + encodeURIComponent(id), { version }, 'DELETE');
      } catch (cause) {
        if (cause.status !== 404) throw cause;
      }
      agents = agents.filter((item) => item.id !== id);
      if (sessionStorage.getItem(lastAgentKey) === id) sessionStorage.removeItem(lastAgentKey);
      create();
      agents = await api('/api/agents');
      fillPicker();
      if (agents.length) await load(agents.at(-1).id);
      status(feedback, 'Agent 已删除。');
    }, '正在删除 Agent…').then(() => {
      if (draft.id !== id) picker.focus();
    });
  });
  $('#agent-context').addEventListener('click', () => choose(null));
  $('#agent-delete-node').addEventListener('click', () => deleteNode(selected));
  for (const button of document.querySelectorAll('[data-add-node]')) {
    button.addEventListener('click', () => addNode(button.dataset.addNode));
  }
  save.addEventListener('click', () => act(async () => {
    const config = { ...draft, layout: canvas.layout() };
    draft = draft.id
      ? await api('/api/agents/' + encodeURIComponent(draft.id), config, 'PATCH')
      : await api('/api/agents', config);
    agents = await api('/api/agents');
    fillPicker();
    render();
    status(feedback, '已保存。新试用会话将使用此配置。');
  }, '正在保存配置…'));

  run.addEventListener('click', () => {
    debugSessionId = null;
    debugForm.reset();
    $('#agent-debug-result').replaceChildren();
    status($('#agent-debug-status'), '');
    debug.showModal();
  });
  debug.addEventListener('cancel', (event) => {
    if (debugForm.elements.question.disabled) event.preventDefault();
  });
  debugForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const question = debugForm.elements.question.value.trim();
    if (!question) return;
    const controls = [...debug.querySelectorAll('button,input')];
    const feedback = $('#agent-debug-status');
    const result = $('#agent-debug-result');
    result.replaceChildren();
    controls.forEach((control) => { control.disabled = true; });
    status(feedback, '工作流执行中…');
    try {
      const agentId = draft.id;
      if (!debugSessionId) debugSessionId = (await api('/api/sessions', { agentId })).id;
      const turn = await api('/api/turns', { agentId, sessionId: debugSessionId, question });
      const steps = element('ol', '', 'agent-debug-path');
      for (const step of turn.path) steps.append(element('li', step));
      const log = element('a', '查看执行日志', 'button');
      log.href = '/logs?id=' + encodeURIComponent(turn.id);
      result.append(element('h3', '执行路径'), steps, element('h3', '回复'), element('p', turn.answer), log);
      status(feedback, turn.error || '执行完成，耗时 ' + turn.elapsedMs + ' ms。', turn.result === 'failed');
    } catch (cause) {
      status(feedback, cause.message, true);
    } finally {
      controls.forEach((control) => { control.disabled = false; });
    }
  });

  const requestedId = new URLSearchParams(location.search).get('agent');
  const lastId = sessionStorage.getItem(lastAgentKey);
  if (requestedId && !agents.some(({ id }) => id === requestedId)) {
    create();
    status(feedback, '这个 Agent 已删除或不存在。你可以选择其他 Agent，或新建一个。');
  } else if (agents.length) await load((agents.find(({ id }) => id === requestedId)
    ?? agents.find(({ id }) => id === lastId) ?? agents.at(-1)).id);
  else create();
}
