// Step 1 · PARSE
// Turns a PDF into pages of text. Every piece of text keeps its page number
// and its position on the page, so a quote can later be traced back and
// highlighted exactly where it appears.
// No AI is used in this step.

const HIDDEN_FONT_PT = 3; // text smaller than this is almost invisible to a human reader

// Convert one page's pdf.js text content into our own format.
// Positions are stored as fractions of the page (0–1) so they fit any zoom level.
export function pageFromTextContent(textContent, viewport, pageNumber) {
  const W = viewport.width, H = viewport.height;
  const items = [];
  let text = '';
  for (const it of textContent.items) {
    if (typeof it.str !== 'string') continue;
    const [a, b, c, d, e, f] = multiply(viewport.transform, it.transform);
    const fontPx = Math.hypot(c, d) || Math.hypot(a, b);
    const width = it.width * viewport.scale;
    if (it.str.length) {
      // add a space between items unless one is already there
      if (text && !/\s$/.test(text) && !/^\s/.test(it.str)) text += ' ';
      const start = text.length;
      text += it.str;
      items.push({
        s: it.str,
        start, end: text.length,
        x: e / W, y: (f - fontPx) / H, w: width / W, h: (fontPx * 1.15) / H,
        hidden: fontPx / viewport.scale < HIDDEN_FONT_PT
      });
    }
    if (it.hasEOL && text && !/\s$/.test(text)) text += ' ';
  }
  return { n: pageNumber, ratio: H / W, text: text.trim(), items };
}

function multiply(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1], m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3], m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4], m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
  ];
}

// Browser only: read an uploaded PDF file with pdf.js.
let pdfjs = null;
async function loadPdfJs() {
  if (pdfjs) return pdfjs;
  pdfjs = await import('./pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('./pdf.worker.min.mjs', import.meta.url).href;
  return pdfjs;
}

export async function parsePdfFile(file, onProgress = () => {}) {
  const lib = await loadPdfJs();
  const data = new Uint8Array(await file.arrayBuffer());
  const pdf = await lib.getDocument({ data }).promise;
  const pages = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const viewport = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    const p = pageFromTextContent(tc, viewport, i);
    p.image = await renderPage(page, 1.6);
    pages.push(p);
    onProgress(i, pdf.numPages);
  }
  return { name: file.name, pageCount: pdf.numPages, pages };
}

async function renderPage(page, scale) {
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(vp.width);
  canvas.height = Math.floor(vp.height);
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
  return canvas.toDataURL('image/jpeg', 0.82);
}

// Plain-text upload (for policies sent as .txt). One "page" per form feed or per 3,000 characters.
export async function parseTextFile(file) {
  const raw = await file.text();
  const parts = raw.includes('\f') ? raw.split('\f') : chunkText(raw, 3000);
  const pages = parts.map((t, i) => ({ n: i + 1, ratio: 1.3, text: t.replace(/\s+/g, ' ').trim(), items: [] }));
  return { name: file.name, pageCount: pages.length, pages };
}

function chunkText(s, size) {
  const out = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out.length ? out : [''];
}

// Split pages into passages of one to a few sentences. Each passage remembers
// its page and its exact character range, which is what makes quote checking possible.
export function toPassages(doc, docIndex = 0) {
  const passages = [];
  const boiler = boilerplate(doc);
  for (const page of doc.pages) {
    // split the page around repeated headers, footers and banners
    // cut points: repeated boilerplate, and paragraph breaks (a vertical gap
    // clearly larger than normal line spacing)
    const cuts = page.items.filter(it => boiler.has(it.s.trim())).map(it => [it.start, it.end]);
    for (let i = 1; i < page.items.length; i++) {
      const a = page.items[i - 1], b = page.items[i];
      if (b.y - a.y > a.h * 1.5) cuts.push([b.start, b.start]);
    }
    cuts.sort((x, y) => x[0] - y[0]);
    let from = 0;
    for (const [a, b] of [...cuts, [page.text.length, page.text.length]]) {
      if (a > from) paragraph(from, a);
      from = Math.max(from, b);
    }
    // one passage per paragraph; long paragraphs are split at sentence ends
    function paragraph(a, b) {
      const sentences = splitSentences(page.text.slice(a, b)).map(s => ({ start: s.start + a, end: s.end + a }));
      let buf = null;
      for (const s of sentences) {
        if (!buf) buf = { start: s.start, end: s.end };
        else buf.end = s.end;
        if (page.text.slice(buf.start, buf.end).split(/\s+/).length >= 45) { push(buf); buf = null; }
      }
      if (buf) push(buf);
    }
    function push(b) {
      const text = page.text.slice(b.start, b.end).trim();
      if (text.split(/\s+/).length < 4) return;
      passages.push({ id: `D${docIndex + 1}-P${passages.length + 1}`, doc: docIndex, page: page.n, start: b.start, end: b.end, text });
    }
  }
  return passages;
}

// Text that repeats on most pages (print headers, footers, cookie banners) is
// not evidence. It is left out of passages but stays visible on the page.
function boilerplate(doc) {
  const set = new Set();
  if (doc.pages.length < 2) return set;
  const count = new Map();
  for (const p of doc.pages) {
    for (const s of new Set(p.items.map(it => it.s.trim()).filter(s => s.length > 3))) count.set(s, (count.get(s) || 0) + 1);
  }
  const min = Math.max(2, Math.ceil(doc.pages.length * 0.6));
  for (const [s, n] of count) if (n >= min) set.add(s);
  // page numbers such as "Page 3" or "3/8"
  for (const p of doc.pages) for (const it of p.items) if (/^(page\s*)?\d+(\s*(of|\/)\s*\d+)?$/i.test(it.s.trim())) set.add(it.s.trim());
  return set;
}

// A sentence ends at . ! or ? followed by a space and a capital letter,
// or at a bullet. Decimals such as "TLS 1.2" are left whole.
export function splitSentences(text) {
  const out = [];
  let start = 0;
  const close = (end) => {
    const seg = text.slice(start, end);
    const lead = seg.length - seg.trimStart().length;
    const s = start + lead, e = start + seg.trimEnd().length;
    if (e > s) out.push({ start: s, end: e });
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '•' || ch === '▪' || ch === '●') { close(i); start = i + 1; continue; }
    if ((ch === '.' || ch === '!' || ch === '?') && /\s/.test(text[i + 1] || ' ') && /[A-Z“"(•\d]/.test(text.slice(i + 1).trimStart()[0] || 'A')) {
      close(i + 1); start = i + 1;
    }
  }
  close(text.length);
  return out;
}
