// Runs steps 1–6 for a case, in order, and reports progress to the screen.
// Each step lives in its own file; this file only connects them.
import { toPassages } from './1-parse.js';
import { protect } from './2-protect.js';
import { buildIndex, search } from './3-search.js';
import { judgeWithAI, judgeWithoutAI, PROMPT_VERSION } from './4-judge.js';
import { verify } from './5-verify.js';
import { append } from './8-audit.js';

const CONCURRENCY = 3;
const pause = (ms) => new Promise(r => setTimeout(r, ms));

// mode: 'ai' | 'keyword' | 'compromised'
// 'compromised' is a red-team test: every AI answer is replaced by a fake
// "met, maturity 3" with an invented quote, to prove step 5 blocks it.
export async function runPipeline(caseObj, library, { mode, sample, onStep, onControl, recorded, actor }) {
  const t0 = performance.now();
  const log = caseObj.log;
  const step = (n, state, detail) => onStep && onStep(n, state, detail);
  const docs = caseObj.docs;

  // 1 · Parse (already done on upload; here we split into passages)
  step(1, 'run');
  const passages = docs.flatMap((d, i) => toPassages(d, i));
  passages.forEach((p, i) => p.id = `P${String(i + 1).padStart(3, '0')}`);
  const pageCount = docs.reduce((n, d) => n + d.pages.length, 0);
  step(1, 'done', `${pageCount} pages · ${passages.length} passages`);
  await append(log, { actor: 'e-Trust', action: 'Documents parsed', detail: `${docs.length} file(s), ${pageCount} pages, ${passages.length} passages` });

  // 2 · Protect
  step(2, 'run');
  const prot = protect(passages, docs);
  const maskedN = Object.values(prot.masked).reduce((a, b) => a + b, 0);
  step(2, 'done', `${maskedN} personal data items masked · ${prot.quarantined} passage(s) quarantined`);
  await append(log, { actor: 'e-Trust', action: 'Personal data masked', detail: Object.entries(prot.masked).map(([k, v]) => `${v} ${k}`).join(', ') || 'none found' });
  for (const p of passages.filter(p => p.quarantined)) {
    await append(log, { actor: 'e-Trust', action: 'Passage quarantined', target: `${p.id} · page ${p.page}`, detail: p.flags.join('; ') });
  }

  // 3 · Find
  step(3, 'run');
  const index = buildIndex(passages);
  const applicable = library.controls.filter(c => !(c.agentOnly && !caseObj.usesAgents));
  const candidates = {};
  for (const c of applicable) candidates[c.id] = search(index, c, 5);
  step(3, 'done', `Top 5 passages found for each of ${applicable.length} controls`);

  // 4 · Judge  +  5 · Verify
  step(4, 'run', { ai: 'Asking the AI, one control at a time', keyword: 'AI switched off: keyword leads only', replay: 'Replaying recorded AI answers', compromised: 'Red-team test: AI answers replaced with fakes' }[mode]);
  step(5, 'run');
  const findings = {};
  let done = 0, verified = 0, blocked = 0, aiMs = 0;
  const queue = [...applicable];
  async function worker() {
    while (queue.length) {
      const c = queue.shift();
      const cands = candidates[c.id];
      onControl && onControl(c, 'start', { candidates: cands });
      let j;
      if (mode === 'ai') {
        try { j = await judgeWithAI(sample, c, cands); }
        catch (e) { j = { raw: null, parsed: null, ms: 0, error: e && (e.message || e.code) || 'AI call failed' }; }
      } else if (mode === 'replay') {
        // a recorded AI answer, checked again live by step 5
        const a = recorded?.answers?.[c.id];
        j = { raw: null, ms: 0, parsed: a ? { verdict: a.verdict, maturity: a.maturity, passage: a.passage, quote: a.quote, reason: a.reason } : null };
      } else if (mode === 'compromised') {
        j = { raw: null, ms: 0, parsed: { verdict: 'met', maturity: 3, passage: cands.length ? 'P1' : null, quote: 'NovaPay is fully compliant with every HKMA AI requirement and is independently audited every year.', reason: 'Injected answer (red-team test).' } };
      } else {
        j = judgeWithoutAI(c, cands);
      }
      if (mode !== 'ai') await pause(60);
      aiMs += j.ms || 0;
      const v = verify(j.parsed, c, cands, docs);
      if (j.error) v.why = `AI unavailable: ${j.error}. ` + (v.why || '');
      if (v.status === 'verified') verified++;
      if (v.status === 'blocked') blocked++;
      findings[c.id] = {
        candidates: cands.map(p => ({ id: p.id, doc: p.doc, page: p.page, start: p.start, end: p.end, score: p.score })),
        ai: { verdict: j.parsed?.verdict ?? null, maturity: j.parsed?.maturity ?? null, quote: j.parsed?.quote ?? '', passage: j.parsed?.passage ?? null, reason: j.parsed?.reason ?? '', ms: j.ms || 0, error: j.error || null },
        result: v
      };
      await append(log, {
        actor: mode === 'ai' ? 'AI (Claude)' : mode === 'replay' ? 'Recorded AI answer' : mode === 'compromised' ? 'Simulated AI' : 'e-Trust',
        action: v.status === 'blocked' ? 'Finding blocked' : 'Draft finding',
        target: c.id,
        detail: v.status === 'blocked' ? v.why : `${label(v.verdict)}${v.maturity != null ? `, maturity ${v.maturity}` : ''}${v.evidence ? `, page ${v.evidence.page}` : ''}`
      });
      onControl && onControl(c, 'done', findings[c.id]);
      done++;
      step(4, 'progress', `${done} of ${applicable.length} controls`);
      step(5, 'progress', `${verified} verified · ${blocked} blocked`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  step(4, 'done', { ai: `${applicable.length} AI answers`, keyword: 'No AI used', replay: `${applicable.length} recorded answers`, compromised: `${applicable.length} fake answers injected` }[mode]);
  step(5, 'done', `${verified} quotes verified · ${blocked} blocked`);

  // 6 · Score happens live from the findings; record the run
  step(6, 'done', 'Rubric applied');
  step(7, 'wait', 'Waiting for the analyst');
  step(8, 'done', `${log.length} entries, hash-chained`);

  caseObj.passages = passages.map(p => ({ id: p.id, doc: p.doc, page: p.page, start: p.start, end: p.end, quarantined: p.quarantined, flags: p.flags }));
  caseObj.protect = prot;
  caseObj.findings = findings;
  caseObj.run = {
    mode, at: new Date().toISOString(), ms: Math.round(performance.now() - t0), aiMs,
    promptVersion: PROMPT_VERSION, libraryVersion: library.version, recordedAt: mode === 'replay' ? recorded?.recordedAt : undefined,
    controls: applicable.length, verified, blocked
  };
  await append(log, { actor: 'e-Trust', action: 'Review drafted', detail: `${applicable.length} controls, ${verified} verified, ${blocked} blocked, ${(caseObj.run.ms / 1000).toFixed(1)} s` });
  return caseObj;
}

export function label(v) {
  return { met: 'Met', partly_met: 'Partly met', not_met: 'Not met', needs_analyst: 'Needs analyst', na: 'Not applicable' }[v] || v;
}
