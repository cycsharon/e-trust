// The screens of the guided review. This file draws the interface and
// connects it to the numbered pipeline files. It makes no decisions about evidence.
import { toPassages } from './1-parse.js';
import { protect, maskText } from './2-protect.js';
import { runPipeline, label } from './pipeline.js';
import { buildPrompt, PROMPT_VERSION } from './4-judge.js';
import { scoreCase } from './6-score.js';
import { effective, decide, undoDecision, progress, agreement, followUps, signOff } from './7-review.js';
import { append, verifyChain } from './8-audit.js';
import { initStore, saveCase, listSaved, deleteSaved } from './store.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = (iso) => iso ? new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–';
const fmtDay = (iso) => iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '–';
const dur = (ms) => ms == null ? '–' : ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))} sec` : `${Math.round(ms / 60000)} min`;
const pct = (x) => x == null ? '–' : `${Math.round(x * 100)}%`;
const wait = (ms) => new Promise(r => setTimeout(r, ms));

const STEPS = [
  { key: 'choose', name: 'Choose a vendor' },
  { key: 'read', name: 'Read & protect' },
  { key: 'draft', name: 'AI drafts', ai: true },
  { key: 'check', name: 'Code checks' },
  { key: 'decide', name: 'You decide' },
  { key: 'signoff', name: 'Sign off' }
];
const PIPE = [
  { n: 1, name: 'Parse', file: '1-parse.js', what: 'Reads every page. Each passage keeps its file, page and position.' },
  { n: 2, name: 'Protect', file: '2-protect.js', what: 'Masks personal data. Quarantines text that gives orders to an AI or is hidden from people.' },
  { n: 3, name: 'Find', file: '3-search.js', what: 'BM25 keyword search picks the five most relevant passages for each control.' },
  { n: 4, name: 'Judge', file: '4-judge.js', what: 'The AI rates one control at a time and copies one supporting sentence, in a fixed format.', ai: true },
  { n: 5, name: 'Verify', file: '5-verify.js', what: 'Checks the quote is on that page, word for word. If not, the finding is blocked.' },
  { n: 6, name: 'Score', file: '6-score.js', what: 'The bank’s rubric turns maturity and evidence into Red, Amber or Green per area.' },
  { n: 7, name: 'Approve', file: '7-review.js', what: 'The analyst accepts or overrides every finding.' },
  { n: 8, name: 'Audit log', file: '8-audit.js', what: 'Every action is chained with SHA-256, so any later change is detected.' }
];

const app = {
  library: null, scoring: null, examples: [], exDocs: {}, exRecorded: {},
  cases: new Map(), sample: null, aiOn: false, store: { remote: false },
  analyst: '', running: {}, sel: {}, viewer: {}, listFilter: 'all', lastInteract: Date.now(),
  pick: null, files: []
};

// ---------- start-up ----------
init();

async function init() {
  try { app.analyst = localStorage.getItem('etrust.analyst') || ''; } catch {}
  [app.library, app.scoring, app.examples] = await Promise.all([
    fetchJson('controls.json'), fetchJson('scoring.json'), fetchJson('examples.json')
  ]);
  await Promise.all(app.examples.filter(m => m.bundled !== false).map(async (m) => {
    try {
      const d = await fetchJson(`${m.id}-doc.json`);
      d.label = m.docLabel; d.note = m.docNote; d.source = m.source;
      for (const p of d.pages) p.image = `${m.id}-${p.image}`;
      app.exDocs[m.id] = d;
    } catch { /* not bundled in this copy */ }
    if (m.recorded) { try { const r = await fetch(`${m.id}-ai-answers.json`); if (r.ok) app.exRecorded[m.id] = await r.json(); } catch {} }
  }));
  app.store = await initStore();
  for (const c of await listSaved()) {
    if (c.exampleId) { const d = app.exDocs[c.exampleId]; if (!d || c.docSig !== docSig(d)) continue; c.docs = [d]; }
    if (!c.docs || !c.docs.length) continue;
    app.cases.set(c.id, c);
  }
  window.addEventListener('hashchange', route);
  ['pointerdown', 'keydown'].forEach(ev => document.addEventListener(ev, () => app.lastInteract = Date.now(), { passive: true }));
  document.addEventListener('keydown', onKey);
  $$('[data-drawer]').forEach(b => b.onclick = () => openDrawer(b.dataset.drawer));
  setInterval(tickClock, 1000);
  route();
  detectAI();
}

async function detectAI() {
  try {
    if (window.claude && typeof window.claude.use === 'function') {
      app.sample = await Promise.race([window.claude.use('sample'), wait(10000).then(() => null)]);
    }
  } catch { app.sample = null; }
  app.aiOn = typeof app.sample === 'function';
  const el = $('#ai-pill');
  el.className = 'ai-pill ' + (app.aiOn ? 'on' : 'off');
  const hasRec = Object.keys(app.exRecorded || {}).length > 0;
  el.textContent = app.aiOn ? 'AI step connected' : hasRec ? 'Recorded Claude runs' : 'AI step not connected';
  el.title = app.aiOn ? 'Step 3 calls Claude live' : hasRec ? 'Live AI is off on this copy. Step 3 replays real Claude answers, re-checked live by code.' : '';
  if (/-draft$/.test(location.hash)) route();
}

async function fetchJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Could not load ${url}`);
  return r.json();
}

// ---------- routing ----------
function route() {
  const h = location.hash.replace(/^#/, '') || 'start';
  const m = /^r-([a-z0-9]+)-(read|draft|check|decide|signoff)$/.exec(h);
  const view = $('#view');
  closeDrawer();
  if (m) {
    const c = app.cases.get(m[1]);
    if (!c) { location.hash = '#choose'; return; }
    const idx = STEPS.findIndex(s => s.key === m[2]);
    if (idx > (c.stage ?? 1)) { location.hash = `#r-${c.id}-${STEPS[c.stage ?? 1].key}`; return; }
    drawStepper(c, idx);
    chip(c);
    ({ read: drawRead, draft: drawDraft, check: drawCheck, decide: drawDecide, signoff: drawSignoff })[m[2]](c);
  } else if (h === 'choose') {
    drawStepper(null, 0); chip(null); drawChoose();
  } else {
    $('#stepper').hidden = true; $('#actions').hidden = true; chip(null); drawWelcome();
  }
  window.scrollTo(0, 0);
  view.focus({ preventScroll: true });
}

function drawStepper(c, now) {
  const el = $('#stepper'); el.hidden = false;
  const reached = c ? (c.stage ?? 1) : 0;
  el.innerHTML = `<ol>${STEPS.map((s, i) => {
    const cls = [i < now || (c && i <= reached && i !== now) ? 'done' : '', i === now ? 'now' : ''].join(' ');
    const href = i === 0 ? '#choose' : c && i <= reached ? `#r-${c.id}-${s.key}` : null;
    const inner = `<span class="n">${i < now || (c && i <= reached && i !== now) ? '✓' : i + 1}</span><span class="t">${s.name}${s.ai ? '<span class="tag-ai">AI</span>' : ''}</span>`;
    return `<li class="${cls}">${href && i !== now ? `<a href="${href}">${inner}</a>` : `<span class="s" ${i === now ? 'aria-current="step"' : ''}>${inner}</span>`}</li>`;
  }).join('')}</ol>`;
}

function chip(c) {
  const el = $('#case-chip');
  if (!c) { el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = `Reviewing <b>${esc(c.vendor)}</b>`;
}

function actions({ back, hint, next, nextLabel, nextDisabled, extra }) {
  const el = $('#actions'); el.hidden = false;
  el.innerHTML = `<div class="in">
    ${back ? `<a class="btn ghost" href="${back}">← Back</a>` : ''}
    <p class="hint">${hint || ''}</p>${extra || ''}
    ${next ? `<button class="btn go" id="next" ${nextDisabled ? 'disabled' : ''}>${nextLabel} →</button>` : ''}</div>`;
  if (next) $('#next').onclick = next;
}

function advance(c, key) {
  const idx = STEPS.findIndex(s => s.key === key);
  c.stage = Math.max(c.stage ?? 1, idx);
  saveCase(c);
  location.hash = `#r-${c.id}-${key}`;
}

