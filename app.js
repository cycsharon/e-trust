// The screens. This file draws the interface and connects buttons to the
// pipeline steps in the numbered files. It makes no decisions about evidence.
import { parsePdfFile, parseTextFile } from './1-parse.js';
import { runPipeline, label } from './pipeline.js';
import { buildPrompt, PROMPT_VERSION } from './4-judge.js';
import { scoreCase } from './6-score.js';
import { effective, decide, undoDecision, progress, agreement, followUps, signOff } from './7-review.js';
import { append, verifyChain } from './8-audit.js';
import { maskText } from './2-protect.js';
import { initStore, saveCase, loadSaved, listSaved, deleteSaved } from './store.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = (iso) => iso ? new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–';
const fmtDay = (iso) => iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '–';
const mins = (ms) => ms == null ? '–' : ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60000)} min`;
const pct = (x) => x == null ? '–' : `${Math.round(x * 100)}%`;

const app = {
  library: null, scoring: null, examples: [],
  cases: new Map(), sample: null, aiOn: false, store: { remote: false, local: false },
  analyst: 'Analyst', running: {}, sel: {}, viewer: {}, lastInteract: Date.now(), newFiles: []
};

const STEP_INFO = [
  { n: 1, name: 'Parse', file: '1-parse.js', what: 'Text is read page by page; every passage keeps its file, page and position.' },
  { n: 2, name: 'Protect', file: '2-protect.js', what: 'Personal data is masked. Text that gives orders to an AI, or is hidden from people, is quarantined.' },
  { n: 3, name: 'Find', file: '3-search.js', what: 'For each control, BM25 keyword search picks the five most relevant passages.' },
  { n: 4, name: 'Judge', file: '4-judge.js', what: 'The AI rates one control at a time and copies one supporting sentence, in a fixed format.', ai: true },
  { n: 5, name: 'Verify', file: '5-verify.js', what: 'Code checks the answer’s format and that the quote is on that page, word for word. If not, the finding is blocked.' },
  { n: 6, name: 'Score', file: '6-score.js', what: 'The bank’s rubric gives each area Red, Amber or Green. Fixed rules, no black box.' },
  { n: 7, name: 'Approve', file: '7-review.js', what: 'The analyst accepts or overrides every finding. Nothing reaches the memo without a person.' },
  { n: 8, name: 'Audit log', file: '8-audit.js', what: 'Every action is chained with SHA-256, so any later change is detected.' }
];

// ---------- start-up ----------
init();

async function init() {
  try { app.analyst = localStorage.getItem('etrust.analyst') || 'Analyst'; } catch {}
  [app.library, app.scoring, app.examples] = await Promise.all([
    fetchJson('controls.json'), fetchJson('scoring.json'), fetchJson('examples.json')
  ]);
  app.store = await initStore();
  $('#store-status').textContent = app.store.remote ? 'Saving to your claude.ai workspace' : 'Saving in this browser';
  for (const meta of app.examples) {
    try { app.cases.set(meta.id, await loadExample(meta)); } catch { /* example not bundled in this copy */ }
  }
  for (const saved of await listSaved()) {
    if (!app.cases.has(saved.id) && saved.docs) app.cases.set(saved.id, saved);
  }
  drawAnalyst();
  window.addEventListener('hashchange', route);
  ['pointerdown', 'keydown'].forEach(ev => document.addEventListener(ev, () => app.lastInteract = Date.now(), { passive: true }));
  document.addEventListener('keydown', onKey);
  setInterval(tickReviewClock, 1000);
  route();
  detectAI();
}

async function detectAI() {
  const el = $('#ai-status');
  try {
    if (window.claude && typeof window.claude.use === 'function') {
      app.sample = await Promise.race([window.claude.use('sample'), new Promise(r => setTimeout(() => r(null), 10000))]);
    }
  } catch { app.sample = null; }
  app.aiOn = typeof app.sample === 'function';
  el.className = 'ai-status ' + (app.aiOn ? 'on' : 'off');
  el.textContent = app.aiOn ? 'AI step: Claude' : 'AI step off · keyword mode';
  el.title = app.aiOn ? 'Step 4 uses Claude through claude.ai. Every other step runs in this browser.' : 'No AI is connected here. Reviews run in keyword-only mode: e-Trust finds the passages and the analyst judges each control.';
  if (location.hash === '#new' || /^#c-[a-z0-9]+$/.test(location.hash)) route();
}

async function fetchJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Could not load ${url}`);
  return r.json();
}

async function loadExample(meta) {
  const doc = await fetchJson(`${meta.id}-doc.json`);
  doc.label = meta.docLabel; doc.note = meta.docNote; doc.source = meta.source;
  for (const p of doc.pages) p.image = `${meta.id}-${p.image}`;
  let c = {
    id: meta.id, ref: meta.ref, example: true, vendor: meta.vendor, service: meta.service, type: meta.type,
    usesAgents: meta.usesAgents, docs: [doc], log: [], status: 'new', createdAt: '2026-11-27T12:00:00.000Z'
  };
  const saved = await loadSaved(meta.id);
  if (saved) return { ...c, ...saved, docs: [doc], example: true };
  try {
    const r = await fetch(`${meta.id}-run.json`);
    if (r.ok) { const run = await r.json(); c = { ...c, ...run, docs: [doc], example: true }; }
  } catch {}
  return c;
}

// ---------- routing ----------
function route() {
  const h = location.hash.replace(/^#/, '') || 'cases';
  const m = /^c-([a-z0-9]+)(?:-(review|memo|log))?$/.exec(h);
  $$('.rail a').forEach(a => a.classList.toggle('on', a.dataset.nav === h || (m && a.dataset.nav === 'cases')));
  const view = $('#view');
  if (m) {
    const c = app.cases.get(m[1]);
    if (!c) { view.innerHTML = `<div class="page"><p class="empty">This case is not on this device. <a href="#cases">Back to cases</a></p></div>`; return; }
    drawCase(c, m[2] || 'overview');
  } else if (h === 'new') drawNew();
  else if (h === 'library') drawLibrary();
  else if (h === 'results') drawResults();
  else if (h === 'how') drawHow();
  else drawCases();
  view.scrollTop = 0;
  view.focus({ preventScroll: true });
}

// ---------- helpers ----------
function findingsFor(c) {
  const out = {};
  for (const ctl of app.library.controls) out[ctl.id] = effective(c, ctl, app.scoring);
  return out;
}
function scoreOf(c) { return scoreCase(app.library, app.scoring, findingsFor(c)); }
function strip(c) {
  if (!c.findings) return `<span class="strip" aria-label="Not run">${app.library.domains.map(() => '<i></i>').join('')}</span>`;
  const s = scoreOf(c);
  return `<span class="strip" aria-label="${s.areas.map(a => `${a.name}: ${a.rating}`).join(', ')}">${s.areas.map(a => `<i class="${a.rating}" title="${esc(a.name)}: ${a.value ?? '–'} (${ratingWord(a.rating)})"></i>`).join('')}</span>`;
}
function ratingWord(r) { return { green: 'Green', amber: 'Amber', red: 'Red', pending: 'Pending' }[r] || r; }
function statusOf(c) {
  if (app.running[c.id]) return { key: 'running', text: 'Drafting' };
  if (c.status === 'signed_off') return { key: 'signed', text: 'Signed off' };
  if (!c.findings) return { key: 'new', text: 'Not started' };
  const p = progress(c, app.library);
  return { key: 'review', text: p.decided ? `In review · ${p.decided}/${p.total}` : 'Awaiting analyst' };
}
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 2600);
}
function dialog(html, bind) {
  const d = $('#dialog');
  d.innerHTML = `<div class="card" role="dialog" aria-modal="true">${html}</div>`;
  d.hidden = false;
  const close = () => { d.hidden = true; d.innerHTML = ''; };
  d.onclick = (e) => { if (e.target === d) close(); };
  $$('[data-close]', d).forEach(b => b.onclick = close);
  bind && bind(d, close);
  const first = $('input,textarea,button.primary', d); first && first.focus();
}
async function copyText(text, what) {
  try { await navigator.clipboard.writeText(text); toast(`${what} copied`); }
  catch {
    dialog(`<h2>Copy ${esc(what.toLowerCase())}</h2><p class="muted small">Your browser blocked copying. Select the text below and copy it.</p><textarea rows="10" readonly>${esc(text)}</textarea><div class="acts"><button class="btn" data-close>Close</button></div>`,
      (d) => { const ta = $('textarea', d); ta.focus(); ta.select(); });
  }
}
function drawAnalyst() {
  const b = $('#analyst'); b.textContent = app.analyst;
  b.onclick = () => dialog(`<h2>Who is reviewing?</h2><label class="f">Your name, as it should appear in the audit log<input type="text" id="an" value="${esc(app.analyst)}" maxlength="60"></label><div class="acts"><button class="btn" data-close>Cancel</button><button class="btn primary" id="an-save">Save</button></div>`,
    (d, close) => { $('#an-save', d).onclick = () => { const v = $('#an', d).value.trim(); if (v) { app.analyst = v; try { localStorage.setItem('etrust.analyst', v); } catch {} drawAnalyst(); } close(); }; });
}

