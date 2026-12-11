const titles = { scenes: '场景', intents: '意图', entries: '问答' };

export async function qaPage({ api, element, status }) {
  const $ = (selector) => document.querySelector(selector);
  const tree = $('#qa-tree');
  const rows = $('#qa-rows');
  const actions = $('#qa-actions');
  const feedback = $('#qa-status');
  const dialog = $('#qa-dialog');
  const form = $('#qa-form');
  const fields = $('#qa-fields');
  const submit = $('#qa-submit');
  const dialogStatus = $('#qa-dialog-status');
  const testResult = $('#qa-test-result');
  let scenes = [];
  let sceneId;
  let intentId;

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

  function render() {
    const scene = scenes.find(({ id }) => id === sceneId) || scenes[0];
    const intent = scene?.intents.find(({ id }) => id === intentId) || scene?.intents[0];
    sceneId = scene?.id;
    intentId = intent?.id;

    tree.replaceChildren();
    for (const item of scenes) {
      const sceneButton = button(item.name, () => {
        sceneId = item.id;
        intentId = undefined;
        render();
      }, 'qa-scene');
      sceneButton.setAttribute('aria-expanded', String(item.id === sceneId));
      tree.append(sceneButton);
      if (item.id !== sceneId) continue;
      for (const child of item.intents) {
        const childButton = button(child.name, () => {
          intentId = child.id;
          render();
        }, 'qa-intent');
        childButton.append(element('span', String(child.entries.length), 'qa-count'));
        childButton.setAttribute('aria-pressed', String(child.id === intentId));
        tree.append(childButton);
      }
    }
    $('#qa-path').textContent = intent ? scene.name + ' / ' + intent.name : scene?.name || '全部场景';
    actions.replaceChildren();
    if (scene) actions.append(
      button('管理场景', () => edit('scenes', scene)),
      button('新建意图', () => edit('intents')),
    );
    if (intent) actions.append(
      button('管理意图', () => edit('intents', intent)),
      button('命中测试', test),
      button('导入 Excel', () => importWorkbook(intent)),
      button('新增问答', () => edit('entries'), 'primary'),
    );

    rows.replaceChildren();
    for (const entry of intent?.entries || []) {
      const row = element('tr');
      const operations = element('td');
      operations.append(button('编辑', () => edit('entries', entry)));
      const variants = element('td');
      if (entry.variants.length) {
        const list = element('ol', '', 'qa-variants');
        for (const question of entry.variants) list.append(element('li', question));
        variants.append(list);
      } else variants.textContent = '—';
      row.append(
        element('td', entry.question),
        variants,
        element('td', entry.answer),
        operations,
      );
      rows.append(row);
    }
    $('#qa-table').hidden = !rows.children.length;
    const empty = !scene ? '还没有场景。请新建场景。'
      : !intent ? '当前场景还没有意图。请新建意图。'
      : '当前意图还没有问答条目。';
    status(feedback, rows.children.length ? '' : empty);
  }

  async function reload() {
    scenes = await api('/api/qa');
    render();
  }

  function input({ label, name, value = '', max, multiline = false, required = true }) {
    const field = element('label', label);
    const control = element(multiline ? 'textarea' : 'input');
    control.name = name;
    control.maxLength = max;
    control.value = value;
    control.required = required;
    field.append(control);
    return field;
  }

  function open(title, label, children, action, options = {}) {
    $('#qa-dialog-title').textContent = title;
    fields.replaceChildren(...children);
    testResult.replaceChildren();
    status(dialogStatus, '');
    submit.textContent = label;
    submit.className = options.danger ? 'qa-danger' : 'primary';
    submit.hidden = !action;
    submit.disabled = false;
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (!action) return;
      const controls = [...dialog.querySelectorAll('button')];
      controls.forEach((control) => { control.disabled = true; });
      status(dialogStatus, options.pending || '处理中…');
      try {
        await action(Object.fromEntries(new FormData(form)));
        status(dialogStatus, '');
      } catch (cause) {
        status(dialogStatus, cause.message, true);
      } finally {
        controls.forEach((control) => { control.disabled = false; });
      }
    };
    if (!dialog.open) dialog.showModal();
  }

  function edit(level, item) {
    const children = level === 'entries' ? [
      input({ label: '标准问题', name: 'question', value: item?.question, max: 2000 }),
      input({ label: '扩展问（每行一条，最多 20 条）', name: 'variants',
        value: item?.variants.join('\n'), max: 10019, multiline: true, required: false }),
      input({ label: '标准答案', name: 'answer', value: item?.answer, max: 4000, multiline: true }),
    ] : [input({ label: titles[level] + '名称', name: 'name', value: item?.name, max: 100 })];
    const parent = { sceneId, intentId };
    const path = '/api/qa/' + level + (item ? '/' + item.id : '');
    if (item) children.push(button('删除' + titles[level], () => confirmDelete(level, item), 'qa-danger'));
    open((item ? '编辑' : '新建') + titles[level], '保存', children, async (data) => {
      if (level === 'entries') data.variants = data.variants.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const { id } = await api(path, { ...data, ...parent }, item ? 'PATCH' : 'POST');
      if (level === 'scenes') sceneId = id;
      if (level === 'intents') intentId = id;
      await reload();
      dialog.close();
    });
  }

  function importWorkbook(intent) {
    const label = element('label', 'Excel 文件（.xlsx）');
    const fileInput = element('input');
    fileInput.type = 'file';
    fileInput.name = 'file';
    fileInput.accept = '.xlsx';
    fileInput.required = true;
    label.append(fileInput);
    const template = element('a', '下载 Excel 模板');
    template.href = '/qa-template.xlsx';
    template.download = 'QA知识库导入模板.xlsx';
    open('导入 Excel', '开始导入', [
      element('p', '导入到「' + $('#qa-path').textContent + '」。'),
      element('p', '在「QA导入」工作表从第 6 行开始填写。每行一组问答，每条扩展问各占一列，空列可以留白。', 'status'),
      template, label,
    ], async ({ file }) => {
      if (!file?.size || !/\.xlsx$/i.test(file.name) || file.size > 5 * 1024 * 1024) {
        throw Error('请选择 5 MB 以内的 .xlsx 文件。');
      }
      const response = await fetch('/api/qa/import?' + new URLSearchParams({ intentId: intent.id }), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Zhida-Request': '1' }, body: file,
      });
      const data = await response.json();
      if (!response.ok) throw Error(data.error || '导入失败。');
      await reload();
      dialog.close();
      status(feedback, '已导入 ' + data.imported + ' 条，跳过 ' + data.skipped + ' 条重复问答。');
    }, { pending: '正在校验并导入问答…' });
  }

  async function confirmDelete(level, item) {
    const path = '/api/qa/' + level + '/' + item.id;
    const impact = await api(path + '/impact');
    const children = [element('p', '即将删除「' + (item.name || item.question) + '」。')];
    if (level !== 'entries') {
      const summary = level === 'scenes' ? impact.intentCount + ' 个意图、' : '';
      children.push(element('p', '包含 ' + summary + impact.entryCount + ' 条问答，删除时一并移除。', 'status'));
    }
    if (impact.bindings.length) {
      children.push(element('p', '以下 Agent 节点仍引用该内容，当前无法删除。', 'status'));
      const bindings = element('ul');
      for (const { agent, node, intent } of impact.bindings) {
        bindings.append(element('li', agent + ' / ' + node + ' / ' + intent));
      }
      children.push(bindings);
    }
    children.push(button('返回编辑', () => edit(level, item)));
    const remove = impact.bindings.length ? null : async () => {
      await api(path, undefined, 'DELETE');
      await reload();
      dialog.close();
    };
    open('删除' + titles[level], '确认删除', children, remove, { danger: true });
  }

  function test() {
    const selectedIntent = intentId;
    const question = input({ label: '测试问题', name: 'question', max: 2000 });
    open('QA 命中测试', '测试匹配', [question], async (data) => {
      testResult.replaceChildren();
      const { entry } = await api('/api/qa/test', { ...data, intentId: selectedIntent });
      if (!entry) {
        testResult.append(element('p', '当前意图没有命中的问答。', 'evidence'));
        return;
      }
      testResult.append(element('div',
        '命中问题：' + entry.question + '\n标准答案：' + entry.answer, 'evidence'));
    }, { pending: '正在匹配当前意图中的问答…' });
  }

  $('#qa-new-scene').addEventListener('click', () => edit('scenes'));
  await reload();
}
