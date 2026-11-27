// Step 6 · SCORE
// Applies the bank's own rubric (scoring.json), the same method as the
// e-Trust v0.1 design:
//   control score = maturity ÷ 3 × evidence factor
//   area score    = average of its control scores × 100
//   Green ≥ 75 · Amber 50–74 · Red < 50 · any critical control at 0 → Red
// Fixed rules, no black box. No AI is used in this step.

export function controlScore(maturity, evidenceId, scoring) {
  if (maturity == null) return null;
  const ev = scoring.evidence.find(e => e.id === evidenceId) || scoring.evidence.find(e => e.id === scoring.defaultEvidence);
  return (maturity / 3) * ev.factor;
}

export function rate(score, scoring) {
  if (score == null) return 'pending';
  if (score >= scoring.thresholds.green) return 'green';
  if (score >= scoring.thresholds.amber) return 'amber';
  return 'red';
}

// findings: { [controlId]: { maturity, evidence, applicable } } — the analyst's
// final view where decided, otherwise the verified AI draft.
export function scoreCase(library, scoring, findings) {
  const areas = library.domains.map(d => {
    const controls = library.controls.filter(c => c.domain === d.id);
    const rows = controls.map(c => {
      const f = findings[c.id] || {};
      const applicable = f.applicable !== false;
      const s = applicable ? controlScore(f.maturity, f.evidence, scoring) : null;
      return { id: c.id, critical: c.critical, applicable, maturity: applicable ? f.maturity : null, score: s };
    });
    const counted = rows.filter(r => r.applicable);
    const pending = counted.filter(r => r.score == null).length;
    const scored = counted.filter(r => r.score != null);
    const value = scored.length ? Math.round(scored.reduce((n, r) => n + r.score, 0) / scored.length * 100) : null;
    const criticalZero = counted.some(r => r.critical && r.maturity === 0);
    let rating = rate(value, scoring);
    if (criticalZero) rating = 'red';
    return { id: d.id, name: d.name, weight: d.weight, value, rating, criticalZero, pending, counted: counted.length, rows };
  });
  const withValue = areas.filter(a => a.value != null);
  const wsum = withValue.reduce((n, a) => n + a.weight, 0);
  const overall = wsum ? Math.round(withValue.reduce((n, a) => n + a.value * a.weight, 0) / wsum) : null;
  return { areas, overall, overallRating: areas.some(a => a.rating === 'red') ? 'red' : rate(overall, scoring) };
}