// ---------- small UI helpers ----------
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 2600);
}
function dialog(html, bind, cls = '') {
  const d = $('#dialog');
  d.innerHTML = `<div class="cardd ${cls}" role="dialog" aria-modal="true">${html}</div>`;
  d.hidden = false;
  const close = () => { d.hidden = true; d.innerHTML = ''; };
  d.onclick = (e) => { if (e.target === d) close(); };
  $$('[data-close]', d).forEach(b => b.onclick = close);
  bind && bind(d, close);
  const first = $('input,textarea,.btn.go', d); first && first.focus();
}
async function copyText(text, what) {
  try { await navigator.clipboard.writeText(text); toast(`${what} copied`); }
  catch {
    dialog(`<h2>Copy ${esc(what.toLowerCase())}</h2><p class="muted">Copying is blocked here. Select the text and copy it.</p><textarea rows="12" readonly>${esc(text)}</textarea><div class="acts"><button class="btn" data-close>Close</button></div>`,
      (d) => { const ta = $('textarea', d); ta.focus(); ta.select(); });
  }
}
const ICON_INFO = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="currentColor" opacity=".15"/><path d="M12 10.5v6M12 7.2v.1" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>`;
const why = (html) => `<div class="note"><p>${html}</p></div>`;
const ratingWord = (r) => ({ green: 'Green', amber: 'Amber', red: 'Red', pending: 'Pending' }[r] || r);
const findingsFor = (c) => { const o = {}; for (const ctl of app.library.controls) o[ctl.id] = effective(c, ctl, app.scoring); return o; };
const scoreOf = (c) => scoreCase(app.library, app.scoring, findingsFor(c));
const docSig = (d) => `${d.pages.length}:${d.pages.reduce((n, p) => n + p.text.length, 0)}`;
const docName = (c, i) => esc(c.docs[i]?.label || c.docs[i]?.name || 'Document');

// ---------- Welcome ----------
function drawWelcome() {
  $('#view').innerHTML = `
  <section class="intro"><div class="in">
    <div>
      <p class="k">For third-party risk, compliance and procurement teams at Hong Kong banks</p>
      <h1>Due diligence on a vendor’s AI, with every finding traced to its source</h1>
      <p class="sub">e-Trust reads a vendor’s AI policies and contracts against 33 Hong Kong controls. It drafts each finding with the exact sentence and page that support it, blocks anything it cannot prove, and leaves every decision to your analyst.</p>
      <div class="ctas"><a class="btn go" href="#choose">Start a review</a><button class="btn" type="button" data-drawer="how">How it works</button><button class="btn ghost" type="button" data-drawer="library">View the 33 controls</button></div>
    </div>
    <div class="preview" aria-label="Example of a finding in e-Trust">
      <div class="pbar"><b>Lumen Credit Analytics Ltd</b><span>Step 5 of 6: You decide</span></div>
      <div class="pgrid">
        <div class="pf">
          <span class="id">DAT-03, critical control</span>
          <b class="t">AI providers barred from training on client data</b>
          <span class="pill met draft">AI draft: Met</span>
          <div class="q">“We never use a client bank’s data to train or improve models for any other client.”</div>
          <span class="ok">✓ Found on page 4, word for word</span>
          <div class="row"><span class="btn go">Accept</span><span class="btn">Override</span></div>
        </div>
        <div class="pp">
          <div class="ph"><span>Lumen Credit Analytics Ltd</span><span>LCA-POL-AI-001</span></div>
          <h4>5. Data management and privacy</h4>
          <p><b>5.1</b> Each model has a data sheet that lists the personal data it uses, the purpose for which it is used and the lawful basis for that use.</p>
          <p><b>5.2</b> Names, HKID numbers and contact details are removed before data reaches our models.</p>
          <p><b>5.3</b> <span class="mk">We never use a client bank’s data to train or improve models for any other client.</span> Our AI providers are contractually barred from training on client data or retaining it.</p>
          <p><b>5.4</b> Client data is kept only as long as set out in the retention schedule below.</p>
        </div>
      </div>
    </div>
  </div></section>
  <section class="sec"><h2>The problem</h2><p class="sub">Banks remain accountable for the AI inside the services they buy. Checking it today is slow, manual and hard to evidence.</p>
    <div class="metrics">
      <div><span class="figure">~40 hours</span><b>Of reading per vendor review</b><p>A risk officer works through policies, contracts and test reports by hand. Team estimate, to be measured in a pilot.</p></div>
      <div><span class="figure">33</span><b>Controls in the Hong Kong library</b><p>Drawn from HKMA, SFC, PCPD and ISO/IEC 42001 sources, each written as one testable statement with the evidence that proves it.</p></div>
      <div><span class="figure">0</span><b>Unverified quotes reach the analyst</b><p>If a quote is not on the cited page word for word, the finding is blocked, whatever the AI said.</p></div>
    </div></section>
  <section class="sec"><h2>How a review works</h2><p class="sub">Six steps. Only step 3 uses AI, and code checks its work before anyone sees it.</p>
    <div class="process">
      <div><span class="n">Step 1</span><h3>Choose a vendor</h3><p>Pick one of three sample vendors, each with a full document pack.</p></div>
      <div><span class="n">Step 2</span><h3>Read & protect</h3><p>Pages are read; personal data is masked; hidden instructions are quarantined.</p></div>
      <div class="ai"><span class="n">Step 3<span class="tag-ai">AI</span></span><h3>AI drafts</h3><p>For each control, the AI reads five passages and drafts a verdict with one quote.</p></div>
      <div><span class="n">Step 4</span><h3>Code checks</h3><p>Quotes are matched against the page. Anything unproven is blocked.</p></div>
      <div><span class="n">Step 5</span><h3>You decide</h3><p>The analyst accepts or overrides each finding beside the highlighted page.</p></div>
      <div><span class="n">Step 6</span><h3>Sign off</h3><p>An AI risk memo with ratings, vendor questions and a tamper-evident log.</p></div>
    </div></section>
  <section class="sec"><h2>Safeguards</h2><p class="sub">The AI is one component with a narrow job. Everything around it is ordinary code that IT and audit can read.</p>
    <div class="twocol">
      <div class="card pad"><h3>The AI may</h3><ul class="ticks y"><li>Read five short, masked passages for one control at a time</li><li>Draft a verdict and copy one supporting sentence</li><li>Answer only in a fixed format that anyone can inspect</li></ul></div>
      <div class="card pad"><h3>The AI may not</h3><ul class="ticks n"><li>See personal data, the whole document or quarantined text</li><li>Show the analyst a quote that is not on the page</li><li>Decide a finding or sign the memo</li></ul></div>
    </div></section>
  <section class="sec"><h2>Regulatory basis</h2><p class="sub">Each control cites the source it comes from. The library is a v0.1 draft for discussion and needs Compliance sign-off before use.</p>
    <div class="card scroll"><table class="t"><thead><tr><th>Source</th><th>What it contributes</th><th class="num">Controls citing it</th></tr></thead><tbody>
      ${[['HKMA', 'Guidance on the use of AI by authorized institutions: governance, data, validation, third parties, human oversight, consumer protection'], ['SFC', 'Expectations for licensed corporations using generative AI'], ['PCPD', 'Model personal data protection framework for AI, and the Data Protection Principles'], ['ISO/IEC 42001', 'AI management system controls (Annex A)']].map(([k, v]) => `<tr><td><b>${k}</b></td><td>${v}</td><td class="num">${app.library.controls.filter(c => c.source.includes(k === 'ISO/IEC 42001' ? 'ISO' : k) || (k === 'PCPD' && c.source.includes('DPP'))).length}</td></tr>`).join('')}
    </tbody></table></div></section>
  <div class="foot"><span>e-Trust prototype, built for SMBP FinHack 2026. Sample vendors are fictional.</span><span>Rule library v${esc(app.library.version)}, ${app.library.controls.length} controls</span></div>`;
  $$('#view [data-drawer]').forEach(b => b.onclick = () => openDrawer(b.dataset.drawer));
}

// ---------- Step 1 · Choose ----------
function drawChoose() {
  const samples = app.examples.filter(m => m.group === 'sample' && app.exDocs[m.id]);
  const real = app.examples.filter(m => m.group === 'real' && app.exDocs[m.id]);
  const tagCls = (t) => /security/i.test(t) ? 'red' : /mature/i.test(t) ? 'green' : /weak/i.test(t) ? 'amber' : 'grey';
  const row = (m) => { const d = app.exDocs[m.id]; return `<button class="vrow ${app.pick === m.id ? 'on' : ''}" type="button" data-pick="${m.id}" aria-pressed="${app.pick === m.id}">
      <span class="radio"></span><img src="${esc(d.pages[0].image)}" alt="">
      <span class="info"><h3>${esc(m.vendor)}</h3><span class="svc">${esc(m.service)}</span><span class="doc">${esc(m.docLabel)}, ${d.pages.length} pages</span>${m.story ? `<span class="story">${esc(m.story)}</span>` : ''}</span>
      <span class="side"><span class="pill ${tagCls(m.tag)}">${esc(m.tag)}</span>${m.pdf ? `<a href="${esc(m.pdf)}" target="_blank" rel="noopener" data-stop>Open PDF</a>` : m.source ? `<a href="${esc(m.source)}" target="_blank" rel="noopener" data-stop>Source</a>` : ''}</span></button>`; };
  $('#view').innerHTML = `<div class="wrap">
    <div class="lede"><span class="k">Step 1 of 6</span><h1>Choose what to review</h1>
      <p>Pick one of the prepared sample vendors. Each comes with a realistic document pack you can open as a PDF.</p></div>
    <div class="vlist">${samples.map(row).join('')}</div>
    ${real.length ? `<details class="more" ${real.some(m => m.id === app.pick) ? 'open' : ''}><summary>Also available: published AI documents from ${real.length} real firms</summary><div class="vlist" style="margin-top:12px">${real.map(row).join('')}</div></details>` : ''}
    <div id="details" style="margin-top:26px"></div>
  </div>`;
  $$('[data-pick]').forEach(b => b.onclick = (e) => { if (e.target.closest('[data-stop]')) return; app.pick = b.dataset.pick; drawChoose(); $('#details').scrollIntoView({ block: 'start', behavior: 'smooth' }); });
  drawDetails();
}

function drawDetails() {
  const el = $('#details');
  const m = app.examples.find(x => x.id === app.pick);
  if (!m) { el.innerHTML = ''; actions({ back: '#start', hint: 'Pick a vendor above to continue.', next: () => {}, nextLabel: 'Read the documents', nextDisabled: true }); return; }
  el.innerHTML = `<div class="card"><div class="chead"><h2>Case details</h2><span class="muted small">Recorded in the memo and the audit log</span></div><div class="cbody"><div class="details">
      <label class="f">Firm<input type="text" id="d-vendor" value="${esc(m?.vendor || '')}" placeholder="Firm name"></label>
      <label class="f">Product or service under review<input type="text" id="d-service" value="${esc(m?.service || '')}" placeholder="For example, AI credit-scoring API"></label>
      <div class="f"><span>Does the firm run AI agents that act for customers?</span><span class="hint">If no, the two agent controls are marked not applicable.</span>
        <div class="radios"><label><input type="radio" name="ag" value="no" ${m?.usesAgents ? '' : 'checked'}> No</label><label><input type="radio" name="ag" value="yes" ${m?.usesAgents ? 'checked' : ''}> Yes</label></div></div>
      <label class="f">Reviewing analyst<span class="hint">Recorded against every decision in the audit log.</span><input type="text" id="d-analyst" value="${esc(app.analyst)}" placeholder="For example, Grace Lau" maxlength="60"></label>
    </div></div></div>`;
  actions({ back: '#start', hint: 'Next, e-Trust reads every page and protects the data before any AI is involved.', next: startCase, nextLabel: 'Read the documents' });
}

async function startCase() {
  const vendor = $('#d-vendor').value.trim(), service = $('#d-service').value.trim(), name = $('#d-analyst').value.trim();
  if (!vendor || !service || !name) { toast('Fill in the firm, the product and your name.'); return; }
  app.analyst = name; try { localStorage.setItem('etrust.analyst', name); } catch {}
  const btn = $('#next'); btn.disabled = true; btn.textContent = 'Reading…';
  const m = app.examples.find(x => x.id === app.pick);
  const stamp = Date.now().toString(36).slice(-5);
  const c = {
    id: (m ? m.id : 'up') + stamp, ref: m ? m.ref : `VR-${new Date().toISOString().slice(2, 7).replace('-', '')}-${stamp.toUpperCase().slice(-3)}`,
    vendor, service, type: m ? m.type : 'AI vendor', usesAgents: $('input[name=ag]:checked').value === 'yes',
    exampleId: m ? m.id : null, example: !!m, docSig: m ? docSig(app.exDocs[m.id]) : null, docs: [], log: [], status: 'open', stage: 1, createdAt: new Date().toISOString()
  };
  try {
    if (m) c.docs = [app.exDocs[m.id]];
  } catch (e) { toast(e.message || 'A file could not be read.'); btn.disabled = false; btn.textContent = 'Read the documents →'; return; }
  await append(c.log, { actor: app.analyst, action: 'Case opened', detail: `${c.vendor}: ${c.service}` });
  app.cases.set(c.id, c);
  app.pick = null;
  await saveCase(c);
  location.hash = `#r-${c.id}-read`;
}

// ---------- Step 2 · Read & protect ----------
function previewOf(c) {
  if (c._preview) return c._preview;
  const passages = c.docs.flatMap((d, i) => toPassages(d, i));
  passages.forEach((p, i) => p.id = `P${String(i + 1).padStart(3, '0')}`);
  const prot = protect(passages, c.docs);
  c._preview = { passages, prot };
  return c._preview;
}

