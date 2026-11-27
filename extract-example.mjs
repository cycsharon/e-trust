// Prepares a real PDF as a built-in example case.
// Uses the same parsing code as the app (1-parse.js), so page text and
// quote positions match exactly what the browser would produce.
// Usage: node extract-example.mjs <file.pdf> <outDir> <pdfjsPath>
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pageFromTextContent } from './1-parse.js';

const [file, outDir, pdfjsPath] = process.argv.slice(2);
const pdfjs = await import(pdfjsPath);
const data = new Uint8Array(fs.readFileSync(file));
const pdf = await pdfjs.getDocument({ data, useSystemFonts: true }).promise;
fs.mkdirSync(outDir, { recursive: true });

const pages = [];
for (let i = 1; i <= pdf.numPages; i++) {
  const page = await pdf.getPage(i);
  const viewport = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const p = pageFromTextContent(tc, viewport, i);
  p.image = `p${i}.jpg`;
  pages.push(p);
}
// page images at a readable resolution
execFileSync('pdftoppm', ['-jpeg', '-jpegopt', 'quality=78', '-r', '110', file, path.join(outDir, 'p')]);
for (const f of fs.readdirSync(outDir)) {
  const m = f.match(/^p-0*(\d+)\.jpg$/);
  if (m) fs.renameSync(path.join(outDir, f), path.join(outDir, `p${m[1]}.jpg`));
}
fs.writeFileSync(path.join(outDir, 'doc.json'), JSON.stringify({ name: path.basename(file), pageCount: pdf.numPages, pages }));
console.log(outDir, pdf.numPages, 'pages', pages.reduce((n, p) => n + p.text.length, 0), 'chars');