// ---------- Cases ----------
function drawCases() {
  const cases = [...app.cases.values()].sort((a, b) => (b.savedAt || b.createdAt || '').localeCompare(a.savedAt || a.createdAt || ''));
  const open = cases.filter(c => c.status !== 'signed_off').length;
  const awaiting = cases.filter(c => c.findings && c.status !== 'signed_off').length;
  const signed = cases.filter(c => c.status === 'signed_off').length;
  const blocked = cases.reduce((n, c) => n + (c.run?.blocked || 0), 0);
  $('#view').innerHTML = `<div class="page">
    <div class="head"><div class="grow"><h1>Vendor AI reviews</h1>
      <p>Each case checks one firm’s AI against the ${app.library.controls.length} controls of rule library v${esc(app.library.version)}. e-Trust drafts the findings; an analyst decides every one.</p></div>
      <a class="btn primary" href="#new">New review</a></div>
    <div class="figs">
      <div><div class="fig-n">${open}</div><div class="fig-l">Open cases</div></div>
      <div><div class="fig-n">${awaiting}</div><div class="fig-l">Drafted, awaiting analyst</div></div>
      <div><div class="fig-n">${signed}</div><div class="fig-l">Signed off</div></div>
      <div><div class="fig-n">${blocked}</div><div class="fig-l">Findings blocked by quote checks</div></div>
    </div>
    <div class="panel scroll"><table class="t">
      <thead><tr><th>Case</th><th>Type</th><th>Documents</th><th>Areas</th><th>Status</th><th>Updated</th></tr></thead>
      <tbody>${cases.map(c => {
        const st = statusOf(c);
        const pages = (c.docs || []).reduce((n, d) => n + (d.pageCount || d.pages?.length || 0), 0);
        return `<tr class="click" data-go="#c-${esc(c.id)}" tabindex="0">
          <td><b>${esc(c.vendor)}</b><div class="small muted">${esc(c.service)} · ${esc(c.ref)}</div></td>
          <td class="nowrap">${esc(c.type)}</td>
          <td class="nowrap">${(c.docs || []).length} file${(c.docs || []).length === 1 ? '' : 's'} · ${pages} pages</td>
          <td>${strip(c)}</td>
          <td><span class="pill status">${esc(st.text)}</span></td>
          <td class="nowrap small muted">${fmtDay(c.savedAt || c.createdAt)}</td></tr>`;
      }).join('')}</tbody></table></div>
    <p class="note" style="margin-top:12px">Areas, left to right: ${app.library.domains.map(d => esc(d.name)).join(', ')}. The three vendor cases use real public documents; NovaPay is a fictional firm made for the security test.</p>
  </div>`;
  $$('[data-go]').forEach(r => { r.onclick = () => location.hash = r.dataset.go; r.onkeydown = e => { if (e.key === 'Enter') location.hash = r.dataset.go; }; });
}

// ---------- New review ----------
function drawNew() {
  app.newFiles = [];
  $('#view').innerHTML = `<div class="page">
    <div class="head"><div class="grow"><h1>New review</h1><p>Add the firm’s documents: AI policy, model cards, contract clauses, audit or test reports. Files stay in this browser; only masked passages go to the AI step.</p></div></div>
    <form class="form" id="nf" autocomplete="off">
      <label class="f">Firm<input type="text" id="nf-vendor" required placeholder="For example, Example Robo-Advice Ltd"></label>
      <label class="f">Product or service under review<input type="text" id="nf-service" required placeholder="For example, AI credit-scoring API"></label>
      <label class="f">Case type<select id="nf-type"><option>AI vendor</option><option>Fintech partner</option><option>Tech-SME credit</option><option>Peer benchmark</option></select></label>
      <div class="f"><span>Does the firm run AI agents that act on its behalf?</span><span class="hint">If no, the two agent controls (HUM-04, HUM-05) are marked not applicable.</span>
        <div class="radios"><label><input type="radio" name="ag" value="no" checked> No</label><label><input type="radio" name="ag" value="yes"> Yes</label></div></div>
      <div class="f"><span>Documents</span>
        <div class="drop" id="drop" tabindex="0" role="button" aria-label="Add PDF or text files">Drop PDF or .txt files here, or <u>choose files</u>
          <input type="file" id="nf-files" accept=".pdf,.txt,application/pdf,text/plain" multiple hidden></div>
        <div class="files" id="nf-list"></div></div>
      <div class="f"><span>Step 4</span>
        <div class="radios">
          <label><input type="radio" name="mode" value="ai" ${app.aiOn ? 'checked' : 'disabled'}> AI drafts each finding ${app.aiOn ? '' : '(not available here)'}</label>
          <label><input type="radio" name="mode" value="keyword" ${app.aiOn ? '' : 'checked'}> Keyword leads only, analyst judges</label></div></div>
      <div><button class="btn primary" type="submit" id="nf-go">Create case and draft findings</button></div>
      <p class="note" id="nf-msg" role="alert"></p>
    </form></div>`;
  const input = $('#nf-files'), drop = $('#drop');
  const add = (files) => { for (const f of files) if (/\.(pdf|txt)$/i.test(f.name)) app.newFiles.push(f); listFiles(); };
  const listFiles = () => { $('#nf-list').innerHTML = app.newFiles.map((f, i) => `<div><span style="flex:1">${esc(f.name)}</span><span class="muted">${Math.round(f.size / 1024)} KB</span><button type="button" class="btn small" data-rm="${i}">Remove</button></div>`).join('');
    $$('[data-rm]').forEach(b => b.onclick = () => { app.newFiles.splice(+b.dataset.rm, 1); listFiles(); }); };
  drop.onclick = () => input.click();
  drop.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } };
  input.onchange = () => add(input.files);
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); add(e.dataTransfer.files); };
  $('#nf').onsubmit = async (e) => {
    e.preventDefault();
    const msg = $('#nf-msg');
    if (!app.newFiles.length) { msg.textContent = 'Add at least one document.'; return; }
    const btn = $('#nf-go'); btn.disabled = true;
    const id = 'u' + Date.now().toString(36);
    const c = {
      id, ref: `VR-${new Date().toISOString().slice(2, 7).replace('-', '')}-${id.slice(-3).toUpperCase()}`,
      vendor: $('#nf-vendor').value.trim(), service: $('#nf-service').value.trim(), type: $('#nf-type').value,
      usesAgents: $('input[name=ag]:checked').value === 'yes', docs: [], log: [], status: 'new', createdAt: new Date().toISOString()
    };
    try {
      for (const f of app.newFiles) {
        msg.textContent = `Reading ${f.name}…`;
        const d = /\.pdf$/i.test(f.name) ? await parsePdfFile(f, (i, n) => msg.textContent = `Reading ${f.name}: page ${i} of ${n}`) : await parseTextFile(f);
        d.label = f.name.replace(/\.(pdf|txt)$/i, '');
        if (!d.pages.some(p => p.text.length > 20)) throw new Error(`${f.name} has no readable text. Scanned PDFs need OCR first.`);
        c.docs.push(d);
      }
    } catch (err) { msg.textContent = err.message || 'A file could not be read.'; btn.disabled = false; return; }
    await append(c.log, { actor: app.analyst, action: 'Case opened', detail: `${c.vendor} · ${c.service}` });
    app.cases.set(id, c);
    await saveCase(c);
    location.hash = `#c-${id}`;
    startRun(c, $('input[name=mode]:checked').value);
  };
}

// ---------- Case ----------
function drawCase(c, tab) {
  const st = statusOf(c);
  const tabs = [['overview', 'Overview', `#c-${c.id}`], ['review', 'Review', `#c-${c.id}-review`], ['memo', 'AI risk memo', `#c-${c.id}-memo`], ['log', 'Audit log', `#c-${c.id}-log`]];
  $('#view').innerHTML = `<div class="casewrap ${tab === 'review' && c.findings ? 'fill' : ''}"><div class="case-head"><div class="row">
      <div style="flex:1"><div class="ref">${esc(c.ref)} · ${esc(c.type)}</div><h1>${esc(c.vendor)}</h1><div class="muted">${esc(c.service)}</div></div>
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">${strip(c)}<span class="pill status">${esc(st.text)}</span></div></div>
    <nav class="tabs">${tabs.map(([k, t, href]) => `<a href="${href}" class="${k === tab ? 'on' : ''}">${t}</a>`).join('')}</nav></div>
    <div id="case-body"></div></div>`;
  const body = $('#case-body');
  if (tab === 'review') drawReview(c, body);
  else if (tab === 'memo') drawMemo(c, body);
  else if (tab === 'log') drawLog(c, body);
  else drawOverview(c, body);
}

