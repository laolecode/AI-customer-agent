const strategies = { paragraph: '段落 / 标题切片', length: '长度 / 重叠切片', semantic: 'AI 语义切片' };
const states = { queued: '待处理', processing: '索引构建中', ready: '可检索', failed: '处理失败' };

export async function ragPage({ api, element, status }) {
  const $ = (selector) => document.querySelector(selector);
  const tree = $('#rag-libraries');
  const actions = $('#rag-actions');
  const settings = $('#rag-config');
  const rows = $('#rag-rows');
  const feedback = $('#rag-status');
  const dialog = $('#rag-dialog');
  const form = $('#rag-form');
  const fields = $('#rag-fields');
  const result = $('#rag-result');
  const submit = $('#rag-submit');
  const dialogStatus = $('#rag-dialog-status');
  let libraries = [];
  let selected;
  let poll;
  let loadId = 0;

  const libraryPath = (id) => '/api/rag/libraries/' + encodeURIComponent(id);
  const docPath = (id) => '/api/rag/documents/' + encodeURIComponent(id);

  function button(label, action, className) {
    const node = element('button', label, className);
    node.type = 'button';
    node.addEventListener('click', async () => {
      try {
        await action();
      } catch (cause) {
        status(dialog.open ? dialogStatus : feedback, cause.message, true);
      }
    });
    return node;
  }

  function input(label, name, value, options = {}) {
    const item = element('label', label);
    const control = element(options.choices ? 'select' : 'input');
    control.name = name;
    control.required = true;
    if (options.choices) {
      for (const [id, title] of Object.entries(options.choices)) control.add(new Option(title, id));
    } else {
      control.type = options.type || 'text';
      if (options.maxLength) control.maxLength = options.maxLength;
      if (options.min !== undefined) control.min = options.min;
      if (options.max !== undefined) control.max = options.max;
      if (options.step) control.step = options.step;
      if (options.accept) control.accept = options.accept;
    }
    if (value !== undefined) control.value = value;
    item.append(control);
    return item;
  }

  function open(title, label, children, action, danger = false) {
    $('#rag-dialog-title').textContent = title;
    fields.replaceChildren(...children);
    result.replaceChildren();
    status(dialogStatus, '');
    submit.textContent = label;
    submit.className = danger ? 'qa-danger' : 'primary';
    submit.hidden = !action;
    submit.disabled = false;
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (!action) return;
      const content = Object.fromEntries(new FormData(form));
      const controls = [...dialog.querySelectorAll('button,input,select')].filter((item) => !item.disabled);
      controls.forEach((item) => { item.disabled = true; });
      status(dialogStatus, '处理中…');
      try {
        await action(content);
        status(dialogStatus, '');
      } catch (cause) {
        status(dialogStatus, cause.message, true);
      } finally {
        controls.forEach((item) => { item.disabled = false; });
      }
    };
    if (!dialog.open) dialog.showModal();
  }

  function sliceFields(config) {
    const strategy = input('切片策略', 'strategy', config.strategy, { choices: strategies });
    const size = input('切片长度（字符）', 'size', config.size, { type: 'number', min: 80, max: 1500 });
    const overlap = input('长度切片的重叠字符数', 'overlap', config.overlap, { type: 'number', min: 0, max: 500 });
    const hint = element('p', '模型按内容边界分段，过长的片段由系统自动处理。', 'status');
    const select = strategy.querySelector('select');
    function update() {
      const semantic = select.value === 'semantic';
      for (const field of [size, overlap]) {
        field.hidden = semantic;
        field.querySelector('input').disabled = semantic;
      }
      hint.hidden = !semantic;
    }
    select.addEventListener('change', update);
    update();
    return [strategy, size, overlap, hint];
  }

  function configInput(raw) {
    if (raw.strategy === 'semantic') return { strategy: raw.strategy };
    return { strategy: raw.strategy, size: Number(raw.size), overlap: Number(raw.overlap) };
  }

  function createLibrary() {
    open('新建知识库', '创建', [input('知识库名称', 'name', '', { maxLength: 100 })], async ({ name }) => {
      const saved = await api('/api/rag', { name });
      selected = saved.id;
      await refresh();
      dialog.close();
    });
  }

  function editLibrary(library) {
    const items = [
      input('知识库名称', 'name', library.name, { maxLength: 100 }),
      ...sliceFields(library),
      input('召回条数 Top K', 'topK', library.topK, { type: 'number', min: 1, max: 12 }),
      input('相关度阈值', 'threshold', library.threshold, { type: 'number', min: 0, max: 1, step: 'any' }),
      element('p', '上传新文档时可沿用或单独调整默认切片设置。', 'status'),
      button('删除知识库', () => confirmLibraryDelete(library), 'qa-danger'),
    ];
    open('检索与切片配置', '保存', items, async (raw) => {
      const payload = { ...configInput(raw), name: raw.name, topK: Number(raw.topK), threshold: Number(raw.threshold) };
      const saved = await api(libraryPath(library.id), payload, 'PATCH');
      selected = saved.id;
      await refresh();
      dialog.close();
    });
  }

  async function confirmLibraryDelete(library) {
    const path = libraryPath(library.id);
    const { documentCount, bindings } = await api(path + '/impact');
    const items = [element('p', '删除「' + library.name + '」将一并删除其 ' + documentCount + ' 个文档和索引。')];
    if (bindings.length) {
      items.push(element('p', '以下 Agent 节点仍绑定此知识库，解除绑定后方可删除。', 'status'));
      const list = element('ul');
      for (const { agent, node } of bindings) list.append(element('li', agent + ' / ' + node));
      items.push(list);
    }
    open('删除知识库', '确认删除', items, bindings.length ? null : async () => {
      await api(path, undefined, 'DELETE');
      await refresh();
      dialog.close();
    }, true);
  }

  function upload(library, document) {
    const file = input('文档（10 MB 以内）', 'file', undefined, {
      type: 'file', accept: '.pdf,.docx,.txt,.md,.markdown',
    });
    const config = document || library;
    const options = element('details', '', 'rag-upload-options');
    options.append(element('summary', '切片设置（当前：' + strategies[config.strategy] + '）'), ...sliceFields(config));
    options.querySelector('[name="strategy"]').addEventListener('change', (event) => {
      options.firstElementChild.textContent = '切片设置（当前：' + strategies[event.target.value] + '）';
    });
    open(document ? '替换文档' : '上传文档', document ? '上传并重建' : '上传并构建索引', [file, options], async (data) => {
      const { file } = data;
      if (!file.size || file.size > 10 * 1024 * 1024) throw Error('请选择 10 MB 以内且非空的文档。');
      const query = new URLSearchParams({ name: file.name, ...configInput(data) });
      if (document) query.set('replace', document.id);
      const response = await fetch(libraryPath(library.id) + '/documents?' + query, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Zhida-Request': '1' }, body: file,
      });
      const responseData = await response.json();
      if (!response.ok) throw Error(responseData.error || '上传失败。');
      dialog.close();
      await refreshDocuments();
    });
  }

  function rebuild(document) {
    open('重建索引', '提交重建', [
      ...sliceFields(document),
      element('p', '新索引构建成功后替换当前索引。', 'status'),
    ], async (data) => {
      await api(docPath(document.id) + '/rebuild', configInput(data));
      dialog.close();
      await refreshDocuments();
    });
  }

  function manage(library, document) {
    const buttons = element('div', '', 'actions');
    buttons.append(
      button('替换文件', () => upload(library, document)),
      button(document.state === 'failed' ? '重试或调整切片' : '重建索引', () => rebuild(document)),
      button('删除文档', () => open('删除文档', '确认删除', [
        element('p', '删除「' + document.name + '」后，新请求将不再召回它。'),
      ], async () => {
        await api(docPath(document.id), undefined, 'DELETE');
        dialog.close();
        await refreshDocuments();
      }, true), 'qa-danger'),
    );
    const content = [element('p', strategies[document.strategy] + ' · ' + states[document.state], 'status')];
    if (document.error) content.push(element('p', document.error, 'evidence'));
    content.push(buttons);
    open(document.name, '', content, null);
  }

  function chunkCard(chunk, title) {
    const card = element('div', '', 'rag-chunk');
    const heading = element('strong', title);
    card.append(heading, element('p', chunk.source + ' · ' + chunk.location, 'status'), element('p', chunk.text, 'evidence'));
    return card;
  }

  async function preview(document, offset = 0) {
    const chunks = await api(docPath(document.id) + '/preview?offset=' + offset);
    const options = element('div', '', 'actions');
    if (offset) options.append(button('上一页', () => preview(document, Math.max(0, offset - 100))));
    if (offset + chunks.length < document.chunkCount) options.append(button('下一页', () => preview(document, offset + 100)));
    const contents = chunks.map((chunk) => chunkCard(chunk, '切片 ' + chunk.position));
    if (!contents.length) contents.push(element('p', '没有可预览的切片。', 'status'));
    open('预览切片 · ' + document.name, '', [...contents, options], null);
  }

  function test(library) {
    open('检索测试 · ' + library.name, '测试召回', [
      input('检索问题', 'question', undefined, { maxLength: 2000 }),
      element('p', 'Top K ' + library.topK + ' · 相关度阈值 ' + library.threshold, 'status'),
    ], async (data) => {
      result.replaceChildren();
      const chunks = await api(libraryPath(library.id) + '/test', data);
      if (!chunks.length) result.append(element('p', '没有达到阈值的片段。', 'evidence'));
      for (const [index, chunk] of chunks.entries()) {
        result.append(chunkCard(chunk, '#' + (index + 1) + ' · 相关度 ' + chunk.score.toFixed(3)));
      }
    });
  }

  function current() {
    return libraries.find(({ id }) => id === selected);
  }

  function renderWorkspace() {
    tree.replaceChildren();
    const library = current();
    for (const item of libraries) {
      const choice = button(item.name, async () => {
        selected = item.id;
        renderWorkspace();
        await refreshDocuments();
      }, 'qa-scene');
      choice.setAttribute('aria-pressed', String(item.id === selected));
      tree.append(choice);
    }
    $('#rag-name').textContent = library?.name || '全部知识库';
    settings.replaceChildren();
    settings.hidden = !library;
    actions.replaceChildren();
    rows.replaceChildren();
    $('#rag-table').hidden = true;
    status(feedback, library ? '正在读取文档…' : '新建知识库后即可上传和检索文档。');
    if (!library) return;
    actions.append(button('检索测试', () => test(library)), button('上传文档', () => upload(library), 'primary'));
    settings.append(element('span', strategies[library.strategy], 'tag'), element('span', 'Top K ' + library.topK, 'tag'),
      element('span', '阈值 ' + library.threshold, 'tag'), button('检索与切片配置', () => editLibrary(library)));
  }

  async function refreshDocuments() {
    clearTimeout(poll);
    const ticket = ++loadId;
    const library = current();
    if (!library) return;
    const docs = await api(libraryPath(library.id) + '/documents');
    if (ticket !== loadId) return;
    rows.replaceChildren();
    for (const doc of docs) {
      const row = element('tr');
      const state = element('td');
      state.append(element('span', states[doc.state], 'tag ' + (doc.state === 'failed' ? 'failed' : doc.state === 'ready' ? 'qa' : '')));
      if (doc.state !== 'ready' && doc.activeVersion) state.append(element('p', '上一版仍可检索', 'status'));
      const controls = element('td', '', 'rag-row-actions');
      if (doc.chunkCount) controls.append(button('预览切片', () => preview(doc)));
      controls.append(button('管理', () => manage(library, doc)));
      row.append(element('td', doc.name), state, element('td', String(doc.chunkCount)),
        element('td', new Date(doc.updatedAt).toLocaleString('zh-CN', { hour12: false })), controls);
      rows.append(row);
    }
    $('#rag-table').hidden = !docs.length;
    status(feedback, docs.length ? '' : '上传一份文档开始。');
    if (docs.some(({ state }) => state === 'queued' || state === 'processing')) {
      poll = setTimeout(() => void refreshDocuments().catch((cause) => status(feedback, cause.message, true)), 1200);
    }
  }

  async function refresh() {
    libraries = await api('/api/rag');
    if (!current()) selected = libraries[0]?.id;
    renderWorkspace();
    await refreshDocuments();
  }

  $('#rag-new-library').addEventListener('click', createLibrary);
  await refresh();
}
