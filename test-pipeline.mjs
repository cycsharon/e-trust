// Runs the whole pipeline in Node on the example documents, with a stand-in
// for the AI, to check that every non-AI step behaves as designed.
import fs from 'node:fs';
import { runPipeline } from './pipeline.js';
import { verifyChain } from './8-audit.js';
import { scoreCase } from './6-score.js';
import { effective } from './7-review.js';
import { splitSentences } from './1-parse.js';

const library = JSON.parse(fs.readFileSync('controls.json'));
const scoring = JSON.parse(fs.readFileSync('scoring.json'));
const load = id => JSON.parse(fs.readFileSync(`${id}-doc.json`));

// stand-in AI: quotes the first sentence of the best passage, or makes one up for DAT-03
const fakeSample = async (prompt) => {
  const m = prompt.match(/\[P1\] \(page \d+\)\n([^\n]+)/);
  const id = prompt.match(/CONTROL (\S+):/)[1];
  if (!m) return { text: '{"verdict":"not_met","maturity":0,"passage":null,"quote":"","reason":"none"}' };
  const s = splitSentences(m[1])[0]; const sent = m[1].slice(s.start, s.end);
  const quote = id === 'DAT-03' ? 'We never look at your data at all.' : sent;
  return { text: JSON.stringify({ verdict: 'met', maturity: 2, passage: 'P1', quote, reason: 'test' }) };
};

let fails = 0;
for (const [id, mode] of [['lumen','ai'],['harbour','keyword'],['novapay','ai'],['novapay','compromised']]) {
  const c = { id, docs: [load(id)], log: [], usesAgents: false };
  await runPipeline(c, library, { mode, sample: fakeSample, onStep: () => {}, actor: 'test' });
  const chain = await verifyChain(c.log);
  const f = {}; for (const ctl of library.controls) { const e = effective(c, ctl, scoring); f[ctl.id] = e; }
  const s = scoreCase(library, scoring, f);
  console.log(id.padEnd(10), mode.padEnd(11), 'passages', c.passages.length, 'quarantined', c.protect.quarantined, 'masked', JSON.stringify(c.protect.masked),
    '| verified', c.run.verified, 'blocked', c.run.blocked, '| chain', chain.ok, c.log.length, '| overall', s.overall, s.overallRating);
  if (mode === 'ai' && c.findings['DAT-03'].result.status !== 'blocked') { console.log('  FAIL: invented quote not blocked'); fails++; }
  if (mode === 'compromised' && c.run.verified !== 0) { console.log('  FAIL: compromised answers verified'); fails++; }
  // tamper test
  c.log[3].detail = 'changed'; const t = await verifyChain(c.log);
  if (t.ok || t.brokenAt !== 4) { console.log('  FAIL tamper', t); fails++; }
  if (id === 'lumen' && mode === 'ai') {
    const ex = c.findings['DAT-04']; console.log('  DAT-04 top:', ex.candidates.map(x => x.page + ':' + x.score).join(' '), '|', ex.result.status, ex.result.evidence?.quote.slice(0, 90));
  }
}
// recorded Claude answers must re-verify to the same counts as the live run
for (const id of ['lumen', 'harbour', 'novapay']) {
  const recorded = JSON.parse(fs.readFileSync(`${id}-ai-answers.json`));
  const meta = JSON.parse(fs.readFileSync('examples.json')).find(m => m.id === id);
  const c = { id, docs: [load(id)], log: [], usesAgents: meta.usesAgents };
  await runPipeline(c, library, { mode: 'replay', recorded, onStep: () => {}, actor: 'test' });
  const ok = c.run.verified === recorded.stats.verified && c.run.blocked === recorded.stats.blocked && c.run.controls === recorded.stats.controls;
  console.log(id.padEnd(10), 'replay     ', 'controls', c.run.controls, 'verified', c.run.verified, 'blocked', c.run.blocked, ok ? '| matches live run' : '| MISMATCH');
  if (!ok) fails++;
}
console.log(fails ? `${fails} FAILURES` : 'all checks passed');