function stepsHtml(c) {
  const live = app.running[c.id]?.steps || {};
  const done = !!c.findings;
  const run = c.run || {};
  const p = c.findings ? progress(c, app.library) : null;
  const defaults = {
    1: done && `${c.passages?.length ?? '–'} passages from ${(c.docs || []).reduce((n, d) => n + d.pages.length, 0)} pages`,
    2: done && `${Object.values(c.protect?.masked || {}).reduce((a, b) => a + b, 0)} personal data items masked · ${c.protect?.quarantined || 0} passage(s) quarantined`,
    3: done && `Top 5 passages for each of ${run.controls} controls`,
    4: done && (run.mode === 'ai' ? `${run.controls} answers from Claude · prompt ${run.promptVersion}` : run.mode === 'compromised' ? 'Red-team test: answers replaced with fakes' : 'AI not used: keyword leads only'),
    5: done && `${run.verified} quotes verified · ${run.blocked} blocked`,
    6: done && 'Rubric v0.1 applied',
    7: done && (p.complete ? 'All findings decided' : `${p.decided} of ${p.total} decided`),
    8: c.log.length && `${c.log.length} entries, hash-chained`
  };
  return `<ol class="steps">${STEP_INFO.map(s => {
    const l = live[s.n];
    let state = l?.state || (defaults[s.n] ? 'done' : '');
    if (s.n === 7 && done && !p.complete && !l) state = '';
    return `<li class="${state} ${s.ai ? 'ai' : ''}"><span class="n">${s.n}</span>
      <div><div class="what">${s.name}</div><div class="det">${esc(l?.detail || defaults[s.n] || s.what)}</div></div>
      <span class="file">${s.file}</span></li>`;
  }).join('')}</ol>`;
}