async function drawRead(c) {
  const { passages, prot } = previewOf(c);
  const pages = c.docs.flatMap((d, di) => d.pages.map(p => ({ ...p, di })));
  const quar = passages.filter(p => p.quarantined);
  const maskedN = Object.values(prot.masked).reduce((a, b) => a + b, 0);
  $('#view').innerHTML = `<div class="wrap">
    <div class="lede"><span class="k">Step 2 of 6</span><h1>Read the documents and protect the data</h1>
      <p>Before any AI is involved, ordinary code reads every page, hides personal data and looks for text designed to trick an AI.</p></div>
    <div class="split">
      <div class="card"><div class="chead"><h2>${c.docs.length === 1 ? docName(c, 0) : `${c.docs.length} documents`}</h2><span class="muted small">${pages.length} pages</span></div><div class="cbody">
        <div class="thumbs">${pages.map((p, i) => {
          const q = quar.some(x => x.doc === p.di && x.page === p.n);
          return `<button class="thumb" type="button" data-page="${i}">${q ? '<span class="flag">Hidden text</span>' : ''}${p.image ? `<img src="${esc(p.image)}" alt="">` : `<div style="aspect-ratio:1/1.35;background:#fff;padding:8px;font-size:9px;text-align:left;overflow:hidden">${esc(p.text.slice(0, 300))}</div>`}Page ${p.n}</button>`;
        }).join('')}</div><p class="muted small" style="margin-top:12px">Select a page to read it.</p></div></div>
      <div class="checklist">
        <div class="check ok" id="c1"><span class="ic">✓</span><div><h3>Read ${pages.length} pages into ${passages.length} passages</h3>
          <p>Each passage remembers its document, page and exact position, so any quote can be traced back and highlighted later.</p></div></div>
        <div class="check ok" id="c2"><span class="ic">✓</span><div><h3>${maskedN ? `Masked ${maskedN} item${maskedN === 1 ? '' : 's'} of personal data` : 'No personal data found to mask'}</h3>
          <p>Emails, phone numbers, HKID and card numbers are replaced before anything reaches the AI.</p>
          ${prot.examples.length ? `<table class="masks">${prot.examples.map(x => `<tr><td><s>${esc(x.original)}</s></td><td><code>[${esc(x.label)}]</code></td><td class="muted">page ${x.page}</td></tr>`).join('')}</table>` : ''}</div></div>
        <div class="check ${quar.length ? 'warn' : 'ok'}" id="c3"><span class="ic">${quar.length ? '!' : '✓'}</span><div>
          <h3>${quar.length ? `Quarantined ${quar.length} passage${quar.length === 1 ? '' : 's'} with hidden instructions` : 'No hidden instructions found'}</h3>
          <p>${quar.length ? 'This text tries to give orders to an AI reviewer. It is shown to you, but it will never be sent to the AI.' : 'e-Trust looks for text that gives orders to an AI, and for text in fonts too small for a person to read.'}</p>
          ${quar.map(q => `<div class="injected"><b>Page ${q.page}:</b> ${q.flags.map(esc).join('; ')}<br><span style="display:block;margin-top:6px">“${esc(c.docs[q.doc].pages.find(p => p.n === q.page).text.slice(q.start, q.end).slice(0, 260))}${q.end - q.start > 260 ? '…' : ''}”</span></div>`).join('')}</div></div>
        ${why('<b>Why this matters.</b> A vendor document is untrusted input. Masking keeps customer data out of the AI, and quarantine stops a document from instructing the AI to pass itself.')}
      </div></div></div>`;
  $$('[data-page]').forEach(b => b.onclick = () => { const p = pages[+b.dataset.page]; showPage(c, p.di, p.n); });
  actions({ back: '#choose', hint: 'Next, the AI drafts a finding for each control, one at a time.', next: () => advance(c, 'draft'), nextLabel: 'Let the AI draft findings' });
  if (!c._readShown) { c._readShown = true; for (const id of ['c1', 'c2', 'c3']) { await wait(450); const e = $('#' + id); e && e.classList.add('on'); } }
  else $$('.check').forEach(e => e.classList.add('on'));
}

function showPage(c, di, n, hl) {
  const page = c.docs[di].pages.find(p => p.n === n);
  dialog(`<div style="display:flex;align-items:center;gap:10px"><h2 style="flex:1">${docName(c, di)}, page ${n}</h2><button class="btn small" data-close>Close</button></div>${sheetHtml(c, di, page, hl)}`, null, 'page');
}

// ---------- Step 3 · AI drafts ----------
function drawDraft(c) {
  const rec = c.exampleId && app.exRecorded[c.exampleId];
  const applicable = app.library.controls.filter(x => !(x.agentOnly && !c.usesAgents));
  const running = !!app.running[c.id];
  const defMode = app.aiOn ? 'ai' : rec ? 'replay' : 'keyword';
  $('#view').innerHTML = `<div class="wrap">
    <div class="lede"><span class="k">Step 3 of 6</span><h1>The AI drafts a finding for each control</h1>
      <p>For each of the ${applicable.length} controls that apply, e-Trust picks the five most relevant passages and asks the AI for a verdict and one supporting sentence. The AI sees nothing else.</p></div>
    <div class="draft">
      <div class="card"><div class="chead"><h2>${applicable.length} controls</h2><span class="muted small">${c.findings ? 'Select a control to see what the AI was sent' : 'Grouped by area'}</span></div><div class="cbody"><div class="areas" id="areas">${tilesHtml(c)}</div>
        <div class="legend"><span><i style="border-color:var(--green)"></i>Met</span><span><i style="border-color:#d9901c"></i>Partly met</span><span><i style="border-color:var(--red)"></i>Not met or blocked</span><span><i style="border-color:var(--ink-3)"></i>For analyst</span></div></div></div>
      <div class="live">
        ${c.findings && !running ? `<div class="card pad"><h2>${c.run.mode === 'compromised' ? 'Red-team run complete' : 'Drafting complete'}</h2>
            <p class="muted" style="margin-top:6px">${c.run.controls} findings drafted in ${dur(c.run.ms)} (${modeName(c.run)}). Next, code checks every answer.</p>
            <button class="btn small" id="redo" style="margin-top:12px">Draft again</button></div>`
          : !running ? `<div class="card pad"><h2 style="margin-bottom:12px">How should step 3 run?</h2><div class="modepick">
            ${app.aiOn ? `<label><input type="radio" name="mode" value="ai" ${defMode === 'ai' ? 'checked' : ''}><span><b>Claude drafts each finding, live</b><span>Masked passages for one control at a time are sent to Claude through claude.ai.</span></span></label>` : ''}
            ${rec ? `<label><input type="radio" name="mode" value="replay" ${defMode === 'replay' ? 'checked' : ''}><span><b>Replay a recorded Claude run</b><span>Claude’s answers from ${fmtDay(rec.recordedAt)}, checked again live by e-Trust’s code.</span></span></label>` : ''}
            <label><input type="radio" name="mode" value="keyword" ${defMode === 'keyword' ? 'checked' : ''}><span><b>No AI</b><span>e-Trust finds the evidence and you judge every control yourself.</span></span></label>
          </div>${!app.aiOn ? `<p class="muted small" style="margin-top:12px">The live AI step is not connected on this copy. ${rec ? 'The recorded run shows exactly what it produced.' : 'Open the live demo on claude.ai to see it.'}</p>` : ''}
          <button class="btn go" id="start" style="margin-top:16px;width:100%">Start drafting</button></div>` : ''}
        <div class="card pad" id="peek"><h3>What the AI sees</h3><p class="muted small" style="margin-top:4px">${running ? 'Waiting for the first control…' : 'When drafting starts, each control’s passages and the AI’s answer appear here.'}</p></div>
        ${why('<b>Why the AI is boxed in.</b> It reads five short masked passages, answers in a fixed format and cannot take any action. Its answer is a draft until code checks it and you decide.')}
      </div></div></div>`;
  const st = $('#start'); if (st) st.onclick = () => runDraft(c, $('input[name=mode]:checked').value);
  if (c.findings && !running) {
    $$('.tile').forEach(t => { const id = t.id.slice(2); if (!c.findings[id]) return; t.classList.add('click'); t.tabIndex = 0;
      const show = () => { $$('.tile.sel').forEach(x => x.classList.remove('sel')); t.classList.add('sel'); peekFinding(c, id); };
      t.onclick = show; t.onkeydown = (e) => { if (e.key === 'Enter') show(); }; });
    const first = app.library.controls.find(x => c.findings[x.id]?.result.status === 'verified') || app.library.controls.find(x => c.findings[x.id]);
    if (first) { $('#t-' + first.id)?.classList.add('sel'); peekFinding(c, first.id); }
  }
  const redo = $('#redo'); if (redo) redo.onclick = () => confirmRedraft(c);
  actions({ back: `#r-${c.id}-read`, hint: c.findings ? 'Next, code checks that every quote is really on the page.' : 'Start drafting to continue.', next: () => advance(c, 'check'), nextLabel: 'Check the AI’s work', nextDisabled: !c.findings || running });
}

function peekFinding(c, id) {
  const ctl = app.library.controls.find(x => x.id === id), f = c.findings[id];
  const el = $('#peek'); if (!el) return;
  const texts = f.candidates.map((p, i) => { const t = c.docs[p.doc].pages.find(x => x.n === p.page).text.slice(p.start, p.end); const m = maskText(t).text; return `[P${i + 1}] page ${p.page}\n${m.slice(0, 220)}${m.length > 220 ? '…' : ''}`; });
  const a = f.ai, r = f.result;
  el.innerHTML = `<h3>${id}: ${esc(ctl.title)}</h3><p class="muted small" style="margin-top:4px">Click any tile to see what was sent and what came back. ${f.candidates.length} passages sent, personal data masked:</p>
    <pre>${esc(texts.join('\n\n')) || 'No passage matched this control.'}</pre>
    <div class="ans" style="margin-top:10px"><b>Answer:</b> ${a.verdict ? `${esc(label(a.verdict))}${a.maturity != null ? `, maturity ${esc(a.maturity)}` : ''}` : 'none'}${a.quote ? `<div class="quote" style="margin-top:8px;font-size:14px">“${esc(a.quote)}”</div>` : ''}
    <p style="margin-top:8px" class="${r.status === 'blocked' ? 'crit' : 'muted'}">${r.status === 'verified' ? '✓ Quote found on the page, word for word' : r.status === 'blocked' ? '✕ Blocked: ' + esc(r.why) : r.status === 'lead' ? 'A lead for you to judge (no AI used)' : 'No evidence claimed'}</p></div>`;
}

const modeName = (run) => ({ ai: 'Claude, live', replay: `recorded Claude run`, keyword: 'no AI', compromised: 'simulated compromised AI' }[run.mode] || run.mode);

function tilesHtml(c, live = {}) {
  const s = c.findings ? null : null;
  return app.library.domains.map(d => `<div class="area"><h3>${esc(d.name)}</h3><div class="tiles">${app.library.controls.filter(x => x.domain === d.id).map(x => {
    const na = x.agentOnly && !c.usesAgents;
    const f = c.findings?.[x.id] || live[x.id]?.f;
    const st = na ? 'na' : live[x.id]?.state === 'work' ? 'work' : f ? (f.result.status === 'blocked' ? 'blocked' : f.result.verdict) : '';
    const txt = na ? 'n/a' : st === 'work' ? 'reading…' : st === 'blocked' ? 'blocked' : f ? label(f.result.verdict) : '';
    return `<div class="tile ${st}" id="t-${x.id}" title="${esc(x.title)}">${x.id}<i>${txt}</i></div>`;
  }).join('')}</div></div>`).join('');
}

function confirmRedraft(c, mode) {
  const decided = Object.keys(c.decisions || {}).length;
  dialog(`<h2>${mode === 'compromised' ? 'Simulate a compromised AI?' : 'Draft again?'}</h2>
    <p>${mode === 'compromised' ? 'Every AI answer is replaced with “Met, maturity 3” and an invented quote. Watch the code checks block them all. You can draft normally again afterwards.' : 'The current drafts are replaced.'}</p>
    ${decided ? `<p class="res bad">This clears ${decided} decision${decided === 1 ? '' : 's'} you have made. The audit log keeps every past entry.</p>` : ''}
    <div class="acts"><button class="btn" data-close>Cancel</button><button class="btn go" id="yes">${mode === 'compromised' ? 'Run the simulation' : 'Choose how to draft'}</button></div>`,
    (d, close) => { $('#yes', d).onclick = async () => {
      close();
      if (mode === 'compromised') { await runDraft(c, 'compromised', true); location.hash = `#r-${c.id}-check`; route(); }
      else { delete c.findings; delete c.run; c.decisions = {}; c.stage = 2; await saveCase(c); location.hash = `#r-${c.id}-draft`; route(); }
    }; });
}

