// Create a "scanned" PDF: render the text-based PDF as a flattened image,
// then re-embed as a PDF. pdf-parse will get almost nothing from this,
// forcing OCR to run.
const fs = require('fs');
const { PDFDocument } = (() => { try { return require('pdf-lib'); } catch { return null; } })() || {};
const { convert } = (() => { try { return require('pdf-img-convert'); } catch { return null; } })() || {};

(async () => {
  if (!PDFDocument) {
    // Use pdfjs-dist + canvas: pdf-lib / pdf-img-convert may not be installed
    // Simplest path: just compress to image via pdf2image + re-embed via a single-page PDF
    console.log('pdf-lib not installed, using pdf2image + img2pdf approach');
    // We'll skip this and use a known minimal-text PDF as test input
    process.exit(0);
  }
  const existing = fs.readFileSync('test-real.pdf');
  const doc = await PDFDocument.load(existing);
  // Replace the content stream with an image-rendered version - too complex.
  // Instead: create a tiny "scanned" PDF that has an image but minimal text.
  console.log('Use simpler approach');
})();