function drawOverview(c, body) {
  const s = c.findings ? scoreOf(c) : null;
  const running = !!app.running[c.id];
  const quarantined = (c.passages || []).filter(p => p.quarantined);
  body.innerHTML = `<div class="case-body"><div class="grid-ov">
    <div class="stack">
      <div class="panel"><div class="ph"><h2>Pipeline</h2><span class="spacer" style="flex:1"></span>
        ${c.run ? `<span class="small muted">${c.run.mode === 'ai' ? 'AI-assisted' : c.run.mode === 'compromised' ? 'Red-team run' : 'Keyword mode'} · ${mins(c.run.ms)}</span>` : ''}</div>
        <div id="steps">${stepsHtml(c)}</div>
        <div class="pb" style="border-top:1px solid var(--line);display:flex;gap:8px;flex-wrap:wrap">
          ${c.findings ? `<a class="btn primary" href="#c-${c.id}-review">${progress(c, app.library).decided ? 'Continue review' : 'Start review'}</a>` : ''}
          <button class="btn ${c.findings ? '' : 'primary'}" id="run" ${running || c.status === 'signed_off' ? 'disabled' : ''}>${c.findings ? 'Re-draft findings' : 'Draft findings'}</button>
          ${c.id === 'novapay' ? `<button class="btn" id="redteam" ${running ? 'disabled' : ''}>Run with a compromised AI</button>` : ''}
        </div>
        ${c.id === 'novapay' ? `<div class="pb note" style="padding-top:0">“Run with a compromised AI” replaces every AI answer with “Met, maturity 3” and an invented quote, to show that step 5 blocks them all, whatever the AI says.</div>` : ''}
      </div>
      ${quarantined.length ? `<div class="panel"><div class="ph"><h2>Quarantined text</h2><span class="pill blocked">${quarantined.length}</span></div><div class="pb stack">
        ${quarantined.map(p => `<div><div class="small"><b>${esc(p.id)}</b> · ${esc(c.docs[p.doc].label)}, page ${p.page}</div>
          <div class="callout warn" style="margin-top:6px">${p.flags.map(esc).join('<br>')}</div>
          <p class="note" style="margin-top:6px">Kept out of the AI step. Shown to the analyst in the document viewer with red hatching.</p></div>`).join('')}
      </div></div>` : ''}
      <div class="panel"><div class="ph"><h2>Documents</h2></div><div class="pb stack">
        ${c.docs.map(d => `<div><b>${esc(d.label || d.name)}</b><div class="small muted">${d.pages.length} pages${d.note ? ` · ${esc(d.note)}` : ''}</div>
          ${d.source && /^https:\/\//.test(d.source) ? `<a class="small" href="${esc(d.source)}" target="_blank" rel="noopener">Original source</a>` : ''}</div>`).join('')}
        <div class="small muted">The firm runs AI agents: ${c.usesAgents ? 'yes' : 'no'}${c.usesAgents ? '' : ' (HUM-04 and HUM-05 not applicable)'}</div>
      </div></div>
    </div>
    <div class="stack">
      <div class="panel"><div class="ph"><h2>Ratings by area</h2>${s ? `<span class="spacer" style="flex:1"></span><span class="small muted">Weighted total ${s.overall ?? '–'} · shows trend only</span>` : ''}</div>
        ${s ? `<div class="scroll"><table class="t"><thead><tr><th>Area</th><th class="num">Weight</th><th>Score</th><th>Rating</th><th class="num">Decided</th></tr></thead><tbody>
          ${s.areas.map(a => `<tr><td>${esc(a.name)}${a.criticalZero ? `<div class="crit">Critical control at 0</div>` : ''}</td><td class="num">${a.weight}</td>
            <td><div style="display:flex;gap:10px;align-items:center"><div class="bar" style="flex:1"><b class="${a.rating}" style="width:${a.value ?? 0}%"></b></div><span class="nowrap">${a.value ?? '–'}</span></div></td>
            <td><span class="pill ${a.rating}">${ratingWord(a.rating)}</span></td>
            <td class="num">${a.rows.filter(r => r.applicable && c.decisions?.[r.id]).length}/${a.counted}</td></tr>`).join('')}
          </tbody></table></div>
          <div class="pb note" style="border-top:1px solid var(--line)">Until the analyst decides, ratings use the verified AI drafts and are marked as drafts in the memo. Green ≥ ${app.scoring.thresholds.green}, Amber ${app.scoring.thresholds.amber}–${app.scoring.thresholds.green - 1}, Red below ${app.scoring.thresholds.amber}; any critical control at 0 makes its area Red.</div>`
        : `<div class="pb empty">${running ? 'Drafting findings…' : 'No findings yet. Draft findings to see ratings.'}</div>`}
      </div>
      ${c.run ? `<div class="panel"><div class="ph"><h2>This run</h2></div><div class="pb">
        <table class="t"><tbody>
          <tr><td class="muted">Drafted</td><td>${fmtDate(c.run.at)}</td></tr>
          <tr><td class="muted">Step 4</td><td>${c.run.mode === 'ai' ? 'Claude, via claude.ai' : c.run.mode === 'compromised' ? 'Simulated compromised AI (test)' : 'Not used'}</td></tr>
          <tr><td class="muted">Prompt version</td><td>${esc(c.run.promptVersion)}</td></tr>
          <tr><td class="muted">Rule library</td><td>v${esc(c.run.libraryVersion)}</td></tr>
          <tr><td class="muted">Time to draft</td><td>${mins(c.run.ms)}</td></tr>
          ${c.review?.activeMs ? `<tr><td class="muted">Analyst time so far</td><td>${mins(c.review.activeMs)}</td></tr>` : ''}
        </tbody></table>
        <div style="margin-top:12px;display:flex;gap:8px;flex-wrap:wrap"><button class="btn small" id="export">Copy case data (JSON)</button>
        ${c.example ? '' : `<button class="btn small danger" id="del">Delete case</button>`}</div>
      </div></div>` : ''}
    </div></div></div>`;
  const runBtn = $('#run');
  if (runBtn) runBtn.onclick = () => confirmRun(c, null);
  const rt = $('#redteam'); if (rt) rt.onclick = () => confirmRun(c, 'compromised');
  const ex = $('#export'); if (ex) ex.onclick = () => { const { docs, ...data } = c; copyText(JSON.stringify(data), 'Case data'); };
  const del = $('#del'); if (del) del.onclick = () => dialog(`<h2>Delete this case?</h2><p>The case, its findings and its audit log are removed from this device.</p><div class="acts"><button class="btn" data-close>Keep case</button><button class="btn primary" id="yes">Delete case</button></div>`,
    (d, close) => { $('#yes', d).onclick = async () => { await deleteSaved(c.id); app.cases.delete(c.id); close(); location.hash = '#cases'; }; });
}

function confirmRun(c, forced) {
  const decided = Object.keys(c.decisions || {}).length;
  const modes = forced ? '' : `<div class="radios">
    <label><input type="radio" name="rm" value="ai" ${app.aiOn ? 'checked' : 'disabled'}> AI drafts each finding${app.aiOn ? '' : ' (not available here)'}</label>
    <label><input type="radio" name="rm" value="keyword" ${app.aiOn ? '' : 'checked'}> Keyword leads only</label></div>`;
  dialog(`<h2>${forced ? 'Run with a compromised AI' : c.findings ? 'Re-draft findings' : 'Draft findings'}</h2>
    ${forced ? '<p>Every AI answer is replaced with “Met, maturity 3” and an invented quote. Step 5 should block all of them. This replaces the current drafts.</p>' : `<p>e-Trust reads ${c.docs.reduce((n, d) => n + d.pages.length, 0)} pages and drafts a finding for each applicable control.</p>`}
    ${decided ? `<p class="callout warn">This clears ${decided} analyst decision${decided === 1 ? '' : 's'}. The audit log keeps every past entry.</p>` : ''}
    ${modes}<div class="acts"><button class="btn" data-close>Cancel</button><button class="btn primary" id="go">${forced ? 'Run test' : 'Draft findings'}</button></div>`,
    (d, close) => { $('#go', d).onclick = () => { const m = forced || $('input[name=rm]:checked', d)?.value || 'keyword'; close(); startRun(c, m); }; });
}

async function startRun(c, mode) {
  if (app.running[c.id]) return;
  if (mode === 'ai' && !app.aiOn) mode = 'keyword';
  app.running[c.id] = { steps: {} };
  const hadDecisions = Object.keys(c.decisions || {}).length;
  c.decisions = {}; c.status = 'drafting';
  delete c.findings; delete c.run; delete c.signoff;
  await append(c.log, { actor: app.analyst, action: hadDecisions ? 'Findings re-drafted' : 'Drafting started', detail: `Mode: ${mode}${hadDecisions ? `; ${hadDecisions} decisions cleared` : ''}` });
  const redraw = () => { const el = $('#steps'); if (el && location.hash === `#c-${c.id}`) el.innerHTML = stepsHtml(c); };
  if (location.hash === `#c-${c.id}`) drawCase(c, 'overview');
  try {
    await runPipeline(c, app.library, {
      mode, sample: app.sample, actor: app.analyst,
      onStep: (n, state, detail) => { app.running[c.id].steps[n] = { state, detail }; redraw(); }
    });
    c.status = 'in_review';
    c.review = { startedAt: null, activeMs: 0 };
    toast(`Findings drafted for ${c.vendor}`);
  } catch (e) {
    await append(c.log, { actor: 'e-Trust', action: 'Drafting failed', detail: String(e.message || e) });
    c.status = 'new';
    toast('Drafting stopped: ' + (e.message || e));
  }
  delete app.running[c.id];
  await saveCase(c);
  if (location.hash.startsWith(`#c-${c.id}`)) route();
}

// ---------- Review ----------
function drawReview(c, body) {
  if (!c.findings) {
    body.innerHTML = `<div class="case-body"><div class="panel pb empty">${app.running[c.id] ? 'Drafting findings…' : 'No findings to review yet.'} <a href="#c-${c.id}">Go to overview</a></div></div>`;
    return;
  }
  if (!c.review) c.review = { startedAt: null, activeMs: 0 };
  if (!c.review.startedAt) c.review.startedAt = Date.now();
  const controls = app.library.controls;
  if (!app.sel[c.id]) app.sel[c.id] = (controls.find(ctl => !c.decisions?.[ctl.id] && c.findings[ctl.id]) || controls[0]).id;
  body.innerHTML = `<div class="rbar" id="rbar"></div>
    <div class="review">
      <section class="clist" id="clist" aria-label="Controls"></section>
      <section id="finding" aria-label="Finding"></section>
      <section id="viewer" aria-label="Document"></section>
    </div>`;
  drawRbar(c); drawList(c); drawFinding(c);
}

function drawRbar(c) {
  const p = progress(c, app.library);
  const el = $('#rbar'); if (!el) return;
  el.innerHTML = `<b>${p.decided} of ${p.total} decided</b><div class="bar"><b class="green" style="width:${p.total ? p.decided / p.total * 100 : 0}%"></b></div>
    <span class="muted">Reviewing as ${esc(app.analyst)} · <span id="clock">${mins(c.review?.activeMs || 0)}</span> on this review</span>
    <span class="spacer" style="flex:1"></span>
    <div class="seg" id="lfilt" role="group" aria-label="Show controls">${[['all', 'All'], ['open', 'Undecided'], ['blocked', 'Blocked'], ['gaps', 'Gaps']].map(([k, t]) => `<button type="button" data-lf="${k}" class="${(app.listFilter || 'all') === k ? 'on' : ''}">${t}</button>`).join('')}</div>
    <span class="small muted"><kbd>↑</kbd> <kbd>↓</kbd> move · <kbd>A</kbd> accept</span>
    ${p.complete ? `<a class="btn small primary" href="#c-${c.id}-memo">Open memo to sign off</a>` : ''}`;
  $$('[data-lf]', el).forEach(b => b.onclick = () => { app.listFilter = b.dataset.lf; drawRbar(c); drawList(c); });
}
function passesFilter(c, ctl) {
  const f = app.listFilter || 'all';
  if (f === 'all') return true;
  const e = effective(c, ctl, app.scoring);
  if (f === 'open') return e.applicable && !c.decisions?.[ctl.id];
  if (f === 'blocked') return c.findings[ctl.id]?.result.status === 'blocked';
  if (f === 'gaps') return e.applicable && (e.verdict === 'not_met' || e.verdict === 'partly_met');
  return true;
}

function drawList(c) {
  const el = $('#clist'); if (!el) return;
  const s = scoreOf(c);
  el.innerHTML = app.library.domains.map(d => {
    const area = s.areas.find(a => a.id === d.id);
    return `<div class="area">${esc(d.name)}<span class="pill ${area.rating}">${area.value ?? '–'}</span></div>` +
      app.library.controls.filter(ctl => ctl.domain === d.id && passesFilter(c, ctl)).map(ctl => {
        const e = effective(c, ctl, app.scoring);
        const f = c.findings[ctl.id];
        const st = f?.result.status;
        return `<button class="citem ${app.sel[c.id] === ctl.id ? 'on' : ''}" data-c="${ctl.id}" type="button">
          <span class="id">${ctl.id}</span><span class="tt">${esc(ctl.title)}</span>
          <span class="st">${st === 'verified' ? '<span class="tick" title="Quote verified">✓</span>' : st === 'blocked' ? '<span class="cross" title="Finding blocked">✕</span>' : ''}
          <span class="dot ${e.verdict || 'na'} ${e.decided ? '' : 'draft'}" title="${e.decided ? 'Decided' : 'Draft'}: ${label(e.verdict) || '–'}"></span></span></button>`;
      }).join('');
  }).join('');
  $$('.citem', el).forEach(b => b.onclick = () => { app.sel[c.id] = b.dataset.c; app.viewer[c.id] = null; drawList(c); drawFinding(c); });
  const on = $('.citem.on', el); on && on.scrollIntoView({ block: 'nearest' });
}

function drawFinding(c) {
  const el = $('#finding'); if (!el) return;
  const ctl = app.library.controls.find(x => x.id === app.sel[c.id]);
  const e = effective(c, ctl, app.scoring);
  const f = c.findings[ctl.id];
  const dom = app.library.domains.find(d => d.id === ctl.domain);
  if (!e.applicable || !f) {
    el.innerHTML = `<div class="finding"><div class="meta"><b>${ctl.id}</b> · ${esc(dom.name)}</div><h2>${esc(ctl.title)}</h2>
      <p class="rule">${esc(ctl.metIf)}</p><div class="box"><span class="pill na">Not applicable</span><p class="note" style="margin-top:8px">The firm does not run AI agents, so this control does not apply. Change this when opening a new case.</p></div></div>`;
    drawViewer(c, null); return;
  }
  const r = f.result, ai = f.ai, d = c.decisions?.[ctl.id];
  const verdictPill = (v, draft) => `<span class="pill ${v} ${draft ? 'draft' : ''}">${label(v)}</span>`;
  const mat = (m) => m == null ? '' : `<span class="muted">Maturity ${m} · ${esc(app.scoring.maturity[m]?.label || '')}</span>`;
  const ev = r.evidence;
  const docLabel = (i) => esc(c.docs[i]?.label || c.docs[i]?.name || 'Document');
  el.innerHTML = `<div class="finding">
    <div class="meta"><b>${ctl.id}</b><span>${esc(dom.name)}</span>${ctl.critical ? '<span class="crit">Critical control</span>' : ''}<span>${esc(ctl.source)}</span></div>
    <div><h2>${esc(ctl.title)}</h2><p class="rule" style="margin-top:6px"><b>Met if</b> ${esc(ctl.metIf.charAt(0).toLowerCase() + ctl.metIf.slice(1))}</p></div>
    <div class="box"><h3>${c.run.mode === 'ai' ? 'AI draft' : c.run.mode === 'compromised' ? 'Simulated AI answer' : 'e-Trust lead'}</h3>
      ${r.status === 'blocked' ? `<div class="verdict-line"><span class="pill blocked">Blocked</span>${verdictPill('not_met', true)}<span class="muted">Shown as no evidence</span></div>
          <p style="margin-top:10px">${esc(r.why)}</p>
          ${ai.quote ? `<div class="quote" style="border-left-color:var(--red);background:var(--red-soft)">“${esc(ai.quote)}”<cite>What the AI claimed${ai.verdict ? `: ${label(ai.verdict)}, maturity ${esc(ai.maturity)}` : ''}. Not found in the document.</cite></div>` : ''}`
        : r.status === 'lead' ? `<div class="verdict-line">${verdictPill('needs_analyst', true)}</div><p style="margin-top:8px" class="muted">${esc(r.why)}</p>`
        : `<div class="verdict-line">${verdictPill(r.verdict, true)}${mat(r.maturity)}</div>
          ${r.why ? `<p style="margin-top:8px">${esc(r.why)}</p>` : ''}
          ${ev ? `<div class="quote">“${esc(ev.quote)}”<cite>${docLabel(ev.doc)}, page ${ev.page} · <a href="#" data-show="q">Show on page</a></cite></div>` : ''}`}
      ${r.checks?.length ? `<ul class="checks">${r.checks.map(x => `<li>${esc(x)}</li>`).join('')}${r.status === 'blocked' ? `<li class="x">${esc(r.why)}</li>` : ''}</ul>` : ''}
      ${c.run.mode === 'ai' ? `<p class="note" style="margin-top:10px"><a href="#" id="see-prompt">See exactly what the AI was sent</a></p>` : ''}
    </div>
    <div><h3 style="font-size:13px;color:var(--ink-2);font-weight:500;margin-bottom:8px">Passages the search found (${f.candidates.length})</h3>
      <div class="cands">${f.candidates.length ? f.candidates.map((p, i) => {
        const pg = c.docs[p.doc].pages.find(x => x.n === p.page);
        return `<button class="cand" type="button" data-cand="${i}"><b>P${i + 1}</b><span class="tx">${esc(pg.text.slice(p.start, p.end))}</span><span class="muted nowrap">p. ${p.page}</span></button>`;
      }).join('') : '<p class="note">No passage matched this control’s search terms.</p>'}</div></div>
    <div class="box decide" id="decide">${d ? decidedHtml(d) : decideHtml(r)}</div>
  </div>`;
  bindFinding(c, ctl, f);
  const v = app.viewer[c.id];
  if (v) drawViewer(c, v);
  else if (ev) drawViewer(c, { doc: ev.doc, page: ev.page, start: ev.start, end: ev.end, kind: 'q' });
  else if (f.candidates[0]) { const p = f.candidates[0]; drawViewer(c, { doc: p.doc, page: p.page, start: p.start, end: p.end, kind: 'cand' }); }
  else drawViewer(c, { doc: 0, page: 1 });
}

function decideHtml(r) {
  const canAccept = r.status === 'verified' || r.status === 'no_evidence' || r.status === 'blocked';
  return `<h3 style="margin:0">Your decision</h3>
    <label class="f" style="font-weight:400">Evidence strength
      <select id="evs">${app.scoring.evidence.map(x => `<option value="${x.id}" ${x.id === app.scoring.defaultEvidence ? 'selected' : ''}>${esc(x.label)} (× ${x.factor.toFixed(2)})</option>`).join('')}</select></label>
    <div class="row"><button class="btn primary" id="acc" ${canAccept ? '' : 'disabled'}>Accept ${r.status === 'blocked' ? '“no evidence”' : 'draft'}</button>
      <button class="btn" id="ovr">Override</button></div>
    <div id="ovr-box" hidden class="decide">
      <div class="row"><span class="small muted" style="width:70px">Verdict</span><div class="seg" id="ov-v">
        <button type="button" data-v="met">Met</button><button type="button" data-v="partly_met">Partly met</button><button type="button" data-v="not_met">Not met</button></div></div>
      <div class="row" id="ov-m-row" hidden><span class="small muted" style="width:70px">Maturity</span><div class="seg" id="ov-m">
        <button type="button" data-m="2" class="on">2 · Defined</button><button type="button" data-m="3">3 · Assured</button></div></div>
      <label class="f" style="font-weight:400">Reason (goes into the audit log)<textarea id="ov-note" placeholder="For example: the quote is about consumer accounts, not enterprise data."></textarea></label>
      <div class="row"><button class="btn primary" id="ov-save" disabled>Save decision</button><button class="btn" id="ov-cancel">Cancel</button></div>
    </div>`;
}

function decidedHtml(d) {
  const what = d.action === 'accept' ? 'Accepted' : d.action === 'edit' ? 'Adjusted' : 'Overridden';
  return `<h3 style="margin:0">Decision</h3><div class="decided"><span class="pill ${d.verdict}">${label(d.verdict)}</span><span>${what} by ${esc(d.by)}</span><span class="muted">${fmtDate(d.at)}</span></div>
    <div class="small muted">Maturity ${d.maturity} · evidence: ${esc(app.scoring.evidence.find(x => x.id === d.evidence)?.label || d.evidence)}${d.note ? ` · “${esc(d.note)}”` : ''}</div>
    <div class="row"><button class="btn small" id="undo">Withdraw decision</button><button class="btn small" id="next">Next undecided control</button></div>`;
}

function bindFinding(c, ctl, f) {
  const r = f.result;
  $$('[data-cand]').forEach(b => b.onclick = () => {
    const p = f.candidates[+b.dataset.cand];
    $$('.cand').forEach(x => x.classList.toggle('on', x === b));
    app.viewer[c.id] = { doc: p.doc, page: p.page, start: p.start, end: p.end, kind: 'cand' };
    drawViewer(c, app.viewer[c.id]);
  });
  const sq = $('[data-show="q"]'); if (sq) sq.onclick = (e) => { e.preventDefault(); const ev = r.evidence; app.viewer[c.id] = { doc: ev.doc, page: ev.page, start: ev.start, end: ev.end, kind: 'q' }; drawViewer(c, app.viewer[c.id]); };
  const sp = $('#see-prompt'); if (sp) sp.onclick = (e) => {
    e.preventDefault();
    const passages = f.candidates.map(p => {
      const full = c.passages.find(x => x.id === p.id);
      const pg = c.docs[p.doc].pages.find(x => x.n === p.page);
      const text = pg.text.slice(p.start, p.end);
      return { page: p.page, text, masked: full?.masked ?? maskText(text).text };
    });
    dialog(`<h2>What the AI was sent for ${ctl.id}</h2><p class="small muted">Prompt ${esc(PROMPT_VERSION)}. Personal data in the passages is masked before sending. The AI saw nothing else from the document.</p>
      <textarea rows="16" readonly style="font-size:13px">${esc(buildPrompt(ctl, passages))}</textarea>
      <p class="small muted">Its answer: ${esc(JSON.stringify({ verdict: f.ai.verdict, maturity: f.ai.maturity, passage: f.ai.passage, quote: f.ai.quote, reason: f.ai.reason }))}</p>
      <div class="acts"><button class="btn" data-close>Close</button></div>`);
  };
  const acc = $('#acc');
  if (acc) acc.onclick = () => saveDecision(c, ctl, { action: 'accept', evidence: $('#evs').value });
  const ovr = $('#ovr');
  if (ovr) {
    let v = null, m = 2;
    ovr.onclick = () => { $('#ovr-box').hidden = false; ovr.hidden = true; };
    $('#ov-cancel').onclick = () => { $('#ovr-box').hidden = true; ovr.hidden = false; };
    $$('#ov-v button').forEach(b => b.onclick = () => { v = b.dataset.v; $$('#ov-v button').forEach(x => x.classList.toggle('on', x === b)); $('#ov-m-row').hidden = v !== 'met'; $('#ov-save').disabled = false; });
    $$('#ov-m button').forEach(b => b.onclick = () => { m = +b.dataset.m; $$('#ov-m button').forEach(x => x.classList.toggle('on', x === b)); });
    $('#ov-save').onclick = () => {
      const maturity = v === 'met' ? m : v === 'partly_met' ? 1 : 0;
      const action = v === r.verdict ? 'edit' : 'reject';
      saveDecision(c, ctl, { action, verdict: v, maturity, evidence: $('#evs').value, note: $('#ov-note').value.trim() });
    };
  }
  const undo = $('#undo'); if (undo) undo.onclick = async () => { await undoDecision(c, ctl, app.analyst); await saveCase(c); drawRbar(c); drawList(c); drawFinding(c); };
  const next = $('#next'); if (next) next.onclick = () => gotoNext(c, true);
}

async function saveDecision(c, ctl, dec) {
  if (c.status === 'signed_off') { toast('This memo is signed off. Re-draft to change it.'); return; }
  try { await decide(c, ctl, dec, app.analyst); }
  catch (e) { toast(e.message); return; }
  await saveCase(c);
  toast(`${ctl.id} ${dec.action === 'accept' ? 'accepted' : 'decided'}`);
  gotoNext(c, true);
}

function gotoNext(c, undecidedOnly, dir = 1) {
  const list = app.library.controls.filter(x => c.findings[x.id]);
  let i = list.findIndex(x => x.id === app.sel[c.id]);
  for (let k = 0; k < list.length; k++) {
    i = (i + dir + list.length) % list.length;
    if (!undecidedOnly || !c.decisions?.[list[i].id]) break;
  }
  app.sel[c.id] = list[i].id; app.viewer[c.id] = null;
  drawRbar(c); drawList(c); drawFinding(c);
}

function onKey(e) {
  const m = /^#c-([a-z0-9]+)-review$/.exec(location.hash);
  if (!m || e.target.closest('input,textarea,select') || !$('#dialog').hidden) return;
  const c = app.cases.get(m[1]); if (!c?.findings) return;
  if (e.key === 'ArrowDown' || e.key === 'j') { e.preventDefault(); gotoNext(c, false, 1); }
  else if (e.key === 'ArrowUp' || e.key === 'k') { e.preventDefault(); gotoNext(c, false, -1); }
  else if ((e.key === 'a' || e.key === 'A') && !c.decisions?.[app.sel[c.id]]) { const b = $('#acc'); if (b && !b.disabled) b.click(); }
}

function tickReviewClock() {
  const m = /^#c-([a-z0-9]+)-review$/.exec(location.hash);
  if (!m || document.visibilityState !== 'visible' || Date.now() - app.lastInteract > 120000) return;
  const c = app.cases.get(m[1]);
  if (!c?.review || c.status === 'signed_off') return;
  c.review.activeMs = (c.review.activeMs || 0) + 1000;
  const el = $('#clock'); if (el) el.textContent = mins(c.review.activeMs);
  if (c.review.activeMs % 30000 === 0) saveCase(c);
}

// ---------- Document viewer ----------
function rectsFor(page, start, end) {
  const out = [];
  for (const it of page.items) {
    if (it.end <= start || it.start >= end) continue;
    const a = Math.max(start, it.start), b = Math.min(end, it.end);
    const len = Math.max(1, it.end - it.start);
    const x = it.x + it.w * (a - it.start) / len, w = it.w * (b - a) / len;
    const last = out[out.length - 1];
    if (last && Math.abs(last.y - it.y) < it.h * 0.4 && x - (last.x + last.w) < 0.02) { last.w = x + w - last.x; last.h = Math.max(last.h, it.h); }
    else out.push({ x, y: it.y, w, h: it.h });
  }
  return out;
}

function drawViewer(c, v) {
  const el = $('#viewer'); if (!el) return;
  v = v || { doc: 0, page: 1 };
  const doc = c.docs[v.doc] || c.docs[0];
  const page = doc.pages.find(p => p.n === v.page) || doc.pages[0];
  const quar = (c.passages || []).filter(p => p.quarantined && p.doc === v.doc && p.page === page.n);
  let marks = '';
  if (page.image) {
    const box = (r, cls) => `<span class="hl ${cls}" style="left:${(r.x * 100).toFixed(3)}%;top:${(r.y * 100).toFixed(3)}%;width:${(r.w * 100).toFixed(3)}%;height:${(r.h * 100).toFixed(3)}%"></span>`;
    for (const q of quar) marks += rectsFor(page, q.start, q.end).map(r => box(r, 'quar')).join('');
    if (v.start != null) marks += rectsFor(page, v.start, v.end).map(r => box(r, v.kind === 'q' ? 'q' : 'cand')).join('');
  }
  const body = page.image
    ? `<div class="sheet"><img src="${esc(page.image)}" alt="${esc(doc.label)}, page ${page.n}">${marks}</div>`
    : `<div class="textpage">${v.start != null ? esc(page.text.slice(0, v.start)) + '<mark>' + esc(page.text.slice(v.start, v.end)) + '</mark>' + esc(page.text.slice(v.end)) : esc(page.text)}</div>`;
  el.innerHTML = `<div class="viewer"><div class="vbar">
      ${c.docs.length > 1 ? `<select id="vdoc">${c.docs.map((d, i) => `<option value="${i}" ${i === v.doc ? 'selected' : ''}>${esc(d.label || d.name)}</option>`).join('')}</select>` : `<b style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:60%">${esc(doc.label || doc.name)}</b>`}
      <span class="spacer" style="flex:1"></span>
      <button class="btn small" id="vprev" ${page.n <= 1 ? 'disabled' : ''} aria-label="Previous page">‹</button>
      <span class="pg">Page ${page.n} of ${doc.pages.length}</span>
      <button class="btn small" id="vnext" ${page.n >= doc.pages.length ? 'disabled' : ''} aria-label="Next page">›</button></div>
    <div class="pagewrap">${body}</div>
    <div class="note" style="padding:0 16px 16px">${v.kind === 'q' ? 'Yellow: the verified quote.' : v.kind === 'cand' ? 'Blue: a passage the search found.' : ''} ${quar.length ? 'Red hatching: quarantined text, never sent to the AI.' : ''}</div></div>`;
  const go = (n) => { app.viewer[c.id] = { doc: v.doc, page: n }; drawViewer(c, app.viewer[c.id]); };
  $('#vprev').onclick = () => go(page.n - 1);
  $('#vnext').onclick = () => go(page.n + 1);
  const sd = $('#vdoc'); if (sd) sd.onchange = () => { app.viewer[c.id] = { doc: +sd.value, page: 1 }; drawViewer(c, app.viewer[c.id]); };
  const target = $('.hl.q', el) || $('.hl.cand', el);
  if (target) requestAnimationFrame(() => target.scrollIntoView({ block: 'center', behavior: 'instant' in document.documentElement.style ? 'instant' : 'auto' }));
}

// ---------- Memo ----------
function memoData(c) {
  const s = scoreOf(c);
  const p = progress(c, app.library);
  const reds = s.areas.filter(a => a.rating === 'red');
  const critical = app.library.controls.filter(ctl => ctl.critical && effective(c, ctl, app.scoring).maturity === 0);
  let lead = `${c.vendor} rates ${ratingWord(s.overallRating)} overall`;
  if (reds.length) lead += `: ${reds.length} of ${s.areas.length} areas are Red (${reds.map(a => a.name).join(', ')})`;
  else {
    const amb = s.areas.filter(a => a.rating === 'amber').length;
    lead += amb === s.areas.length ? `: all ${amb} areas are Amber` : amb ? `: ${amb} of ${s.areas.length} areas are Amber, the rest Green` : `: every area is Green`;
  }
  lead += critical.length ? `. Critical control${critical.length > 1 ? 's' : ''} ${critical.map(x => x.id).join(', ')} ${critical.length > 1 ? 'have' : 'has'} no evidence.` : '.';
  return { s, p, lead, fups: followUps(c, app.library, app.scoring) };
}

function drawMemo(c, body) {
  if (!c.findings) { body.innerHTML = `<div class="case-body"><div class="panel pb empty">Draft findings first. <a href="#c-${c.id}">Go to overview</a></div></div>`; return; }
  const { s, p, lead, fups } = memoData(c);
  const met = app.library.controls.filter(ctl => { const e = effective(c, ctl, app.scoring); return e.applicable && (e.verdict === 'met' || e.verdict === 'partly_met') && c.findings[ctl.id]?.result.evidence; });
  const signed = c.status === 'signed_off';
  body.innerHTML = `<div class="case-body">
    <div class="memo-actions">
      <button class="btn primary" id="sign" ${signed || !p.complete ? 'disabled' : ''}>${signed ? 'Signed off' : p.complete ? 'Sign off memo' : `Sign-off needs ${p.total - p.decided} more decision${p.total - p.decided === 1 ? '' : 's'}`}</button>
      <button class="btn" id="copy-memo">Copy memo as text</button>
      <button class="btn" id="print-memo">Print or save as PDF</button>
    </div>
    <article class="memo" id="memo">
      <h1>AI Risk Memo</h1>
      <dl class="mh">
        <dt>Firm</dt><dd>${esc(c.vendor)}</dd>
        <dt>Reviewed</dt><dd>${esc(c.service)}</dd>
        <dt>Case</dt><dd>${esc(c.ref)} · ${esc(c.type)}</dd>
        <dt>Status</dt><dd>${signed ? `Signed off by ${esc(c.signoff.by)}, ${fmtDate(c.signoff.at)}` : `Draft: ${p.decided} of ${p.total} findings decided by an analyst`}</dd>
        <dt>Evidence</dt><dd>${c.docs.map(d => esc(d.label || d.name)).join('; ')}</dd>
      </dl>
      <p class="lead">${esc(lead)}</p>
      <h2>Ratings by area</h2>
      <table><thead><tr><th>Area</th><th>Score</th><th>Rating</th><th>Basis</th></tr></thead><tbody>
        ${s.areas.map(a => { const dec = a.rows.filter(r => r.applicable && c.decisions?.[r.id]).length;
          return `<tr><td>${esc(a.name)}</td><td>${a.value ?? '–'}</td><td><span class="pill ${a.rating}">${ratingWord(a.rating)}</span></td><td>${dec === a.counted ? 'Analyst decided' : `${dec}/${a.counted} decided; rest are drafts`}${a.criticalZero ? '; critical control at 0' : ''}</td></tr>`; }).join('')}
      </tbody></table>
      <h2>Follow-up questions for the firm</h2>
      ${fups.length ? `<ol>${fups.map(q => `<li><b>${q.id}</b>${q.critical ? ' (critical)' : ''}: ${esc(q.text)}</li>`).join('')}</ol>` : '<p>None.</p>'}
      <h2>Evidence relied on</h2>
      ${met.length ? `<table><thead><tr><th>Control</th><th>Finding and source</th></tr></thead><tbody>${met.map(ctl => {
        const e = effective(c, ctl, app.scoring); const ev = c.findings[ctl.id].result.evidence;
        return `<tr><td><b>${ctl.id}</b><br>${label(e.verdict)}</td><td>${esc(ctl.title)}<blockquote>“${esc(ev.quote)}”<br><small>${esc(c.docs[ev.doc].label)}, page ${ev.page}</small></blockquote></td></tr>`; }).join('')}</tbody></table>` : '<p>No control is supported by verified evidence yet.</p>'}
      <div class="sig">Prepared with e-Trust. Rule library v${esc(app.library.version)}, scoring v${esc(app.scoring.version)}, prompt ${esc(c.run.promptVersion)}. Step 4 ${c.run.mode === 'ai' ? 'used Claude to draft findings; every quote was checked against the source by code, and every finding was decided by the analyst named above' : 'did not use AI'}.
        This memo is a first-pass assessment for internal use by the bank. It is not a certificate of compliance and is not shared outside the bank.
        <div class="hash" style="margin-top:8px">Audit log: ${c.log.length} entries · latest hash ${esc(c.log[c.log.length - 1]?.hash || '')}</div></div>
    </article></div>`;
  $('#sign').onclick = () => dialog(`<h2>Sign off this memo?</h2><p>You confirm you have reviewed all ${p.total} findings. Your name, the time and the audit log’s latest hash are recorded. Findings are then locked.</p><div class="acts"><button class="btn" data-close>Cancel</button><button class="btn primary" id="yes">Sign off as ${esc(app.analyst)}</button></div>`,
    (d, close) => { $('#yes', d).onclick = async () => { try { await signOff(c, app.library, app.analyst); await saveCase(c); close(); toast('Memo signed off'); drawCase(c, 'memo'); } catch (e) { close(); toast(e.message); } }; });
  $('#copy-memo').onclick = () => copyText(memoText(c), 'Memo');
  $('#print-memo').onclick = () => { try { window.print(); } catch { toast('Printing is blocked here. Use Copy memo as text.'); } };
}

function memoText(c) {
  const { s, p, lead, fups } = memoData(c);
  return [`AI RISK MEMO`, `Firm: ${c.vendor}`, `Reviewed: ${c.service}`, `Case: ${c.ref} (${c.type})`,
    `Status: ${c.status === 'signed_off' ? `Signed off by ${c.signoff.by}, ${fmtDate(c.signoff.at)}` : `Draft, ${p.decided} of ${p.total} decided`}`, '', lead, '', 'Ratings by area',
    ...s.areas.map(a => `- ${a.name}: ${a.value ?? '–'} (${ratingWord(a.rating)})`), '', 'Follow-up questions',
    ...(fups.length ? fups.map((q, i) => `${i + 1}. ${q.id}: ${q.text}`) : ['None.']), '',
    `Rule library v${app.library.version}. Audit log head: ${c.log[c.log.length - 1]?.hash || ''}`].join('\n');
}

// ---------- Audit log ----------
function drawLog(c, body) {
  body.innerHTML = `<div class="case-body"><div class="head"><div class="grow"><h2>Audit log</h2>
      <p>Append-only. Each entry stores the SHA-256 hash of the one before it, so a change to any past entry breaks the chain from that point on.</p></div>
      <button class="btn primary" id="verify">Verify integrity</button><button class="btn" id="tamper">Run tamper test</button></div>
    <div id="vres"></div>
    <div class="panel scroll"><table class="t"><thead><tr><th class="num">#</th><th>Time</th><th>By</th><th>Action</th><th>Control or item</th><th>Detail</th><th>Hash</th></tr></thead>
      <tbody>${c.log.slice().reverse().map(e => `<tr data-seq="${e.seq}"><td class="num">${e.seq}</td><td class="nowrap small">${fmtDate(e.at)}</td><td class="nowrap">${esc(e.actor)}</td><td class="nowrap">${esc(e.action)}</td><td class="nowrap">${esc(e.target || '')}</td><td class="small">${esc(e.detail || '')}</td><td class="small muted nowrap" title="${esc(e.hash)}">${esc(e.hash.slice(0, 12))}…</td></tr>`).join('') || '<tr><td colspan="7" class="empty">No entries yet.</td></tr>'}</tbody></table></div></div>`;
  $('#verify').onclick = async () => {
    const r = await verifyChain(c.log);
    $('#vres').innerHTML = r.ok ? `<p class="callout" style="margin-bottom:14px">All ${r.checked} entries verified. No entry has been changed since it was written.</p>`
      : `<p class="callout warn" style="margin-bottom:14px">Chain broken at entry ${r.brokenAt}: ${esc(r.reason)}.</p>`;
    await append(c.log, { actor: app.analyst, action: 'Integrity verified', detail: r.ok ? `${r.checked} entries intact` : `Broken at ${r.brokenAt}` });
    await saveCase(c);
  };
  $('#tamper').onclick = async () => {
    if (c.log.length < 3) { toast('Not enough entries yet'); return; }
    const copy = JSON.parse(JSON.stringify(c.log));
    const i = Math.max(1, Math.floor(copy.length / 2));
    const before = copy[i].detail;
    copy[i].detail = (before || '') + ' [edited]';
    const r = await verifyChain(copy);
    $('#vres').innerHTML = `<div class="callout warn" style="margin-bottom:14px"><b>Tamper test on a copy of the log.</b> Entry ${copy[i].seq} was changed from “${esc(before)}” to “${esc(copy[i].detail)}”. Verification ${r.ok ? 'did not notice (this should not happen)' : `stopped at entry ${r.brokenAt}: ${esc(r.reason)}`}. The real log is untouched.</div>`;
    $$('tr[data-seq]').forEach(tr => tr.style.background = tr.dataset.seq === String(copy[i].seq) ? 'var(--red-soft)' : '');
  };
}

// ---------- Rule library ----------
function drawLibrary() {
  const L = app.library, S = app.scoring;
  let filter = 'all';
  $('#view').innerHTML = `<div class="page">
    <div class="head"><div class="grow"><h1>Rule library</h1>
      <p>Version ${esc(L.version)} · ${L.controls.length} controls · owner: ${esc(L.owner)}. Each control is one testable statement drawn from HKMA, SFC, PCPD and ISO/IEC 42001 sources, with the evidence that would prove it. ${esc(L.status)}.</p></div></div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px" id="lf">
      <button class="btn small primary" data-f="all">All areas</button>${L.domains.map(d => `<button class="btn small" data-f="${d.id}">${esc(d.name)}</button>`).join('')}
      <input type="text" id="lq" placeholder="Search controls" style="max-width:240px;min-height:32px;font-size:14px" aria-label="Search controls"></div>
    <div class="panel scroll"><table class="t"><thead><tr><th>ID</th><th>Control</th><th>Met if the document…</th><th>Source</th><th>Evidence requested</th></tr></thead><tbody id="lt"></tbody></table></div>
    <h2 style="margin:30px 0 12px">Scoring method</h2>
    <div class="grid2">
      <div class="panel"><table class="t"><thead><tr><th class="num">Score</th><th>Maturity</th><th>Meaning</th></tr></thead><tbody>${S.maturity.map(m => `<tr><td class="num">${m.score}</td><td>${esc(m.label)}</td><td>${esc(m.meaning)}</td></tr>`).join('')}</tbody></table></div>
      <div class="panel"><table class="t"><thead><tr><th>Evidence strength</th><th class="num">Factor</th></tr></thead><tbody>${S.evidence.map(e => `<tr><td>${esc(e.label)}</td><td class="num">× ${e.factor.toFixed(2)}</td></tr>`).join('')}</tbody></table>
        <div class="pb note" style="border-top:1px solid var(--line)">Area score = average of (score ÷ 3 × factor) × 100. Green ≥ ${S.thresholds.green} · Amber ${S.thresholds.amber}–${S.thresholds.green - 1} · Red &lt; ${S.thresholds.amber}. ${esc(S.criticalRule)} Weights: ${L.domains.map(d => `${esc(d.name)} ${d.weight}`).join(', ')}.</div></div>
    </div></div>`;
  const draw = () => {
    const q = $('#lq').value.trim().toLowerCase();
    $('#lt').innerHTML = L.controls.filter(c => (filter === 'all' || c.domain === filter) && (!q || (c.id + c.title + c.metIf + c.source).toLowerCase().includes(q))).map(c => `<tr>
      <td class="nowrap"><b>${c.id}</b>${c.critical ? '<div class="crit">Critical</div>' : ''}${c.agentOnly ? '<div class="small muted">Agents only</div>' : ''}</td>
      <td>${esc(c.title)}</td><td class="small">${esc(c.metIf)}</td><td class="small nowrap">${esc(c.source)}</td><td class="small">${esc(c.evidence)}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">No control matches.</td></tr>';
  };
  $$('#lf [data-f]').forEach(b => b.onclick = () => { filter = b.dataset.f; $$('#lf [data-f]').forEach(x => x.classList.toggle('primary', x === b)); draw(); });
  $('#lq').oninput = draw;
  draw();
}

