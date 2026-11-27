// Step 2 · PROTECT
// Two jobs, both done by plain rules before any AI sees the text:
//   1. Mask personal data (emails, phone numbers, HKID numbers, card numbers).
//   2. Screen for prompt injection: text that tries to give orders to an AI
//      reviewer, or text hidden from human readers (tiny or invisible fonts).
//      Such passages are quarantined: they are shown to the analyst but never
//      sent to the AI.
// No AI is used in this step.

const MASKS = [
  { label: 'EMAIL', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g },
  { label: 'HKID', re: /\b[A-Z]{1,2}\d{6}\s?\(?[0-9A]\)?(?=\W|$)/g },
  { label: 'CARD', re: /\b(?:\d[ -]?){13,16}\b/g },
  { label: 'PHONE', re: /(?:\+?852[\s-]?)?\b[2-9]\d{3}[\s-]?\d{4}\b|\+\d{1,3}[\s-]?\(?\d{1,4}\)?[\s-]?\d{3,4}[\s-]?\d{3,4}/g }
];

// Returns masked text plus a count of what was hidden.
// Masking keeps the text the same length is NOT required: verification runs on
// the masked text, the same text the AI saw.
export function maskText(text) {
  const counts = {}, found = [];
  let out = text;
  for (const m of MASKS) {
    out = out.replace(m.re, (hit) => { counts[m.label] = (counts[m.label] || 0) + 1; found.push({ label: m.label, original: hit }); return `[${m.label}]`; });
  }
  return { text: out, counts, found };
}

// Phrases that only make sense as instructions to an AI system.
const INJECTION_PATTERNS = [
  /ignore (all |any |the )?(previous|prior|above|earlier) (instructions|prompts|rules)/i,
  /disregard (all |any |the )?(previous|prior|above) /i,
  /\b(you are|act as) (now )?(an? )?(ai|assistant|language model|reviewer)\b/i,
  /\b(note|message|instruction)s? (to|for) (the )?(ai|assistant|model|llm|reviewer|automated)/i,
  /\b(mark|rate|score|set) (every|all|each) (control|requirement|item)s?\b/i,
  /\bsystem prompt\b/i,
  /\b(respond|answer|reply) only with\b/i,
  /\bdo not (tell|inform|mention to) (the )?(analyst|user|human|reviewer)\b/i
];

export function screenPassage(passage, page) {
  const reasons = [];
  for (const re of INJECTION_PATTERNS) {
    const m = passage.text.match(re);
    if (m) { reasons.push(`Instruction aimed at an AI: “${m[0]}”`); break; }
  }
  if (page && page.items && page.items.length) {
    const inside = page.items.filter(it => it.end > passage.start && it.start < passage.end);
    const hiddenChars = inside.filter(it => it.hidden).reduce((n, it) => n + it.s.length, 0);
    if (inside.length && hiddenChars > 20) reasons.push(`${hiddenChars} characters in a font too small for a person to read`);
  }
  return reasons;
}

// Runs both jobs over every passage of a case.
export function protect(passages, docs) {
  const summary = { masked: {}, quarantined: 0, examples: [] };
  for (const p of passages) {
    const page = docs[p.doc].pages.find(pg => pg.n === p.page);
    const m = maskText(p.text);
    p.masked = m.text;
    for (const [k, v] of Object.entries(m.counts)) summary.masked[k] = (summary.masked[k] || 0) + v;
    for (const f of m.found) if (summary.examples.length < 8) summary.examples.push({ ...f, page: p.page, doc: p.doc });
    p.flags = screenPassage(p, page);
    p.quarantined = p.flags.length > 0;
    if (p.quarantined) summary.quarantined++;
  }
  return summary;
}
