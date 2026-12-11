export function mountAgentCanvas({ element, choose, changeTarget, deleteNode }) {
  const byId = (id) => document.getElementById(id);
  const graph = byId('agent-graph');
  const viewport = byId('agent-viewport');
  const extent = byId('agent-extent');
  const message = byId('agent-canvas-status');
  const wires = element('canvas', '', 'agent-wires');
  wires.setAttribute('aria-hidden', 'true');
  const positions = new Map();
  const cards = new Map();
  let links = [];
  let selectedSource = null;
  let draggingLink = null;
  let scale = 1;
  let width = 790;
  let height = 450;

  function updateSize() {
    extent.style.width = width * scale + 'px';
    extent.style.height = height * scale + 'px';
    graph.style.width = width + 'px';
    graph.style.height = height + 'px';
    graph.style.transform = 'scale(' + scale + ')';
    byId('agent-scale').value = Math.round(scale * 100) + '%';
  }

  function draw() {
    const density = window.devicePixelRatio > 1 ? 1.5 : 1;
    if (wires.width !== Math.round(width * density) || wires.height !== Math.round(height * density)) {
      wires.width = Math.round(width * density);
      wires.height = Math.round(height * density);
    }
    const ctx = wires.getContext('2d');
    ctx.setTransform(density, 0, 0, density, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const origin = graph.getBoundingClientRect();
    const pending = draggingLink ? [{ ...draggingLink, kind: 'preview' }] : [];
    for (const { port, target, kind, pointer } of [...links, ...pending]) {
      const card = cards.get(target);
      if (!card && !pointer) continue;
      const a = port.getBoundingClientRect();
      const b = card?.querySelector('.agent-card-head').getBoundingClientRect();
      const x = (a.right - origin.left - a.width / 2) / scale;
      const y = (a.top - origin.top + a.height / 2) / scale;
      const endX = ((pointer?.x ?? b.left) - origin.left) / scale;
      const endY = ((pointer?.y ?? (b.top + b.height / 2)) - origin.top) / scale;
      const bend = Math.max(34, Math.abs(endX - x) * .48);
      ctx.strokeStyle = kind === 'preview' ? '#257967' : kind === 'default' ? '#a57532' : '#6c90a3';
      ctx.lineWidth = 1.65;
      ctx.setLineDash(kind === 'default' ? [5, 4] : []);
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.bezierCurveTo(x + bend, y, endX - bend, endY, endX, endY);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = ctx.strokeStyle;
      ctx.beginPath();
      ctx.arc(endX, endY, 3, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function setScale(value) {
    scale = Math.max(.42, Math.min(1.6, value));
    updateSize();
    draw();
  }

  function fit() {
    setScale(Math.min(1, viewport.clientWidth / width, viewport.clientHeight / height));
    viewport.scrollTo(0, 0);
  }

  byId('agent-fit').addEventListener('click', fit);
  byId('agent-plus').addEventListener('click', () => setScale(scale + .15));
  byId('agent-minus').addEventListener('click', () => setScale(scale - .15));

  function connection(source) {
    selectedSource = selectedSource?.field === source?.field ? null : source;
    message.textContent = selectedSource
      ? '选择「' + selectedSource.label + '」的目标节点。按 Esc 取消。'
      : '拖动空白处平移，从端口拖线连到目标节点。';
    graph.classList.toggle('connecting', Boolean(selectedSource));
    for (const port of graph.querySelectorAll('[data-port]')) {
      port.setAttribute('aria-pressed', String(port.dataset.port === selectedSource?.field));
    }
  }

  function drag(head, card, id, position) {
    let dragState;
    let moved = false;
    head.addEventListener('pointerdown', (event) => {
      moved = false;
      if (event.button !== 0 || selectedSource) return;
      dragState = { pointer: event.pointerId, x: event.clientX, y: event.clientY, ...position };
      head.setPointerCapture(event.pointerId);
    });
    head.addEventListener('pointermove', (event) => {
      if (dragState?.pointer !== event.pointerId) return;
      const dx = (event.clientX - dragState.x) / scale;
      const dy = (event.clientY - dragState.y) / scale;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      moved = true;
      const next = {
        left: Math.max(12, Math.min(width - card.offsetWidth - 12, dragState.left + dx)),
        top: Math.max(12, Math.min(height - card.offsetHeight - 12, dragState.top + dy)),
      };
      card.style.left = next.left + 'px';
      card.style.top = next.top + 'px';
      positions.set(id, next);
      Object.assign(position, next);
      draw();
    });
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      head.addEventListener(event, () => { dragState = null; });
    }
    return () => {
      const wasMoved = moved;
      moved = false;
      return wasMoved;
    };
  }

  function card(id, title, subtitle, symbol, kind, left, top, selected) {
    const node = element('article', '', 'agent-card ' + kind);
    node.dataset.node = id;
    const position = { ...(positions.get(id) || { left, top }) };
    node.style.left = position.left + 'px';
    node.style.top = position.top + 'px';
    const head = element('button', '', 'agent-card-head');
    head.type = 'button';
    head.setAttribute('aria-pressed', String(id === selected));
    const icon = element('span', symbol, 'agent-card-icon');
    icon.setAttribute('aria-hidden', 'true');
    head.append(icon, element('strong', title));
    const wasDragged = drag(head, node, id, position);
    head.addEventListener('click', (event) => {
      if (event.detail && wasDragged()) return;
      const source = selectedSource;
      if (source) {
        if (id === 'start' || id === source.owner) {
          message.textContent = '请选择有效的下游节点，或按 Esc 取消。';
          return;
        }
        connection(null);
        changeTarget(source.field, id);
      } else {
        choose(id);
      }
    });
    node.append(head, element('p', subtitle, 'agent-card-caption'));
    if (id === selected && id !== 'start' && id !== 'fallback') {
      const remove = element('button', '删除', 'danger-action agent-node-delete');
      remove.type = 'button';
      remove.setAttribute('aria-label', '删除节点「' + title + '」');
      remove.addEventListener('click', () => deleteNode(id));
      node.append(remove);
    }
    cards.set(id, node);
    graph.append(node);
    return node;
  }

  function output(node, field, label, target, kind) {
    const port = element('button', '', 'agent-port');
    port.type = 'button';
    port.dataset.port = field;
    port.title = '连接「' + label + '」';
    port.setAttribute('aria-pressed', 'false');
    port.append(element('span', label), element('span', '', 'agent-port-dot'));
    const source = { field, label, owner: node.dataset.node };
    let down;
    let moved = false;
    port.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      moved = false;
      down = { id: event.pointerId, x: event.clientX, y: event.clientY };
      port.setPointerCapture(event.pointerId);
    });
    port.addEventListener('pointermove', (event) => {
      if (down?.id !== event.pointerId) return;
      if (!moved && Math.hypot(event.clientX - down.x, event.clientY - down.y) < 5) return;
      moved = true;
      draggingLink = { port: port.lastChild, pointer: { x: event.clientX, y: event.clientY } };
      draw();
    });
    port.addEventListener('pointerup', (event) => {
      down = null;
      if (!moved) return;
      const card = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-node]');
      const id = card?.dataset.node;
      draggingLink = null;
      connection(null);
      if (id && id !== source.owner && id !== 'start') changeTarget(field, id);
      else draw();
    });
    port.addEventListener('pointercancel', () => {
      down = null;
      draggingLink = null;
      draw();
    });
    port.addEventListener('click', (event) => {
      if (event.detail && moved) return;
      connection(source);
    });
    node.append(port);
    links.push({ port: port.lastChild, target, kind });
  }

  graph.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && selectedSource) connection(null);
  });

  let pan;
  viewport.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target.closest('article')) return;
    pan = { x: event.clientX + viewport.scrollLeft, y: event.clientY + viewport.scrollTop };
    viewport.setPointerCapture(event.pointerId);
    viewport.classList.add('panning');
  });
  viewport.addEventListener('pointermove', (event) => {
    if (pan) viewport.scrollTo(pan.x - event.clientX, pan.y - event.clientY);
  });
  viewport.addEventListener('lostpointercapture', () => {
    pan = null;
    viewport.classList.remove('panning');
  });

  function render(draft, selected, { qaName, ragName }) {
    cards.clear();
    links = [];
    draggingLink = null;
    graph.replaceChildren(wires);
    let nextTop = 45;
    const start = card('start', '开始', draft.name || '接收用户消息', '↦', 'entry', 28, 102, selected);
    output(start, 'entry', '入口去向', draft.entry, 'entry');
    if (draft.classifierEnabled !== false) {
      const classifier = card('classifier', '意图分类', draft.routes.length ? '按问题意图分流' : '尚未配置意图分支', '◇', 'classifier', 274, 102, selected);
      draft.routes.forEach(({ id, name, target }) => output(classifier, id, name || '未命名意图', target));
      output(classifier, 'defaultTarget', '默认分支', draft.defaultTarget, 'default');
    }
    draft.nodes.forEach((node) => {
      const binding = [qaName(node.qaIntentId), ragName(node.ragLibraryId)].filter(Boolean).join(' / ');
      const type = node.type || 'answer';
      const captions = { classifier: '按自定义意图分流', prompt: '按提示词处理问题', reply: '返回固定话术', answer: binding || '待绑定 QA 或 RAG' };
      const item = card(node.id, node.name || '新节点', captions[type], type === 'classifier' ? '◇' : '▤',
        type, 550, nextTop, selected);
      if (type === 'classifier') {
        for (const route of node.routes) output(item, node.id + ':' + route.id, route.name || '未命名意图', route.target);
        output(item, node.id + ':defaultTarget', '默认分支', node.defaultTarget, 'default');
      } else if (type !== 'reply') {
        output(item, node.id + ':next', type === 'prompt' ? '处理后' : '未命中', node.next ?? 'fallback', 'default');
      }
      nextTop += item.offsetHeight + 32;
    });
    card('fallback', '兜底回复', '返回预设话术', '↩', 'fallback', 550, nextTop, selected);
    for (const id of positions.keys()) if (!cards.has(id)) positions.delete(id);
    height = Math.max(440, nextTop + 130,
      ...[...cards.values()].map((item) => item.offsetTop + item.offsetHeight + 25));
    connection(null);
    updateSize();
    draw();
  }

  return {
    render, fit,
    layout: () => Object.fromEntries(positions),
    reset(layout = {}) {
      positions.clear();
      for (const [id, point] of Object.entries(layout)) positions.set(id, point);
    },
  };
}