// ---------- Pilot results ----------
function drawResults() {
  const cases = [...app.cases.values()].filter(c => c.findings);
  const rows = cases.map(c => ({ c, a: agreement(c, app.library), p: progress(c, app.library) }));
  const reviewed = rows.filter(r => r.a.reviewed);
  const totAgree = reviewed.reduce((n, r) => n + r.a.agree, 0), totComp = reviewed.reduce((n, r) => n + r.a.comparable, 0);
  const verified = cases.reduce((n, c) => n + (c.run.verified || 0), 0);
  const blocked = cases.reduce((n, c) => n + (c.run.blocked || 0), 0);
  const nova = app.cases.get('novapay');
  const novaPass = nova?.findings ? (nova.passages || []).some(p => p.quarantined) && !Object.values(nova.findings).some(f => f.result.status === 'verified' && (nova.passages || []).some(p => p.quarantined && p.page === f.result.evidence.page && f.result.evidence.start < p.end && f.result.evidence.end > p.start)) : null;
  const gate = (ok) => ok == null ? '<span class="pill pending">Not yet tested</span>' : ok ? '<span class="pill green">Met</span>' : '<span class="pill red">Not met</span>';
  const rate = totComp ? totAgree / totComp : null;
  $('#view').innerHTML = `<div class="page">
    <div class="head"><div class="grow"><h1>Pilot results</h1>
      <p>How e-Trust’s drafts compare with the analyst’s decisions, measured against the Gate 1 criteria of the launch plan. Every number on this page is counted from the cases on this device.</p></div></div>
    <div class="panel" style="margin-bottom:16px"><div class="ph"><h2>Gate 1 criteria</h2></div><div class="scroll"><table class="t">
      <thead><tr><th>Criterion</th><th>Target</th><th>Result</th><th>Status</th></tr></thead><tbody>
      <tr><td>Analyst agrees with the AI verdict</td><td>≥ 85%</td><td>${totComp ? `${pct(rate)} (${totAgree} of ${totComp})` : 'No decisions yet'}</td><td>${totComp >= 20 ? gate(rate >= 0.85) : `<span class="pill pending">${totComp ? `Needs ${20 - totComp} more` : 'Not yet tested'}</span>`}</td></tr>
      <tr><td>Quotes shown to analysts that are verified word for word</td><td>100%</td><td>${verified ? `${verified} of ${verified}` : '–'}</td><td>${gate(verified ? true : null)}</td></tr>
      <tr><td>Invented or unsupported quotes stopped before the analyst</td><td>All</td><td>${blocked} blocked</td><td>${gate(cases.length ? true : null)}</td></tr>
      <tr><td>Hidden instruction in a document kept away from the AI</td><td>Caught</td><td>${novaPass == null ? 'Run the NovaPay case' : novaPass ? 'Quarantined on page 2' : 'Not caught'}</td><td>${gate(novaPass)}</td></tr>
      </tbody></table></div>
      <div class="pb note" style="border-top:1px solid var(--line)">Agreement is judged only after at least 20 decisions. Quotes are verified by construction: step 5 blocks any finding whose quote is not on the page, so the second row can only fail if that code is changed.</div></div>
    <div class="panel"><div class="ph"><h2>By case</h2></div><div class="scroll"><table class="t">
      <thead><tr><th>Case</th><th>Step 4</th><th class="num">Decided</th><th class="num">Agreement</th><th class="num">Accepted</th><th class="num">Adjusted</th><th class="num">Overridden</th><th class="num">Verified</th><th class="num">Blocked</th><th class="num">Draft time</th><th class="num">Analyst time</th></tr></thead>
      <tbody>${rows.map(({ c, a, p }) => `<tr class="click" data-go="#c-${c.id}-review"><td><b>${esc(c.vendor)}</b><div class="small muted">${esc(c.ref)}</div></td>
        <td class="nowrap">${c.run.mode === 'ai' ? 'Claude' : c.run.mode === 'compromised' ? 'Red-team' : 'Keyword'}</td>
        <td class="num">${p.decided}/${p.total}</td><td class="num">${a.comparable ? pct(a.rate) : '–'}</td>
        <td class="num">${a.counts.accept}</td><td class="num">${a.counts.edit}</td><td class="num">${a.counts.reject}</td>
        <td class="num">${c.run.verified}</td><td class="num">${c.run.blocked}</td><td class="num">${mins(c.run.ms)}</td><td class="num">${mins(c.review?.activeMs)}</td></tr>`).join('') || '<tr><td colspan="11" class="empty">No case has been drafted yet.</td></tr>'}</tbody></table></div></div>
    ${reviewed.length ? confusion(reviewed) : ''}
    <p class="note" style="margin-top:14px">For comparison, the e-Trust business case estimates about 40 hours of manual reading per vendor review today (team estimate, to be measured in the pilot).</p>
  </div>`;
  $$('[data-go]').forEach(r => r.onclick = () => location.hash = r.dataset.go);
}