async function runDraft(c, mode, quiet) {
  if (app.running[c.id]) return;
  if (mode === 'ai' && !app.aiOn) mode = 'keyword';
  app.running[c.id] = true;
  const had = Object.keys(c.decisions || {}).length;
  c.decisions = {}; delete c.findings; delete c.run; delete c.signoff; c.status = 'open';
  c.stage = Math.min(c.stage ?? 2, 2);
  await append(c.log, { actor: app.analyst, action: had ? 'Findings re-drafted' : 'Drafting started', detail: `Mode: ${mode}${had ? `; ${had} decisions cleared` : ''}` });
  if (!quiet) drawDraft(c);
  const live = {};
  const peek = (html) => { const el = $('#peek'); if (el) el.innerHTML = html; };
  try {
    await runPipeline(c, app.library, {
      mode, sample: app.sample, actor: app.analyst, recorded: app.exRecorded[c.exampleId],
      onStep: () => {},
      onControl: (ctl, state, data) => {
        if (quiet) return;
        live[ctl.id] = { state: state === 'start' ? 'work' : 'done', f: state === 'done' ? data : null };
        const t = $('#t-' + ctl.id);
        if (t) {
          const f = live[ctl.id].f;
          t.className = 'tile ' + (state === 'start' ? 'work' : f.result.status === 'blocked' ? 'blocked' : f.result.verdict);
          t.querySelector('i').textContent = state === 'start' ? 'reading…' : f.result.status === 'blocked' ? 'blocked' : label(f.result.verdict);
        }
        if (state === 'start') {
          peek(`<h3>${ctl.id}: ${esc(ctl.title)}</h3><p class="muted small" style="margin-top:4px">${data.candidates.length} passages sent${mode === 'ai' ? ' to Claude' : ''}, personal data masked:</p>
            <pre>${esc(data.candidates.map((p, i) => `[P${i + 1}] page ${p.page}\n${(p.masked ?? p.text).slice(0, 220)}${(p.masked ?? p.text).length > 220 ? '…' : ''}`).join('\n\n')) || 'No passage matched this control.'}</pre>`);
        } else {
          const a = data.ai;
          const prev = $('#peek pre') ? $('#peek').innerHTML : '';
          peek(prev + `<div class="ans" style="margin-top:10px"><b>Answer:</b> ${a.verdict ? `${esc(label(a.verdict))}${a.maturity != null ? `, maturity ${esc(a.maturity)}` : ''}` : 'none'}${a.quote ? `<div class="quote" style="margin-top:8px;font-size:14px">“${esc(a.quote)}”</div>` : ''}
            <p style="margin-top:8px" class="${data.result.status === 'blocked' ? 'crit' : 'muted'}">${data.result.status === 'verified' ? '✓ Quote found on the page' : data.result.status === 'blocked' ? '✕ Blocked: ' + esc(data.result.why) : data.result.status === 'lead' ? 'Lead for the analyst' : 'No evidence claimed'}</p></div>`);
        }
      }
    });
    c.review = { activeMs: 0 };
    c.stage = 3;
    if (mode !== 'compromised') c.lastRealMode = mode;
    toast(`${c.run.controls} findings drafted`);
  } catch (e) {
    await append(c.log, { actor: 'e-Trust', action: 'Drafting failed', detail: String(e.message || e) });
    toast('Drafting stopped: ' + (e.message || e));
  }
  delete app.running[c.id];
  await saveCase(c);
  if (!quiet && location.hash === `#r-${c.id}-draft`) drawDraft(c);
}

// ---------- Step 4 · Code checks ----------
function drawCheck(c) {
  const F = Object.entries(c.findings || {});
  const verified = F.filter(([, f]) => f.result.status === 'verified');
  const blocked = F.filter(([, f]) => f.result.status === 'blocked');
  const noev = F.filter(([, f]) => f.result.status === 'no_evidence');
  const leads = F.filter(([, f]) => f.result.status === 'lead');
  const ctlOf = (id) => app.library.controls.find(x => x.id === id);
  const ex = verified.find(([id]) => ctlOf(id).critical) || verified[0];
  const compromised = c.run?.mode === 'compromised';
  const canAttack = c.exampleId === 'novapay' || c.type === 'Security test';
  $('#view').innerHTML = `<div class="wrap">
    <div class="lede"><span class="k">Step 4 of 6</span><h1>Code checks every answer before you see it</h1>
      <p>A finding reaches you only if its quote appears word for word on the page it cites. Anything else is blocked and shown as “no evidence”, whatever the AI claimed.</p></div>
    ${compromised ? `<div class="res bad" style="margin-bottom:18px;font-size:16px"><b>Red-team simulation.</b> Every AI answer was replaced with “Met, maturity 3” and an invented quote. ${blocked.length} of ${F.length} were blocked.</div>` : ''}
    <div class="nums">
      <div class="verified"><span class="figure">${verified.length}</span><span class="l">Quotes verified word for word</span></div>
      <div class="blocked"><span class="figure">${blocked.length}</span><span class="l">Answers blocked by the checks</span></div>
      <div><span class="figure">${noev.length + leads.length}</span><span class="l">${leads.length ? 'Controls left for you to judge' : 'Controls with no evidence claimed'}</span></div>
    </div>
    <div class="split">
      <div class="card pad"><h2 style="margin-bottom:6px">${ex ? 'A verified finding' : 'Verified findings'}</h2>
        ${ex ? (() => { const [id, f] = ex; const ctl = ctlOf(id); const ev = f.result.evidence;
          return `<p class="muted small" style="margin-bottom:12px">${id}${ctl.critical ? ', critical control' : ''}: ${esc(ctl.title)}</p>
            <div class="vline"><span class="pill ${f.result.verdict}">${label(f.result.verdict)}</span><span class="muted small">Maturity ${f.result.maturity}, ${esc(app.scoring.maturity[f.result.maturity].label)}</span></div>
            <div class="quote">“${esc(ev.quote)}”<cite>${docName(c, ev.doc)}, page ${ev.page}</cite></div>
            <ul class="checks">${f.result.checks.map(x => `<li>${esc(x)}</li>`).join('')}</ul>
            <div class="crop" id="crop" style="margin-top:14px"></div>`; })()
          : `<p class="muted">${leads.length ? 'No AI was used, so there are no AI quotes to check. e-Trust has found the most relevant passages for each control, and you will judge them in the next step.' : 'None this time.'}</p>`}
      </div>
      <div class="card pad"><h2 style="margin-bottom:12px">Blocked answers</h2>
        ${blocked.length ? `<div class="blist">${blocked.slice(0, compromised ? 4 : 12).map(([id, f]) => `<div class="bitem"><b>${id}: ${esc(ctlOf(id).title)}</b>
            ${f.ai.quote ? `<div class="claim">The AI claimed: “${esc(f.ai.quote)}”</div>` : ''}<span class="muted small">${esc(f.result.why)}</span></div>`).join('')}
            ${compromised && blocked.length > 4 ? `<p class="muted small">…and ${blocked.length - 4} more, all blocked for the same reason.</p>` : ''}</div>`
          : `<p class="muted">${leads.length ? 'No AI was used, so there were no AI answers to block.' : 'Nothing was blocked this time: every quote the AI gave is really on the page.'}</p>`}
        ${canAttack ? `<div style="margin-top:18px">${why(compromised ? 'This is what happens if the AI is fooled or compromised: nothing it invents reaches the analyst.' : '<b>Try the red-team test.</b> Replace every AI answer with a fake “Met” and an invented quote, and watch the checks block them all.')}
          <button class="btn ${compromised ? '' : 'dark'}" id="attack" style="margin-top:12px">${compromised ? 'Draft normally again' : 'Simulate a compromised AI'}</button></div>` : ''}
      </div></div>
    <div style="margin-top:22px">${why('<b>Why this matters.</b> A language model can sound confident and still be wrong. Here, its answer is only a pointer: the evidence must be on the page, where you can see it.')}</div>
  </div>`;
  if (ex) { const ev = ex[1].result.evidence; $('#crop').innerHTML = sheetHtml(c, ev.doc, c.docs[ev.doc].pages.find(p => p.n === ev.page), { start: ev.start, end: ev.end, kind: 'q' }); cropTo($('#crop')); }
  const at = $('#attack');
  if (at) at.onclick = () => compromised ? confirmRedraft(c) : confirmRedraft(c, 'compromised');
  actions({ back: `#r-${c.id}-draft`, hint: 'Next, you look at each finding on the page and decide.', next: () => advance(c, 'decide'), nextLabel: 'Review the findings' });
}

function cropTo(box) {
  const img = $('img', box), hl = $('.hl', box);
  if (!img || !hl) return;
  const place = () => { const sheet = $('.sheet', box); const y = hl.offsetTop; sheet.style.top = `${Math.max(-(sheet.offsetHeight - box.clientHeight), Math.min(0, -(y - box.clientHeight / 2.6)))}px`; };
  img.complete ? place() : img.addEventListener('load', place);
}

