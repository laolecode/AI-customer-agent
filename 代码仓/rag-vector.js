const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const stop = new Set(['的', '了', '和', '是', '有', '请问', '怎么', '可以', '需要', '吗', '什么',
  'what', 'where', 'when', 'is', 'are', 'the', 'a', 'to', 'for', 'i', 'can']);

export function vector(text) {
  const normalized = text.normalize('NFKC').toLowerCase();
  const features = new Map();
  function add(term, weight) {
    features.set(term, (features.get(term) || 0) + weight);
  }
  for (const { segment, isWordLike } of segmenter.segment(normalized)) {
    if (isWordLike && !stop.has(segment)) add('字词:' + segment, 1);
  }
  for (const [run] of normalized.matchAll(/\p{Script=Han}{2,}/gu)) {
    const chars = [...run];
    for (let index = 1; index < chars.length; index++) add('字组:' + chars[index - 1] + chars[index], 0.65);
  }
  const weighted = [...features].map(([term, weight]) => [term, Math.sqrt(weight)]);
  const norm = Math.hypot(...weighted.map(([, weight]) => weight));
  return Object.fromEntries(weighted.map(([term, weight]) => [term, weight / norm]));
}

export function similarity(query, candidate) {
  const score = Object.entries(query).reduce((sum, [term, weight]) => sum + weight * (candidate[term] || 0), 0);
  return Math.min(1, score);
}