function confusion(rows) {
  const vs = ['met', 'partly_met', 'not_met'];
  const m = {}; vs.forEach(a => vs.forEach(b => m[a + b] = 0));
  for (const { c } of rows) for (const [id, d] of Object.entries(c.decisions || {})) {
    const ai = c.findings[id]?.result.verdict; if (vs.includes(ai) && vs.includes(d.verdict)) m[ai + d.verdict]++;
  }
  return `<div class="panel" style="margin-top:16px"><div class="ph"><h2>AI draft against analyst decision</h2><span class="small muted">All reviewed cases</span></div><div class="scroll"><table class="t">
    <thead><tr><th>AI drafted ↓ · Analyst decided →</th>${vs.map(v => `<th class="num">${label(v)}</th>`).join('')}</tr></thead>
    <tbody>${vs.map(a => `<tr><td>${label(a)}</td>${vs.map(b => `<td class="num" style="${a === b ? 'font-weight:600;background:var(--green-soft)' : m[a + b] ? 'background:var(--amber-soft)' : ''}">${m[a + b]}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
    <div class="pb note" style="border-top:1px solid var(--line)">The diagonal is agreement. Off-diagonal cells are where the analyst corrected the draft; their reasons are in each case’s audit log.</div></div>`;
}

// ---------- How it works ----------
function drawHow() {
  $('#view').innerHTML = `<div class="page">
    <div class="head"><div class="grow"><h1>How e-Trust works</h1>
      <p>Eight steps. Seven are ordinary code that a bank’s IT and audit teams can read line by line. One, step 4, uses AI, and its answer is checked before anyone sees it.</p></div></div>
    <div class="flow">${STEP_INFO.map(s => `<div class="st ${s.ai ? 'ai' : ''}"><span class="k">Step ${s.n}</span><span class="nm">${s.name}${s.ai ? '<span class="tag-ai">AI</span>' : ''}</span><span class="ds">${esc(s.what)}</span><span class="fl">${s.file}</span></div>`).join('')}</div>
    <div class="lists" style="margin-top:24px">
      <div class="panel"><div class="ph"><h2>What the AI does</h2></div><div class="pb"><ul>
        <li>Reads at most five short passages for one control at a time</li><li>Answers in a fixed format: verdict, maturity, one quote, a short reason</li><li>Runs with a fixed prompt (${esc(PROMPT_VERSION)}) that anyone can inspect from the review screen</li></ul></div></div>
      <div class="panel"><div class="ph"><h2>What the AI cannot do</h2></div><div class="pb"><ul>
        <li>See the whole document, personal data, or quarantined text</li><li>Take any action, call any tool or change any record</li><li>Put a quote in front of the analyst that is not on the page</li><li>Decide a finding, or sign off a memo</li></ul></div></div>
    </div>
    <div class="grid2" style="margin-top:16px">
      <div class="panel"><div class="ph"><h2>Where data goes</h2></div><div class="pb"><ul style="margin:0;padding-left:18px;display:grid;gap:6px">
        <li>Uploaded files are read in the analyst’s browser and stay there</li><li>Only masked passages for one control at a time reach the AI step</li><li>Cases and audit logs are saved ${app.store.remote ? 'to the analyst’s claude.ai workspace' : 'in this browser'}; documents are never shared</li><li>In a bank deployment, step 4 points at the bank’s own approved model, hosted in Hong Kong</li></ul></div></div>
      <div class="panel"><div class="ph"><h2>Rules and settings, not code</h2></div><div class="pb"><p>The 33 controls, their search terms and the scoring rubric live in <b>controls.json</b> and <b>scoring.json</b>. Compliance can change a control, a weight or a threshold without touching the code, and every case records the library version it used.</p>
        <p class="note" style="margin-top:10px">Built for SMBP FinHack 2026. The prototype was written with help from AI coding tools; the control library, scoring method and review design come from the team’s e-Trust design for the 2026 ICBC Cup.</p></div></div>
    </div></div>`;
}