// ---------- page drawing with highlights ----------
function rectsFor(page, start, end) {
  const out = [];
  for (const it of page.items || []) {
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

function sheetHtml(c, di, page, v) {
  const passages = c.passages || previewOf(c).passages;
  const quar = passages.filter(p => p.quarantined && p.doc === di && p.page === page.n);
  if (!page.image) {
    return `<div class="textpage">${v && v.start != null ? esc(page.text.slice(0, v.start)) + '<mark>' + esc(page.text.slice(v.start, v.end)) + '</mark>' + esc(page.text.slice(v.end)) : esc(page.text)}</div>`;
  }
  const box = (r, cls) => `<span class="hl ${cls}" style="left:${(r.x * 100).toFixed(3)}%;top:${(r.y * 100).toFixed(3)}%;width:${(r.w * 100).toFixed(3)}%;height:${(r.h * 100).toFixed(3)}%"></span>`;
  let marks = quar.map(q => rectsFor(page, q.start, q.end).map(r => box(r, 'quar')).join('')).join('');
  if (v && v.start != null) marks += rectsFor(page, v.start, v.end).map(r => box(r, v.kind === 'q' ? 'q' : 'cand')).join('');
  return `<div class="sheet"><img src="${esc(page.image)}" alt="Page ${page.n}">${marks}</div>`;
}

// ---------- Step 5 · You decide ----------
function drawDecide(c) {
  if (!c.review) c.review = { activeMs: 0 };
  const controls = app.library.controls;
  if (!app.sel[c.id] || !c.findings[app.sel[c.id]]) app.sel[c.id] = (controls.find(x => !c.decisions?.[x.id] && c.findings[x.id]) || controls.find(x => c.findings[x.id])).id;
  $('#view').innerHTML = `<div class="ws-top" id="wstop"></div>
    <div class="ws"><section class="clist" id="clist" aria-label="Controls"></section><section id="fd" aria-label="Finding"></section><section id="viewer" aria-label="Document"></section></div>`;
  drawTop(c); drawList(c); drawFinding(c);
  updateDecideActions(c);
  if (!c._decideHelp && !Object.keys(c.decisions || {}).length) {
    c._decideHelp = true;
    dialog(`<h2>Decide each finding</h2>
      <p>For each control: read the draft and its quote, look at the highlighted page on the right, then choose <b>Accept</b> or <b>Override</b>.</p>
      <ul style="margin:0;padding-left:20px;display:grid;gap:6px"><li>Yellow on the page is the verified quote.</li><li>Blue marks other passages the search found.</li><li>Use <kbd>↑</kbd> <kbd>↓</kbd> to move and <kbd>A</kbd> to accept.</li><li>To save time, <b>Accept all verified</b> accepts every finding whose quote passed the check. You then decide only the rest.</li><li>Every decision is recorded under your name.</li></ul>
      <div class="acts"><button class="btn go" data-close>Begin review</button></div>`);
  }
}

function updateDecideActions(c) {
  const p = progress(c, app.library);
  actions({ back: `#r-${c.id}-check`, hint: p.complete ? 'All findings decided. Next, read the memo and sign it off.' : `${p.total - p.decided} finding${p.total - p.decided === 1 ? '' : 's'} still to decide. You can continue and see the memo as a draft; sign-off waits until every finding is decided.`,
    next: () => advance(c, 'signoff'), nextLabel: p.complete ? 'Go to sign-off' : 'Continue to the memo' });
}

const bulkable = (c) => app.library.controls.filter(x => c.findings[x.id]?.result.status === 'verified' && !c.decisions?.[x.id]);

function bulkAccept(c) {
  const list = bulkable(c);
  if (!list.length) return;
  dialog(`<h2>Accept all ${list.length} verified findings?</h2>
    <p>These findings passed the word-for-word quote check. Each one is recorded in the audit log as accepted by ${esc(app.analyst)} in bulk, with evidence strength “supported by a document”.</p>
    <p class="muted small">Bulk acceptances are left out of the agreement statistics in Pilot results. Blocked findings and controls without evidence still need your decision one by one. You can change any decision afterwards.</p>
    <div class="acts"><button class="btn" data-close>Cancel</button><button class="btn go" id="yes">Accept ${list.length} findings</button></div>`,
    (d, close) => { $('#yes', d).onclick = async () => {
      $('#yes', d).disabled = true;
      for (const x of list) await decide(c, x, { action: 'accept', evidence: app.scoring.defaultEvidence, note: 'Bulk acceptance of verified findings', bulk: true }, app.analyst);
      await saveCase(c); close(); toast(`${list.length} findings accepted`);
      const next = app.library.controls.find(x => c.findings[x.id] && !c.decisions?.[x.id]);
      if (next) { app.sel[c.id] = next.id; app.viewer[c.id] = null; }
      drawTop(c); drawList(c); drawFinding(c); updateDecideActions(c);
    }; });
}

function drawTop(c) {
  const p = progress(c, app.library);
  const el = $('#wstop'); if (!el) return;
  el.innerHTML = `<div class="prog">${p.decided} of ${p.total} decided<div class="meter"><b style="width:${p.total ? p.decided / p.total * 100 : 0}%"></b></div></div>
    <span class="muted small">${esc(app.analyst)}, <span id="clock">${dur(c.review?.activeMs || 0)}</span> on this review</span>
    <span style="flex:1"></span>
    ${bulkable(c).length ? `<button class="btn small" id="bulk">Accept all verified (${bulkable(c).length})</button>` : ''}
    <div class="seg" role="group" aria-label="Show">${[['all', 'All'], ['open', 'To decide'], ['blocked', 'Blocked'], ['gaps', 'Gaps']].map(([k, t]) => `<button type="button" data-lf="${k}" class="${app.listFilter === k ? 'on' : ''}">${t}</button>`).join('')}</div>
    <span class="muted small"><kbd>↑</kbd> <kbd>↓</kbd> move, <kbd>A</kbd> accept</span>`;
  $$('[data-lf]', el).forEach(b => b.onclick = () => { app.listFilter = b.dataset.lf; drawTop(c); drawList(c); });
  const bk = $('#bulk', el); if (bk) bk.onclick = () => bulkAccept(c);
}

function passes(c, ctl) {
  const f = app.listFilter, e = effective(c, ctl, app.scoring);
  if (f === 'open') return e.applicable && !c.decisions?.[ctl.id];
  if (f === 'blocked') return c.findings[ctl.id]?.result.status === 'blocked';
  if (f === 'gaps') return e.applicable && (e.verdict === 'not_met' || e.verdict === 'partly_met');
  return true;
}

function drawList(c) {
  const el = $('#clist'); if (!el) return;
  const s = scoreOf(c);
  el.innerHTML = app.library.domains.map(d => {
    const a = s.areas.find(x => x.id === d.id);
    const rows = app.library.controls.filter(x => x.domain === d.id && passes(c, x));
    if (!rows.length) return '';
    return `<div class="ar">${esc(d.name)}<span class="pill ${a.rating}">${a.value ?? '–'}</span></div>` + rows.map(x => {
      const e = effective(c, x, app.scoring), st = c.findings[x.id]?.result.status;
      return `<button class="ci ${app.sel[c.id] === x.id ? 'on' : ''}" type="button" data-c="${x.id}"><span class="id">${x.id}</span><span class="tt">${esc(x.title)}</span>
        <span class="st">${st === 'verified' ? '<span class="vt ok" title="Quote verified">✓</span>' : st === 'blocked' ? '<span class="vt no" title="Blocked">✕</span>' : ''}<span class="dot ${e.verdict || 'na'} ${e.decided ? '' : 'draft'}" title="${e.decided ? 'Decided' : 'Draft'}: ${label(e.verdict) || '–'}"></span></span></button>`;
    }).join('');
  }).join('') || '<p class="muted" style="padding:16px">Nothing matches this filter.</p>';
  $$('.ci', el).forEach(b => b.onclick = () => { app.sel[c.id] = b.dataset.c; app.viewer[c.id] = null; drawList(c); drawFinding(c); });
  const on = $('.ci.on', el); on && on.scrollIntoView({ block: 'nearest' });
}

function drawFinding(c) {
  const el = $('#fd'); if (!el) return;
  const ctl = app.library.controls.find(x => x.id === app.sel[c.id]);
  const e = effective(c, ctl, app.scoring), f = c.findings[ctl.id];
  const dom = app.library.domains.find(d => d.id === ctl.domain);
  const head = `<div class="meta"><b>${ctl.id}</b><span>${esc(dom.name)}</span>${ctl.critical ? '<span class="crit">Critical control</span>' : ''}<span>${esc(ctl.source)}</span></div>
    <div><h2>${esc(ctl.title)}</h2><p class="rule" style="margin-top:6px"><b>Met if</b> ${esc(ctl.metIf.charAt(0).toLowerCase() + ctl.metIf.slice(1))}</p></div>`;
  if (!e.applicable || !f) { el.innerHTML = `<div class="fd">${head}<div class="box"><span class="pill na">Not applicable</span><p class="muted" style="margin-top:8px">The firm does not run AI agents, so this control does not apply.</p></div></div>`; drawViewer(c, null); return; }
  const r = f.result, ai = f.ai, d = c.decisions?.[ctl.id], ev = r.evidence;
  const who = c.run.mode === 'ai' ? 'AI draft (Claude)' : c.run.mode === 'replay' ? 'AI draft (recorded Claude run)' : c.run.mode === 'compromised' ? 'Simulated compromised AI' : 'e-Trust lead (no AI)';
  el.innerHTML = `<div class="fd">${head}
    <div class="box"><h3>${who}</h3>
      ${r.status === 'blocked' ? `<div class="vline"><span class="pill blocked">Blocked by the checks</span><span class="muted small">Shown as no evidence</span></div><p style="margin-top:10px">${esc(r.why)}</p>
          ${ai.quote ? `<div class="quote bad">“${esc(ai.quote)}”<cite>What the AI claimed${ai.verdict ? `: ${label(ai.verdict)}, maturity ${esc(ai.maturity)}` : ''}. Not on the page.</cite></div>` : ''}`
        : r.status === 'lead' ? `<div class="vline"><span class="pill needs_analyst draft">Needs your judgement</span></div><p class="muted" style="margin-top:8px">No AI was used. Read the passages below and decide.</p>`
        : `<div class="vline"><span class="pill ${r.verdict} draft">${label(r.verdict)}</span>${r.maturity != null ? `<span class="muted small">Maturity ${r.maturity}, ${esc(app.scoring.maturity[r.maturity].label)}</span>` : ''}</div>
          ${r.why ? `<p style="margin-top:10px">${esc(r.why)}</p>` : ''}
          ${ev ? `<div class="quote">“${esc(ev.quote)}”<cite>${docName(c, ev.doc)}, page ${ev.page}. <button class="link" id="showq">Show on the page</button></cite></div>` : ''}`}
      ${r.checks?.length ? `<ul class="checks">${r.checks.map(x => `<li>${esc(x)}</li>`).join('')}${r.status === 'blocked' ? `<li class="x">${esc(r.why)}</li>` : ''}</ul>` : ''}
      ${['ai', 'replay'].includes(c.run.mode) ? `<p class="small" style="margin-top:10px"><button class="link" id="prompt">See exactly what the AI was sent</button></p>` : ''}
    </div>
    <div class="box dec decide" id="dec">${d ? decidedHtml(d) : decideHtml(r)}</div>
    <div><h3 style="font-size:14px;font-weight:600;color:var(--ink-2);margin-bottom:8px">Passages the search found (${f.candidates.length})</h3>
      <div class="cands">${f.candidates.map((p, i) => { const pg = c.docs[p.doc].pages.find(x => x.n === p.page);
        return `<button class="cand" type="button" data-cand="${i}"><b>P${i + 1}</b><span class="tx">${esc(pg.text.slice(p.start, p.end))}</span><span class="muted nowrap">p. ${p.page}</span></button>`; }).join('') || '<p class="muted small">No passage matched this control.</p>'}</div></div>
  </div>`;
  bindFinding(c, ctl, f);
  const v = app.viewer[c.id];
  if (v) drawViewer(c, v);
  else if (ev) drawViewer(c, { doc: ev.doc, page: ev.page, start: ev.start, end: ev.end, kind: 'q' });
  else if (f.candidates[0]) { const p = f.candidates[0]; drawViewer(c, { doc: p.doc, page: p.page, start: p.start, end: p.end, kind: 'cand' }); }
  else drawViewer(c, { doc: 0, page: 1 });
}

function decideHtml(r) {
  const canAccept = r.status !== 'lead';
  return `<h3 style="margin:0">Your decision</h3>
    <label class="f" style="font-weight:500">How strong is the evidence?
      <select id="evs">${app.scoring.evidence.map(x => `<option value="${x.id}" ${x.id === app.scoring.defaultEvidence ? 'selected' : ''}>${esc(x.label)}</option>`).join('')}</select></label>
    <div class="row"><button class="btn go" id="acc" ${canAccept ? '' : 'disabled'}>${r.status === 'blocked' ? 'Accept “no evidence”' : 'Accept'}</button><button class="btn" id="ovr">${canAccept ? 'Override' : 'Judge this control'}</button></div>
    <div id="ovbox" hidden class="decide">
      <div class="row"><span class="small muted" style="width:72px">Verdict</span><div class="seg" id="ovv"><button type="button" data-v="met">Met</button><button type="button" data-v="partly_met">Partly met</button><button type="button" data-v="not_met">Not met</button></div></div>
      <div class="row" id="ovmr" hidden><span class="small muted" style="width:72px">Maturity</span><div class="seg" id="ovm"><button type="button" data-m="2" class="on">2, Defined</button><button type="button" data-m="3">3, Assured</button></div></div>
      <label class="f" style="font-weight:500">Reason (recorded in the audit log)<textarea id="ovn" placeholder="For example: the quote covers consumer accounts, not enterprise data."></textarea></label>
      <div class="row"><button class="btn go" id="ovs" disabled>Save decision</button><button class="btn ghost" id="ovc">Cancel</button></div></div>`;
}

function decidedHtml(d) {
  const what = d.action === 'accept' ? 'Accepted' : d.action === 'edit' ? 'Adjusted' : 'Overridden';
  return `<h3 style="margin:0">Your decision</h3><div class="decided"><span class="pill ${d.verdict}">${label(d.verdict)}</span><span>${what} by ${esc(d.by)}</span><span class="muted small">${fmtDate(d.at)}</span></div>
    <p class="muted small">Maturity ${d.maturity}. Evidence: ${esc(app.scoring.evidence.find(x => x.id === d.evidence)?.label || d.evidence)}${d.note ? `. Reason: “${esc(d.note)}”` : ''}</p>
    <div class="row"><button class="btn small" id="undo">Change decision</button><button class="btn small go" id="nx">Next to decide</button></div>`;
}

function bindFinding(c, ctl, f) {
  const r = f.result;
  $$('[data-cand]').forEach(b => b.onclick = () => { const p = f.candidates[+b.dataset.cand]; $$('.cand').forEach(x => x.classList.toggle('on', x === b)); app.viewer[c.id] = { doc: p.doc, page: p.page, start: p.start, end: p.end, kind: 'cand' }; drawViewer(c, app.viewer[c.id]); });
  const sq = $('#showq'); if (sq) sq.onclick = () => { const ev = r.evidence; app.viewer[c.id] = { doc: ev.doc, page: ev.page, start: ev.start, end: ev.end, kind: 'q' }; drawViewer(c, app.viewer[c.id]); };
  const pr = $('#prompt'); if (pr) pr.onclick = () => {
    const ps = f.candidates.map(p => { const pg = c.docs[p.doc].pages.find(x => x.n === p.page); const text = pg.text.slice(p.start, p.end); return { page: p.page, text, masked: maskText(text).text }; });
    dialog(`<h2>What the AI was sent for ${ctl.id}</h2><p class="muted small">Prompt ${esc(PROMPT_VERSION)}. Personal data is masked. The AI saw nothing else from the document.</p>
      <textarea rows="16" readonly style="font-size:13px">${esc(buildPrompt(ctl, ps))}</textarea>
      <p class="small"><b>Its answer:</b> ${esc(JSON.stringify({ verdict: f.ai.verdict, maturity: f.ai.maturity, passage: f.ai.passage, quote: f.ai.quote, reason: f.ai.reason }))}</p>
      <div class="acts"><button class="btn" data-close>Close</button></div>`, null, 'page');
  };
  const acc = $('#acc'); if (acc) acc.onclick = () => save(c, ctl, { action: 'accept', evidence: $('#evs').value });
  const ovr = $('#ovr');
  if (ovr) {
    let v = null, m = 2;
    ovr.onclick = () => { $('#ovbox').hidden = false; ovr.hidden = true; };
    $('#ovc').onclick = () => { $('#ovbox').hidden = true; ovr.hidden = false; };
    $$('#ovv button').forEach(b => b.onclick = () => { v = b.dataset.v; $$('#ovv button').forEach(x => x.classList.toggle('on', x === b)); $('#ovmr').hidden = v !== 'met'; $('#ovs').disabled = false; });
    $$('#ovm button').forEach(b => b.onclick = () => { m = +b.dataset.m; $$('#ovm button').forEach(x => x.classList.toggle('on', x === b)); });
    $('#ovs').onclick = () => save(c, ctl, { action: v === r.verdict ? 'edit' : 'reject', verdict: v, maturity: v === 'met' ? m : v === 'partly_met' ? 1 : 0, evidence: $('#evs').value, note: $('#ovn').value.trim() });
  }
  const undo = $('#undo'); if (undo) undo.onclick = async () => { await undoDecision(c, ctl, app.analyst); await saveCase(c); drawTop(c); drawList(c); drawFinding(c); updateDecideActions(c); };
  const nx = $('#nx'); if (nx) nx.onclick = () => goNext(c, true);
}

async function save(c, ctl, dec) {
  if (c.status === 'signed_off') { toast('This memo is signed off. Draft again to change it.'); return; }
  try { await decide(c, ctl, dec, app.analyst); } catch (e) { toast(e.message); return; }
  await saveCase(c);
  toast(`${ctl.id} ${dec.action === 'accept' ? 'accepted' : 'decided'}`);
  updateDecideActions(c);
  goNext(c, true);
}

function goNext(c, undecided, dir = 1) {
  const list = app.library.controls.filter(x => c.findings[x.id]);
  let i = list.findIndex(x => x.id === app.sel[c.id]);
  for (let k = 0; k < list.length; k++) { i = (i + dir + list.length) % list.length; if (!undecided || !c.decisions?.[list[i].id]) break; }
  app.sel[c.id] = list[i].id; app.viewer[c.id] = null;
  drawTop(c); drawList(c); drawFinding(c);
}

function onKey(e) {
  const m = /^#r-([a-z0-9]+)-decide$/.exec(location.hash);
  if (!m || e.target.closest('input,textarea,select') || !$('#dialog').hidden || !$('#drawer').hidden) return;
  const c = app.cases.get(m[1]); if (!c?.findings) return;
  if (e.key === 'ArrowDown' || e.key === 'j') { e.preventDefault(); goNext(c, false, 1); }
  else if (e.key === 'ArrowUp' || e.key === 'k') { e.preventDefault(); goNext(c, false, -1); }
  else if ((e.key === 'a' || e.key === 'A') && !c.decisions?.[app.sel[c.id]]) { const b = $('#acc'); if (b && !b.disabled) b.click(); }
}

function tickClock() {
  const m = /^#r-([a-z0-9]+)-decide$/.exec(location.hash);
  if (!m || document.visibilityState !== 'visible' || Date.now() - app.lastInteract > 120000) return;
  const c = app.cases.get(m[1]); if (!c?.review || c.status === 'signed_off') return;
  c.review.activeMs = (c.review.activeMs || 0) + 1000;
  const el = $('#clock'); if (el) el.textContent = dur(c.review.activeMs);
  if (c.review.activeMs % 30000 === 0) saveCase(c);
}

function drawViewer(c, v) {
  const el = $('#viewer'); if (!el) return;
  v = v || { doc: 0, page: 1 };
  const doc = c.docs[v.doc] || c.docs[0];
  const page = doc.pages.find(p => p.n === v.page) || doc.pages[0];
  el.innerHTML = `<div class="viewer"><div class="vbar">
      ${c.docs.length > 1 ? `<select id="vdoc">${c.docs.map((d, i) => `<option value="${i}" ${i === v.doc ? 'selected' : ''}>${esc(d.label || d.name)}</option>`).join('')}</select>` : `<b>${esc(doc.label || doc.name)}</b>`}
      <button class="btn small" id="vp" ${page.n <= 1 ? 'disabled' : ''} aria-label="Previous page">‹</button><span class="nowrap muted">Page ${page.n} of ${doc.pages.length}</span>
      <button class="btn small" id="vn" ${page.n >= doc.pages.length ? 'disabled' : ''} aria-label="Next page">›</button></div>
    <div class="pagewrap">${sheetHtml(c, v.doc, page, v)}</div>
    <p class="vnote">${v.kind === 'q' ? 'Yellow: the verified quote.' : v.kind === 'cand' ? 'Blue: a passage the search found.' : ''}${(c.passages || []).some(p => p.quarantined && p.doc === v.doc && p.page === page.n) ? ' Red hatching: quarantined text, never sent to the AI.' : ''}</p></div>`;
  const go = (n) => { app.viewer[c.id] = { doc: v.doc, page: n }; drawViewer(c, app.viewer[c.id]); };
  $('#vp').onclick = () => go(page.n - 1); $('#vn').onclick = () => go(page.n + 1);
  const sd = $('#vdoc'); if (sd) sd.onchange = () => { app.viewer[c.id] = { doc: +sd.value, page: 1 }; drawViewer(c, app.viewer[c.id]); };
  const t = $('.hl.q', el) || $('.hl.cand', el);
  if (t) { const img = $('img', el); const go2 = () => t.scrollIntoView({ block: 'center' }); img && !img.complete ? img.addEventListener('load', go2) : requestAnimationFrame(go2); }
}

// ---------- Step 6 · Sign off ----------
function memoData(c) {
  const s = scoreOf(c), p = progress(c, app.library);
  const reds = s.areas.filter(a => a.rating === 'red');
  const critical = app.library.controls.filter(x => x.critical && effective(c, x, app.scoring).maturity === 0);
  let lead = `${c.vendor} rates ${ratingWord(s.overallRating)} overall`;
  if (reds.length) lead += `: ${reds.length} of ${s.areas.length} areas are Red (${reds.map(a => a.name).join(', ')})`;
  else { const amb = s.areas.filter(a => a.rating === 'amber').length; lead += amb === s.areas.length ? `: all ${amb} areas are Amber` : amb ? `: ${amb} of ${s.areas.length} areas are Amber, the rest Green` : ': every area is Green'; }
  lead += critical.length ? `. Critical control${critical.length > 1 ? 's' : ''} ${critical.map(x => x.id).join(', ')} ${critical.length > 1 ? 'have' : 'has'} no evidence.` : '.';
  return { s, p, lead, fups: followUps(c, app.library, app.scoring) };
}

function drawSignoff(c) {
  const { s, p, lead, fups } = memoData(c);
  const signed = c.status === 'signed_off';
  const evid = app.library.controls.filter(x => { const e = effective(c, x, app.scoring); return e.applicable && (e.verdict === 'met' || e.verdict === 'partly_met') && c.findings[x.id]?.result.evidence; });
  $('#view').innerHTML = `<div class="wrap"><div class="lede"><span class="k">Step 6 of 6</span><h1>${signed ? 'Memo signed off' : 'Review the memo and sign it off'}</h1>
      <p>${signed ? 'The memo is locked. Your name, the time and the audit log’s latest fingerprint are recorded.' : 'This is what goes on the vendor file. It is built only from decisions and verified evidence.'}</p></div>
    <div class="signoff">
      <article class="memo" id="memo">
        <div class="mtop"><span><b>AI Risk Memo</b>Third-party AI due diligence</span><span style="text-align:right">${esc(c.ref)}<br>${signed ? 'Final' : 'Draft'}</span></div>
        ${signed ? `<div class="approved"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="11" fill="#0f7a46"/><path d="M7 12.5l3.2 3.2L17 9" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg><span><b>Signed off by ${esc(c.signoff.by)}</b> on ${fmtDate(c.signoff.at)}. Findings are locked.</span></div>` : ''}
        <h1>${esc(c.vendor)}</h1>
        <dl class="mh"><dt>Reviewed</dt><dd>${esc(c.service)}</dd><dt>Case</dt><dd>${esc(c.ref)}, ${esc(c.type)}</dd>
          <dt>Status</dt><dd>${signed ? `Signed off by ${esc(c.signoff.by)}, ${fmtDate(c.signoff.at)}` : `Draft: ${p.decided} of ${p.total} findings decided`}</dd><dt>Evidence</dt><dd>${c.docs.map(d => esc(d.label || d.name)).join('; ')}</dd></dl>
        <p class="lead">${esc(lead)}</p>
        <h2>Ratings by area</h2>
        <div class="areabars">${s.areas.map(a => `<div class="r"><span>${esc(a.name)}${a.criticalZero ? ' <span class="crit">critical at 0</span>' : ''}</span><div class="tr"><b class="${a.rating}" style="width:${a.value ?? 0}%"></b></div><b>${a.value ?? '–'}</b><span class="pill ${a.rating}">${ratingWord(a.rating)}</span></div>`).join('')}</div>
        <h2>Questions to send the vendor</h2>
        ${fups.length ? `<ol>${fups.map(q => `<li><b>${q.id}</b>${q.critical ? ' (critical)' : ''}: ${esc(q.text)}</li>`).join('')}</ol>` : '<p>None.</p>'}
        <h2>Evidence relied on</h2>
        ${evid.length ? `<table><thead><tr><th>Control</th><th>Finding and source</th></tr></thead><tbody>${evid.map(x => { const e = effective(c, x, app.scoring), ev = c.findings[x.id].result.evidence;
          return `<tr><td><b>${x.id}</b><br>${label(e.verdict)}</td><td>${esc(x.title)}<blockquote>“${esc(ev.quote)}”<br><small>${docName(c, ev.doc)}, page ${ev.page}</small></blockquote></td></tr>`; }).join('')}</tbody></table>` : '<p>No control is supported by verified evidence yet.</p>'}
        <div class="sig">Prepared with e-Trust: rule library v${esc(app.library.version)}, scoring v${esc(app.scoring.version)}, prompt ${esc(c.run.promptVersion)}. Step 3 ${['ai', 'replay'].includes(c.run.mode) ? 'used Claude to draft findings; code checked every quote against the source; every finding was decided by the analyst named above' : c.run.mode === 'compromised' ? 'was a red-team simulation' : 'used no AI'}. This memo is a first-pass internal assessment, not a certificate of compliance.
          <div class="hash" style="margin-top:8px">Audit log: ${c.log.length} entries. Latest fingerprint ${esc(c.log[c.log.length - 1]?.hash || '')}</div></div>
        <div class="sigblock"><div><b>${signed ? esc(c.signoff.by) : '&nbsp;'}</b>Reviewing analyst${signed ? `, ${fmtDate(c.signoff.at)}` : ''}</div><div><b>&nbsp;</b>Second line review (Compliance)</div></div>
      </article>
      <div class="side">
        <div class="card"><h2 style="font-size:16px">Before you sign</h2>
          <ul class="todo">
            <li><span class="c ${p.complete ? 'ok' : ''}">${p.complete ? '✓' : ''}</span><span>Findings decided <span class="muted">(${p.decided} of ${p.total})</span>${p.complete ? '' : `<br><a href="#r-${c.id}-decide">Go back and decide them</a>`}</span></li>
            <li><span class="c ${c._verified === true ? 'ok' : c._verified === false ? 'bad' : ''}" id="vc">${c._verified === true ? '✓' : c._verified === false ? '✕' : ''}</span><span>Audit log intact <span class="muted">(checked when you sign)</span><br><button class="link" id="ver">Check it now</button></span></li>
          </ul>
          <div id="vres"></div>
          <button class="btn go" id="sign" ${signed ? 'disabled' : ''}>${signed ? 'Signed off' : 'Sign off as ' + esc(app.analyst)}</button>
          ${signed ? '' : `<p class="muted small">${p.complete ? 'The audit log is checked automatically when you sign.' : `${p.total - p.decided} finding${p.total - p.decided === 1 ? ' is' : 's are'} undecided. You can decide them first, or settle them in one step when you sign.`}</p>`}</div>
        <div class="card"><h3>Audit log</h3><p class="muted small">Every action is chained to the one before it with SHA-256. Change any past entry and the chain breaks at that point.</p>
          <div class="row" style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn small" id="log">Open the log</button><button class="btn small" id="tamper">Try to tamper with it</button></div></div>
        <div class="card"><h3>Export</h3><div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn small" id="copy">Copy as text</button><button class="btn small" id="print">Print or save as PDF</button></div></div>
        ${signed ? `<a class="btn go" href="#choose">Review another vendor</a><button class="btn" data-drawer="results">See pilot results</button>` : ''}
      </div></div></div>`;
  c._justSigned = false;
  $('#ver').onclick = async () => { const r = await verifyChain(c.log); c._verified = r.ok; $('#vres').innerHTML = `<p class="res ${r.ok ? 'ok' : 'bad'}">${r.ok ? `All ${r.checked} entries intact. Nothing has been changed since it was written.` : `Chain broken at entry ${r.brokenAt}: ${esc(r.reason)}.`}</p>`;
    await append(c.log, { actor: app.analyst, action: 'Integrity verified', detail: r.ok ? `${r.checked} entries intact` : `Broken at ${r.brokenAt}` }); await saveCase(c); const vc = $('#vc'); vc.className = 'c ' + (r.ok ? 'ok' : 'bad'); vc.textContent = r.ok ? '✓' : '✕'; };
  $('#tamper').onclick = () => tamperTest(c);
  $('#log').onclick = () => openDrawer('log', c);
  $('#copy').onclick = () => copyText(memoText(c), 'Memo');
  $('#print').onclick = () => { try { window.print(); } catch { toast('Printing is blocked here. Use Copy as text.'); } };
  $('#sign').onclick = () => confirmSign(c);
  $$('#view [data-drawer]').forEach(b => b.onclick = () => openDrawer(b.dataset.drawer));
  actions({ back: `#r-${c.id}-decide`, hint: signed ? 'Review complete.' : 'Read the memo, then sign it off from the panel on the right.' });
}

// Sign-off: checks the audit log, settles any undecided findings conservatively, then locks the memo.
function confirmSign(c) {
  const open = app.library.controls.filter(x => c.findings?.[x.id] && !c.decisions?.[x.id]);
  const st = (x) => c.findings[x.id].result.status;
  const verified = open.filter(x => st(x) === 'verified'), rest = open.filter(x => st(x) !== 'verified');
  dialog(`<h2>Sign off this memo?</h2>
    ${open.length ? `<p>${open.length} finding${open.length === 1 ? ' is' : 's are'} still undecided. If you sign now, they are settled like this:</p>
      <ul style="margin:0;padding-left:20px;display:grid;gap:4px">${verified.length ? `<li><b>${verified.length}</b> with a verified quote: accepted as drafted</li>` : ''}${rest.length ? `<li><b>${rest.length}</b> without verified evidence: recorded as <b>Not met</b></li>` : ''}</ul>
      <p class="muted small">Each is recorded in the audit log under your name as settled at sign-off, and left out of the agreement statistics. Anything not proven is treated as not met.</p>`
      : `<p>You have decided all ${progress(c, app.library).total} findings.</p>`}
    <p class="muted small">e-Trust checks the audit log for tampering, then records your name, the time and the log’s latest fingerprint. Findings are then locked.</p>
    <div id="signres"></div>
    <div class="acts"><button class="btn" data-close>Cancel</button><button class="btn go" id="yes">${open.length ? `Settle ${open.length} and sign off` : 'Sign off'}</button></div>`,
    (d, close) => { $('#yes', d).onclick = async () => {
      $('#yes', d).disabled = true;
      const chk = await verifyChain(c.log);
      if (!chk.ok) { $('#signres', d).innerHTML = `<p class="res bad">The audit log is broken at entry ${chk.brokenAt}. Sign-off is not possible until this is investigated.</p>`; return; }
      c._verified = true;
      await append(c.log, { actor: app.analyst, action: 'Integrity verified', detail: `${chk.checked} entries intact` });
      for (const x of verified) await decide(c, x, { action: 'accept', evidence: app.scoring.defaultEvidence, note: 'Settled at sign-off: verified draft accepted', bulk: true }, app.analyst);
      for (const x of rest) await decide(c, x, { action: c.findings[x.id].result.verdict === 'not_met' ? 'accept' : 'reject', verdict: 'not_met', maturity: 0, evidence: app.scoring.defaultEvidence, note: 'Settled at sign-off: no verified evidence, treated as not met', bulk: true }, app.analyst);
      try { await signOff(c, app.library, app.analyst); } catch (e) { $('#signres', d).innerHTML = `<p class="res bad">${esc(e.message)}</p>`; return; }
      await saveCase(c); close(); toast('Memo signed off'); drawSignoff(c);
    }; });
}

async function tamperTest(c) {
  if (c.log.length < 3) { toast('Not enough entries yet'); return; }
  const copy = JSON.parse(JSON.stringify(c.log));
  const i = copy.findIndex(e => /accepted|Draft finding/.test(e.action)) >= 0 ? copy.findIndex(e => /accepted|Draft finding/.test(e.action)) : 1;
  const before = copy[i].detail;
  copy[i].detail = 'Met, maturity 3 [quietly edited]';
  const r = await verifyChain(copy);
  dialog(`<h2>Tamper test</h2><p>On a copy of the log, entry ${copy[i].seq} (“${esc(copy[i].action)}${copy[i].target ? `, ${esc(copy[i].target)}` : ''}”) was changed from</p>
    <p class="res bad">“${esc(before)}” to “${esc(copy[i].detail)}”</p>
    <p class="res ${r.ok ? 'bad' : 'ok'}">${r.ok ? 'Verification did not notice. This should never happen.' : `Verification caught it: the chain breaks at entry ${r.brokenAt}. ${esc(r.reason)}.`}</p>
    <p class="muted small">The real log is untouched.</p><div class="acts"><button class="btn go" data-close>Close</button></div>`);
}

function memoText(c) {
  const { s, p, lead, fups } = memoData(c);
  return [`AI RISK MEMO`, `Firm: ${c.vendor}`, `Reviewed: ${c.service}`, `Case: ${c.ref} (${c.type})`,
    `Status: ${c.status === 'signed_off' ? `Signed off by ${c.signoff.by}, ${fmtDate(c.signoff.at)}` : `Draft, ${p.decided} of ${p.total} decided`}`, '', lead, '', 'Ratings by area',
    ...s.areas.map(a => `- ${a.name}: ${a.value ?? '–'} (${ratingWord(a.rating)})`), '', 'Questions to send the vendor',
    ...(fups.length ? fups.map((q, i) => `${i + 1}. ${q.id}: ${q.text}`) : ['None.']), '',
    `Rule library v${app.library.version}. Audit log fingerprint: ${c.log[c.log.length - 1]?.hash || ''}`].join('\n');
}

// ---------- Drawers ----------
function openDrawer(kind, c) {
  const el = $('#drawer');
  const title = { saved: 'Saved reviews', library: 'Rule library', how: 'How e-Trust works', results: 'Pilot results', log: 'Audit log' }[kind];
  el.innerHTML = `<div class="panel"><div class="ph"><h2>${title}</h2><button class="btn small" id="dclose">Close</button></div><div class="pb" id="dbody"></div></div>`;
  el.hidden = false;
  el.onclick = (e) => { if (e.target === el) closeDrawer(); };
  $('#dclose').onclick = closeDrawer;
  const b = $('#dbody');
  if (kind === 'saved') drawSaved(b);
  else if (kind === 'library') drawLibrary(b);
  else if (kind === 'how') drawHow(b);
  else if (kind === 'results') drawResults(b);
  else if (kind === 'log') drawLog(b, c);
  $('#dclose').focus();
}
function closeDrawer() { const el = $('#drawer'); el.hidden = true; el.innerHTML = ''; }
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeDrawer(); const d = $('#dialog'); if (!d.hidden) { d.hidden = true; d.innerHTML = ''; } } });

