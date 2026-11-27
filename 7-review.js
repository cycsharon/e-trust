// Step 7 · APPROVE
// The analyst accepts, edits or rejects every draft finding. Nothing reaches
// the memo until a person has decided. Every decision goes into the audit log.
// No AI is used in this step.
import { append } from './8-audit.js';

export const VERDICT_MATURITY = { met: 2, partly_met: 1, not_met: 0 };

// The finding as it stands now: the analyst's decision if there is one,
// otherwise the verified AI draft (marked as a draft).
export function effective(caseObj, control, scoring) {
  const applicable = !(control.agentOnly && !caseObj.usesAgents);
  if (!applicable) return { applicable: false, verdict: 'na', maturity: null, source: 'rule', decided: true };
  const d = caseObj.decisions?.[control.id];
  const f = caseObj.findings?.[control.id];
  if (d) return { applicable, verdict: d.verdict, maturity: d.maturity, evidence: d.evidence, source: 'analyst', decided: true, decision: d };
  if (!f) return { applicable, verdict: null, maturity: null, evidence: scoring.defaultEvidence, source: 'none', decided: false };
  const r = f.result;
  return { applicable, verdict: r.verdict, maturity: r.maturity, evidence: scoring.defaultEvidence, source: 'draft', decided: false };
}

export async function decide(caseObj, control, { action, verdict, maturity, evidence, note, bulk }, actor) {
  const f = caseObj.findings[control.id];
  const draft = f.result;
  if (action === 'accept') {
    if (draft.verdict === 'needs_analyst') throw new Error('This control has no AI verdict to accept. Choose a verdict.');
    verdict = draft.verdict; maturity = draft.maturity;
  }
  if (verdict === 'not_met') maturity = 0;
  if (verdict === 'partly_met') maturity = 1;
  if (verdict === 'met' && (maturity == null || maturity < 2)) maturity = 2;
  caseObj.decisions = caseObj.decisions || {};
  caseObj.decisions[control.id] = {
    action, verdict, maturity, evidence: evidence || 'document', note: note || '',
    aiVerdict: draft.verdict, aiMaturity: draft.maturity, by: actor, at: new Date().toISOString(), bulk: !!bulk
  };
  if (!caseObj.review) caseObj.review = { startedAt: Date.now(), activeMs: 0 };
  await append(caseObj.log, {
    actor, action: action === 'accept' ? (bulk ? 'Finding accepted (bulk)' : 'Finding accepted') : action === 'edit' ? 'Finding edited' : 'Finding rejected',
    target: control.id,
    detail: `${verdict}${maturity != null ? `, maturity ${maturity}` : ''}, evidence: ${evidence || 'document'}${note ? ` — ${note}` : ''}`
  });
}

export async function undoDecision(caseObj, control, actor) {
  if (!caseObj.decisions?.[control.id]) return;
  delete caseObj.decisions[control.id];
  await append(caseObj.log, { actor, action: 'Decision withdrawn', target: control.id });
}

export function progress(caseObj, library) {
  const applicable = library.controls.filter(c => !(c.agentOnly && !caseObj.usesAgents));
  const decided = applicable.filter(c => caseObj.decisions?.[c.id]).length;
  return { decided, total: applicable.length, complete: decided === applicable.length };
}

// Agreement between the AI draft and the analyst, for the pilot results.
// Bulk acceptances are left out: only findings a person looked at one by one count.
export function agreement(caseObj, library) {
  const all = library.controls.filter(c => caseObj.decisions?.[c.id] && caseObj.findings?.[c.id]);
  const bulk = all.filter(c => caseObj.decisions[c.id].bulk).length;
  const rows = all.filter(c => !caseObj.decisions[c.id].bulk);
  const scored = rows.filter(c => caseObj.findings[c.id].result.verdict !== 'needs_analyst');
  const agree = scored.filter(c => caseObj.decisions[c.id].verdict === caseObj.findings[c.id].result.verdict).length;
  const counts = { accept: 0, edit: 0, reject: 0 };
  for (const c of rows) counts[caseObj.decisions[c.id].action]++;
  return { reviewed: rows.length, comparable: scored.length, agree, rate: scored.length ? agree / scored.length : null, counts, bulk };
}

// Follow-up questions for the vendor, generated from the rule library.
export function followUps(caseObj, library, scoring) {
  const out = [];
  for (const c of library.controls) {
    const e = effective(caseObj, c, scoring);
    if (!e.applicable || !e.verdict) continue;
    if (e.verdict === 'not_met' || e.verdict === 'partly_met') {
      out.push({ id: c.id, critical: c.critical, verdict: e.verdict, text: `${c.title}. Please provide: ${c.evidence.toLowerCase()}.` });
    }
  }
  return out.sort((a, b) => (b.critical - a.critical) || (a.verdict === 'not_met' ? -1 : 1));
}

export async function signOff(caseObj, library, actor) {
  const p = progress(caseObj, library);
  if (!p.complete) throw new Error(`${p.total - p.decided} controls still need a decision.`);
  const last = caseObj.log[caseObj.log.length - 1];
  caseObj.status = 'signed_off';
  caseObj.signoff = { by: actor, at: new Date().toISOString(), logHead: last?.hash };
  await append(caseObj.log, { actor, action: 'Memo signed off', detail: `All ${p.total} controls decided` });
}
