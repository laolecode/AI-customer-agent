import { localDate, withDateBounds } from './date-filters.js';

const types = [
  ['qa', 'QA 直答'], ['rag', 'RAG 回答'], ['fallback', '兜底'], ['failed', '执行失败'],
];
const dateKey = (date) => date.toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((b - a) / 86_400_000);
const count = new Intl.NumberFormat('zh-CN');

function trendBuckets(from, to, trend) {
  const start = new Date(from + 'T00:00:00Z');
  const end = new Date(to + 'T00:00:00Z');
  const days = daysBetween(start, end) + 1;
  const monthly = days > 140;
  const step = days > 31 ? 7 : 1;
  const buckets = [];
  const sorted = [...trend];
  let index = 0;
  for (let cursor = start; cursor <= end;) {
    const next = new Date(cursor);
    if (monthly) {
      next.setUTCDate(1);
      next.setUTCMonth(next.getUTCMonth() + 1);
    } else {
      next.setUTCDate(next.getUTCDate() + step);
    }
    const last = new Date(next);
    last.setUTCDate(last.getUTCDate() - 1);
    const firstDay = dateKey(cursor);
    const lastDay = dateKey(last > end ? end : last);
    let questions = 0;
    while (index < sorted.length && sorted[index].date <= lastDay) {
      if (sorted[index].date >= firstDay) questions += sorted[index].questions;
      index++;
    }
    buckets.push({
      firstDay, lastDay, questions,
      label: monthly ? firstDay.slice(0, 7) : firstDay.slice(5).replace('-', '/'),
    });
    cursor = next;
  }
  return buckets;
}

export async function dashboardPage({ api, element, status, formatTime }) {
  const $ = (selector) => document.querySelector(selector);
  const form = $('#dashboard-filter');
  const feedback = $('#dashboard-status');
  const overview = $('#dashboard-overview');
  const content = $('#dashboard-content');
  const agents = await api('/api/agents?scope=history');
  for (const { id, name, deleted } of agents) {
    form.elements.agentId.add(new Option(deleted ? name + '（已删除）' : name, id));
  }

  const today = new Date();
  const from = new Date(today);
  from.setDate(from.getDate() - 6);
  const initial = new URLSearchParams(location.search);
  form.elements.dateFrom.value = initial.get('dateFrom') || localDate(from);
  form.elements.dateTo.value = initial.get('dateTo') || localDate(today);
  form.elements.agentId.value = initial.get('agentId') || '';
  let request = 0;

  function logLink(label, scope, extra = {}, className = '') {
    const link = element('a', label, className);
    const query = new URLSearchParams(scope);
    for (const [key, value] of Object.entries(extra)) query.set(key, value);
    link.href = '/logs?' + query;
    return link;
  }

  function renderOverview(data, scope) {
    overview.replaceChildren();
    for (const [title, value] of [
      ['会话数', count.format(data.sessions)], ['提问数', count.format(data.questions)],
      ['平均回复耗时', data.averageMs === null ? '—' : count.format(data.averageMs) + ' ms'],
    ]) {
      const link = logLink('', scope, {}, 'dashboard-kpi');
      link.append(element('span', title), element('strong', value));
      overview.append(link);
    }
  }

  function renderTrend(data, scope) {
    const buckets = trendBuckets(scope.get('dateFrom'), scope.get('dateTo'), data.trend);
    const max = Math.max(1, ...buckets.map(({ questions }) => questions));
    const chart = $('#dashboard-chart');
    chart.replaceChildren();
    for (const { firstDay, lastDay, questions, label } of buckets) {
      const link = logLink('', scope, { dateFrom: firstDay, dateTo: lastDay }, 'dashboard-column');
      const title = firstDay === lastDay ? firstDay : firstDay + ' 至 ' + lastDay;
      link.setAttribute('aria-label', title + '，' + questions + ' 个提问，查看日志');
      link.title = title + '，' + questions + ' 个提问';
      const plot = element('span', '', 'dashboard-bar-track');
      const bar = element('span', '', 'dashboard-bar');
      bar.style.setProperty('--bar-height', Math.max(questions ? 3 : 0, questions / max * 100) + '%');
      plot.append(bar);
      link.append(element('strong', count.format(questions)), plot, element('small', label));
      chart.append(link);
    }
  }

  function renderResults(data, scope) {
    const distribution = $('#dashboard-distribution');
    const list = $('#dashboard-results');
    distribution.replaceChildren();
    list.replaceChildren();
    for (const [result, label] of types) {
      const total = data.results[result];
      if (total) {
        const stripe = element('span', '', 'result-tone ' + result);
        stripe.style.flexGrow = String(total);
        distribution.append(stripe);
      }
      const row = logLink('', scope, { result }, 'dashboard-result');
      row.append(element('span', '', 'dashboard-dot result-tone ' + result),
        element('span', label), element('strong', count.format(total)));
      list.append(row);
    }
  }

  function renderIssues(issues, scope) {
    const rows = $('#dashboard-issues');
    rows.replaceChildren();
    $('#dashboard-issues-table').hidden = !issues.length;
    $('#dashboard-no-issues').hidden = issues.length > 0;
    for (const item of issues) {
      const row = element('tr');
      const question = element('td');
      const label = item.question.length > 200 ? item.question.slice(0, 200) + '…' : item.question;
      question.append(logLink(label, scope, { result: item.result, question: item.question }));
      const result = element('td');
      result.append(element('span', types.find(([key]) => key === item.result)[1], 'tag ' + item.result));
      row.append(question, result, element('td', count.format(item.count)), element('td', formatTime(item.latestAt)));
      rows.append(row);
    }
  }

  async function refresh() {
    const ticket = ++request;
    status(feedback, '正在统计试用记录…');
    try {
      const scope = new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
      const query = withDateBounds(scope);
      query.set('timeZone', Intl.DateTimeFormat().resolvedOptions().timeZone);
      const data = await api('/api/dashboard?' + query);
      if (ticket !== request) return;
      history.replaceState(null, '', '/dashboard?' + scope);
      renderOverview(data, scope);
      content.hidden = !data.questions;
      if (data.questions) {
        renderTrend(data, scope);
        renderResults(data, scope);
        renderIssues(data.issues, scope);
      }
      status(feedback, data.questions ? '' : '所选范围内没有试用记录。请选择其他日期或 Agent。');
    } catch (cause) {
      if (ticket !== request) return;
      overview.replaceChildren();
      content.hidden = true;
      status(feedback, cause.message, true);
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void refresh();
  });
  for (const field of [form.elements.dateFrom, form.elements.dateTo, form.elements.agentId]) {
    field.addEventListener('change', () => {
      if (form.checkValidity()) void refresh();
    });
  }
  if (form.checkValidity()) await refresh();
}
