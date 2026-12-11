function boundary(value, nextDay = false) {
  const date = new Date(value + 'T00:00:00');
  if (!Number.isFinite(date.valueOf())) throw new Error('请输入有效日期。');
  if (nextDay) date.setDate(date.getDate() + 1);
  return date.toISOString();
}

export function withDateBounds(display) {
  const query = new URLSearchParams(display);
  const start = query.get('dateFrom');
  const end = query.get('dateTo');
  if (start && end && start > end) throw new Error('结束日期不能早于开始日期。');
  if (start) query.set('start', boundary(start));
  if (end) query.set('end', boundary(end, true));
  query.delete('dateFrom');
  query.delete('dateTo');
  return query;
}

export function localDate(date = new Date()) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part, index) => String(part).padStart(index ? 2 : 4, '0')).join('-');
}
