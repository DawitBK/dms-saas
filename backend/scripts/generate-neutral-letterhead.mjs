// Draws the neutral letterhead this edition ships (assets/letterheads/examplecorp-group-letterhead.pdf): one A4 page, a wordmark at the top and a
// footer line, nothing else. A deployment replaces the file with its own artwork (same name, same A4 size) and re-runs rasterize-letterhead.mjs to
// refresh the PNG the browser shows. The page size matches the company artwork this edition was derived from, so the letter layout's margins hold.
//
// It also writes the PNG preview (frontend/public/letterhead/). It does not use rasterize-letterhead.mjs for that: pdfjs needs its standard-font data
// to draw the standard Helvetica this page uses, and without it the PNG comes out with the rules and no text.
//
//   cd backend && node scripts/generate-neutral-letterhead.mjs
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createCanvas } from 'canvas';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const A4 = { width: 595.276, height: 841.89 };
const outPath = path.resolve(process.cwd(), 'assets/letterheads/examplecorp-group-letterhead.pdf');

const doc = await PDFDocument.create();
doc.setTitle('Example Corp letterhead (neutral)');
doc.setCreator('generate-neutral-letterhead.mjs');
const page = doc.addPage([A4.width, A4.height]);
const bold = await doc.embedFont(StandardFonts.HelveticaBold);
const regular = await doc.embedFont(StandardFonts.Helvetica);

const ink = rgb(0.12, 0.23, 0.37);
const accent = rgb(0.62, 0.48, 0.2);
const grey = rgb(0.4, 0.4, 0.4);
const margin = 56;

// header: wordmark and a short accent rule
page.drawText('EXAMPLE CORP', { x: margin, y: A4.height - 64, size: 22, font: bold, color: ink });
page.drawRectangle({ x: margin, y: A4.height - 76, width: 64, height: 3, color: accent });

// footer: a hairline and one line of contact details
page.drawLine({ start: { x: margin, y: 74 }, end: { x: A4.width - margin, y: 74 }, thickness: 0.6, color: grey });
const footer = 'Example Corp  |  1 Example Street, Example City  |  info@examplecorp.com  |  www.examplecorp.com';
const size = 8;
const width = regular.widthOfTextAtSize(footer, size);
page.drawText(footer, { x: (A4.width - width) / 2, y: 58, size, font: regular, color: grey });

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, await doc.save());
console.log('Wrote', outPath);

// PNG preview, 3x the PDF's native 72 dpi, as rasterize-letterhead.mjs does.
const pdfjsLib = await import('pdfjs-dist/legacy/build/pdf.mjs');
const fontDir = path.join(path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')), 'standard_fonts').replaceAll('\\', '/') + '/';
const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(fs.readFileSync(outPath)), standardFontDataUrl: fontDir }).promise;
const viewport = (await pdf.getPage(1)).getViewport({ scale: 3 });
const canvas = createCanvas(viewport.width, viewport.height);
await (await pdf.getPage(1)).render({ canvasContext: canvas.getContext('2d'), viewport, canvas }).promise;
const pngPath = path.resolve(process.cwd(), '../frontend/public/letterhead/examplecorp-group-letterhead.png');
fs.mkdirSync(path.dirname(pngPath), { recursive: true });
fs.writeFileSync(pngPath, canvas.toBuffer('image/png'));
console.log('Wrote', pngPath, canvas.width, 'x', canvas.height);