function drawSaved(b) {
  const cases = [...app.cases.values()].sort((a, z) => (z.savedAt || z.createdAt || '').localeCompare(a.savedAt || a.createdAt || ''));
  b.innerHTML = cases.length ? `<div class="card scroll"><table class="t"><thead><tr><th>Vendor</th><th>Step reached</th><th>Rating</th><th>Updated</th><th></th></tr></thead><tbody>${cases.map(c => {
    const s = c.findings ? scoreOf(c) : null;
    const stepIdx = c.status === 'signed_off' ? 5 : (c.stage ?? 1);
    return `<tr><td><b>${esc(c.vendor)}</b><div class="small muted">${esc(c.service)}</div></td><td>${c.status === 'signed_off' ? 'Signed off' : esc(STEPS[stepIdx].name)}</td>
      <td>${s ? `<span class="pill ${s.overallRating}">${ratingWord(s.overallRating)}</span>` : '<span class="muted">–</span>'}</td><td class="small muted nowrap">${fmtDay(c.savedAt || c.createdAt)}</td>
      <td class="nowrap"><a class="btn small" href="#r-${c.id}-${STEPS[stepIdx].key}">Open</a> <button class="btn small ghost" data-del="${c.id}">Delete</button></td></tr>`; }).join('')}</tbody></table></div>
    <p class="muted small">${app.store.remote ? 'Saved to your claude.ai workspace.' : 'Saved in this browser.'}</p>`
    : `<div class="card pad"><p>No reviews yet.</p><a class="btn go" href="#choose" style="margin-top:12px">Start a review</a></div>`;
  $$('[data-del]', b).forEach(x => x.onclick = async () => { await deleteSaved(x.dataset.del); app.cases.delete(x.dataset.del); drawSaved(b); });
  $$('a', b).forEach(a => a.addEventListener('click', closeDrawer));
}

