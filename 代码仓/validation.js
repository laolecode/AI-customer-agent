export function error(status, message) {
  return Object.assign(new Error(message), { status });
}

export function field(input, key, max) {
  const value = input[key] ?? '';
  if (typeof value !== 'string' || value.length > max) throw error(400, '字段格式或长度有误。');
  return value.trim();
}
