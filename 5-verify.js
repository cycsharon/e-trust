// Step 5 · VERIFY
// The AI's answer is checked by plain code before anyone sees it:
//   • the answer must follow the fixed format (verdict, maturity, quote);
//   • verdict and maturity must agree with each other;
//   • the quote must appear word for word on the cited page.
// A finding that fails is blocked and shown as "No evidence". This is what
// stops an AI from inventing evidence, whatever a document tells it to do.
// No AI is used in this step.

import { maskText } from './2-protect.js';

const VERDICTS = ['met', 'partly_met', 'not_met', 'needs_analyst'];

// Make text comparable: same quote marks, dashes and spacing, ignore case.
// Returns the normalised string and, for each of its characters, the index
// of the original character it came from (so we can highlight the original).
export function normalise(s) {
  let out = '', map = [];
  let lastSpace = true;
  for (let i = 0; i < s.length; i++) {
    let ch = s[i];
    if (/[‘’‛′]/.test(ch)) ch = "'";
    else if (/[“”„″]/.test(ch)) ch = '"';
    else if (/[‐‑‒–—―]/.test(ch)) ch = '-';
    else if (/\s| /.test(ch)) ch = ' ';
    ch = ch.toLowerCase();
    if (ch === ' ') { if (lastSpace) continue; lastSpace = true; }
    else {
      // "Addendum , which" and "Addendum, which" compare equal
      if (/[,.;:)!?]/.test(ch) && out.endsWith(' ')) { out = out.slice(0, -1); map.pop(); }
      lastSpace = false;
    }
    out += ch; map.push(i);
  }
  if (out.endsWith(' ')) { out = out.slice(0, -1); map.pop(); }
  return { text: out, map };
}

export function findQuote(pageText, quote) {
  const q = normalise(quote).text.replace(/^["']|["']$/g, '').trim();
  if (q.length < 12) return null;
  const p = normalise(pageText);
  const at = p.text.indexOf(q);
  if (at < 0) return null;
  return { start: p.map[at], end: p.map[at + q.length - 1] + 1 };
}

export function verify(answer, control, passages, docs) {
  const checks = [];
  const fail = (why) => ({ ok: false, verdict: 'not_met', maturity: 0, status: 'blocked', why, checks });

  if (!answer || typeof answer !== 'object') return fail('The AI answer was not valid JSON.');
  checks.push('Answer is valid JSON');
  if (!VERDICTS.includes(answer.verdict)) return fail(`Unknown verdict “${answer.verdict}”.`);
  checks.push('Verdict is one of the allowed values');

  if (answer.verdict === 'needs_analyst') {
    const lead = passages[0];
    return { ok: true, verdict: 'needs_analyst', maturity: null, status: 'lead', lead, checks: [], why: answer.reason };
  }

  let m = Number(answer.maturity);
  if (!Number.isInteger(m) || m < 0 || m > 3) return fail('Maturity is not a whole number from 0 to 3.');
  // keep verdict and maturity consistent
  if (answer.verdict === 'met' && m < 2) m = 2;
  if (answer.verdict === 'partly_met') m = 1;
  if (answer.verdict === 'not_met') {
    checks.push('No evidence claimed');
    return { ok: true, verdict: 'not_met', maturity: 0, status: 'no_evidence', checks, why: answer.reason };
  }
  checks.push('Maturity matches the verdict');

  const idx = /^P(\d+)$/.exec(String(answer.passage || ''));
  const passage = idx ? passages[Number(idx[1]) - 1] : null;
  if (!passage) return fail('The answer does not point to one of the passages it was given.');
  checks.push(`Cites passage ${answer.passage}, page ${passage.page}`);

  const page = docs[passage.doc].pages.find(p => p.n === passage.page);
  let hit = findQuote(page.text, answer.quote || '');
  // The AI saw masked text, so a quote may contain [EMAIL] and the like.
  if (!hit && /\[(EMAIL|PHONE|HKID|CARD)\]/.test(answer.quote || '') && findQuote(maskText(page.text).text, answer.quote)) {
    hit = { start: passage.start, end: passage.end };
  }
  if (!hit) return fail(`The quote is not on page ${passage.page} of ${docs[passage.doc].label || docs[passage.doc].name}, word for word.`);
  if (hit.end < passage.start || hit.start > passage.end) return fail('The quote is on the page, but not in the passage the AI was shown.');
  checks.push('Quote found word for word in the source');

  return {
    ok: true, verdict: answer.verdict, maturity: m, status: 'verified', checks,
    why: answer.reason,
    evidence: { doc: passage.doc, page: passage.page, start: hit.start, end: hit.end, quote: page.text.slice(hit.start, hit.end) }
  };
}