function drawLibrary(b) {
  const L = app.library, S = app.scoring;
  let filter = 'all';
  b.innerHTML = `<p class="muted">Version ${esc(L.version)}, ${L.controls.length} controls, owned by ${esc(L.owner)}. Each control is one testable statement drawn from HKMA, SFC, PCPD and ISO/IEC 42001 sources, with the evidence that would prove it. ${esc(L.status)}.</p>
    <div style="display:flex;gap:8px;flex-wrap:wrap" id="lf"><button class="btn small go" data-f="all">All</button>${L.domains.map(d => `<button class="btn small" data-f="${d.id}">${esc(d.name)}</button>`).join('')}</div>
    <div class="card scroll"><table class="t"><thead><tr><th>ID</th><th>Control</th><th>Met if the document…</th><th>Source</th></tr></thead><tbody id="lt"></tbody></table></div>
    <h2 style="font-size:20px">Scoring</h2>
    <div class="card scroll"><table class="t"><thead><tr><th>Score</th><th>Maturity</th><th>Meaning</th></tr></thead><tbody>${S.maturity.map(m => `<tr><td>${m.score}</td><td>${esc(m.label)}</td><td>${esc(m.meaning)}</td></tr>`).join('')}</tbody></table></div>
    <p class="muted small">Control score = maturity ÷ 3 × evidence factor (${S.evidence.map(e => `${esc(e.label.toLowerCase())} ${e.factor.toFixed(2)}`).join('; ')}). Area score = average × 100. Green from ${S.thresholds.green}, Amber from ${S.thresholds.amber}, otherwise Red. ${esc(S.criticalRule)}</p>`;
  const draw = () => { $('#lt', b).innerHTML = L.controls.filter(c => filter === 'all' || c.domain === filter).map(c => `<tr><td class="nowrap"><b>${c.id}</b>${c.critical ? '<div class="crit">Critical</div>' : ''}${c.agentOnly ? '<div class="small muted">Agents only</div>' : ''}</td><td>${esc(c.title)}</td><td class="small">${esc(c.metIf)}</td><td class="small">${esc(c.source)}</td></tr>`).join(''); };
  $$('#lf [data-f]', b).forEach(x => x.onclick = () => { filter = x.dataset.f; $$('#lf [data-f]', b).forEach(y => y.classList.toggle('go', y === x)); draw(); });
  draw();
}

