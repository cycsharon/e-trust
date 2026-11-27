// Step 3 · FIND
// For each control, ranks every passage by how well it matches the control,
// using BM25, the standard keyword-ranking formula behind most search engines.
// The search terms for each control come from the rule library
// (controls.json), which Compliance owns. No AI is used in this step.

const STOP = new Set('a an and are as at be by for from has have in is it its of on or our that the their this to we with will may can not any all such these those which who you your us also been was were per via'.split(' '));

export function tokenize(s) {
  return (s.toLowerCase().match(/[a-z0-9]+/g) || []).filter(t => t.length > 1 && !STOP.has(t)).map(stem);
}

// A very small stemmer: "trained", "training" and "trains" all become "train".
function stem(t) {
  if (t.length > 5 && t.endsWith('ing')) return t.slice(0, -3);
  if (t.length > 4 && t.endsWith('ed')) return t.slice(0, -2);
  if (t.length > 4 && t.endsWith('es') && !t.endsWith('ses')) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) return t.slice(0, -1);
  return t;
}

export function buildIndex(passages) {
  const docs = passages.map(p => tokenize(p.masked ?? p.text));
  const df = new Map();
  for (const toks of docs) for (const t of new Set(toks)) df.set(t, (df.get(t) || 0) + 1);
  const avg = docs.reduce((n, d) => n + d.length, 0) / Math.max(1, docs.length);
  return { passages, docs, df, avg, N: docs.length };
}

// Builds the weighted query for one control: its keywords count double,
// words from its title and "met if" rule count once.
export function queryFor(control) {
  const q = new Map();
  const add = (t, w) => q.set(t, Math.max(q.get(t) || 0, w));
  for (const k of control.keywords) for (const t of tokenize(k)) add(t, 2);
  for (const t of tokenize(control.title + ' ' + control.metIf)) add(t, 1);
  return q;
}

const K1 = 1.4, B = 0.75;

export function search(index, control, topK = 5) {
  const q = queryFor(control);
  const phrases = control.keywords.filter(k => k.includes(' ')).map(k => k.toLowerCase());
  const scored = index.docs.map((toks, i) => {
    const p = index.passages[i];
    if (p.quarantined) return { i, score: 0 };
    const tf = new Map();
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
    let score = 0;
    for (const [t, w] of q) {
      const f = tf.get(t);
      if (!f) continue;
      const n = index.df.get(t) || 0;
      const idf = Math.log(1 + (index.N - n + 0.5) / (n + 0.5));
      score += w * idf * (f * (K1 + 1)) / (f + K1 * (1 - B + B * toks.length / index.avg));
    }
    const lower = (p.masked ?? p.text).toLowerCase();
    for (const ph of phrases) if (lower.includes(ph)) score += 1.5;
    return { i, score };
  });
  return scored.filter(s => s.score > 0).sort((a, b) => b.score - a.score).slice(0, topK)
    .map(s => ({ ...index.passages[s.i], score: +s.score.toFixed(2) }));
}