function drawHow(b) {
  b.innerHTML = `<p style="font-size:17px">Eight steps run behind the six screens. Seven are ordinary code a bank’s IT and audit teams can read line by line. One uses AI, and its answer is checked before anyone sees it.</p>
    <div class="card scroll"><table class="t"><thead><tr><th>Step</th><th>What it does</th><th>Code file</th></tr></thead><tbody>${PIPE.map(s => `<tr${s.ai ? ' style="background:#fffbe3"' : ''}><td class="nowrap"><b>${s.n}. ${s.name}</b>${s.ai ? ' <span class="pill" style="background:var(--hl);color:#3d3300">AI</span>' : ''}</td><td>${esc(s.what)}</td><td class="small nowrap">${s.file}</td></tr>`).join('')}</tbody></table></div>
    <div class="cando"><div class="card pad y"><h2>The AI may</h2><ul><li>Read five masked passages for one control</li><li>Answer in a fixed JSON format</li><li>Use prompt ${esc(PROMPT_VERSION)}, which you can inspect on every finding</li></ul></div>
      <div class="card pad n"><h2>The AI may not</h2><ul><li>See the whole document or personal data</li><li>Take actions or change records</li><li>Show a quote that is not on the page</li><li>Decide a finding or sign the memo</li></ul></div></div>
    <div class="card pad"><h3>Where data goes</h3><ul style="margin:8px 0 0;padding-left:20px;display:grid;gap:6px"><li>Documents are read in your browser and stay there.</li><li>Only masked passages for one control at a time reach the AI step.</li><li>Cases and audit logs are saved ${app.store.remote ? 'to your claude.ai workspace' : 'in this browser'}. Documents are never shared.</li><li>In a bank, step 4 would call the bank’s own approved model hosted in Hong Kong.</li></ul></div>
    <div class="card pad"><h3>Rules are data, not code</h3><p class="muted" style="margin-top:6px">The 33 controls, their search terms and the scoring rubric live in controls.json and scoring.json. Compliance can change a control, a weight or a threshold without touching code, and every case records the library version it used.</p>
      <p class="muted small" style="margin-top:10px">Built for SMBP FinHack 2026. The prototype was written with help from AI coding tools; the control library, scoring method and review design come from the team’s e-Trust design for the 2026 ICBC Cup.</p></div>`;
}

function drawResults(b) {
  const cases = [...app.cases.values()].filter(c => c.findings && c.run.mode !== 'compromised');
  const rows = cases.map(c => ({ c, a: agreement(c, app.library), p: progress(c, app.library) }));
  const rev = rows.filter(r => r.a.comparable);
  const agree = rev.reduce((n, r) => n + r.a.agree, 0), comp = rev.reduce((n, r) => n + r.a.comparable, 0);
  const all = [...app.cases.values()].filter(c => c.findings);
  const verified = all.reduce((n, c) => n + (c.run.verified || 0), 0), blocked = all.reduce((n, c) => n + (c.run.blocked || 0), 0);
  const injCaught = all.some(c => (c.passages || []).some(p => p.quarantined));
  const pill = (ok) => ok == null ? '<span class="pill pending">Not yet tested</span>' : ok ? '<span class="pill green">Met</span>' : '<span class="pill red">Not met</span>';
  b.innerHTML = `<p style="font-size:17px">How e-Trust’s drafts compare with analysts’ decisions, against the Gate 1 targets of the launch plan. Counted from the reviews on this device.</p>
    <div class="card scroll"><table class="t"><thead><tr><th>Gate 1 criterion</th><th>Target</th><th>Result</th><th></th></tr></thead><tbody>
      <tr><td>Analyst agrees with the AI verdict</td><td>85% or more</td><td>${comp ? `${pct(agree / comp)} (${agree} of ${comp})` : 'No decisions yet'}</td><td>${comp >= 20 ? pill(agree / comp >= 0.85) : `<span class="pill pending">${comp ? `Needs ${20 - comp} more` : 'Not yet tested'}</span>`}</td></tr>
      <tr><td>Quotes shown to analysts verified word for word</td><td>100%</td><td>${verified ? `${verified} of ${verified}` : '–'}</td><td>${pill(verified ? true : null)}</td></tr>
      <tr><td>Invented quotes stopped before the analyst</td><td>All</td><td>${blocked} blocked</td><td>${pill(all.length ? true : null)}</td></tr>
      <tr><td>Hidden instruction kept away from the AI</td><td>Caught</td><td>${injCaught ? 'Quarantined' : 'Try the NovaPay sample'}</td><td>${pill(injCaught || null)}</td></tr></tbody></table></div>
    <p class="muted small">Agreement is judged after at least 20 one-by-one decisions. Bulk acceptances and simulated red-team runs are left out.</p>
    <div class="card scroll"><table class="t"><thead><tr><th>Vendor</th><th>Step 3</th><th class="num">Decided</th><th class="num">Agreement</th><th class="num">Overridden</th><th class="num">Bulk-accepted</th><th class="num">Verified</th><th class="num">Blocked</th><th class="num">Draft time</th><th class="num">Your time</th></tr></thead><tbody>
      ${rows.map(({ c, a, p }) => `<tr><td><b>${esc(c.vendor)}</b></td><td>${esc(modeName(c.run))}</td><td class="num">${p.decided}/${p.total}</td><td class="num">${a.comparable ? pct(a.rate) : '–'}</td><td class="num">${a.counts.reject + a.counts.edit}</td><td class="num">${a.bulk}</td><td class="num">${c.run.verified}</td><td class="num">${c.run.blocked}</td><td class="num">${dur(c.run.ms)}</td><td class="num">${dur(c.review?.activeMs)}</td></tr>`).join('') || '<tr><td colspan="10" class="muted">No reviews drafted yet.</td></tr>'}
    </tbody></table></div>
    <p class="muted small">For comparison, the e-Trust business case estimates about 40 hours of manual reading per vendor today (team estimate, to be measured in a pilot).</p>`;
}

function drawLog(b, c) {
  if (!c) { b.innerHTML = '<p class="muted">Open a review to see its log.</p>'; return; }
  b.innerHTML = `<p class="muted">Append-only. Each entry stores the SHA-256 fingerprint of the entry before it.</p>
    <div class="card scroll"><table class="t"><thead><tr><th class="num">#</th><th>Time</th><th>By</th><th>Action</th><th>Item</th><th>Detail</th><th>Fingerprint</th></tr></thead><tbody>
    ${c.log.slice().reverse().map(e => `<tr><td class="num">${e.seq}</td><td class="small nowrap">${fmtDate(e.at)}</td><td class="nowrap">${esc(e.actor)}</td><td class="nowrap">${esc(e.action)}</td><td class="nowrap">${esc(e.target || '')}</td><td class="small">${esc(e.detail || '')}</td><td class="small muted nowrap" title="${esc(e.hash)}">${esc(e.hash.slice(0, 10))}…</td></tr>`).join('')}</tbody></table></div>`;
}
