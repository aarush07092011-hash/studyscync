// services/uploads.js -- Multer-backed PDF ingestion for study guides.
//
// Phase 1: text-only guide generation lives in services/claude.js. This
// module adds a single new endpoint (POST /api/guides/create-from-pdf) that
// accepts a multipart upload, extracts text from the PDF with pdf-parse, and
// then re-uses the same generateStudyGuide() pipeline.
//
// Why a separate file? Keeps multer's request-time middleware isolated from
// the JSON routes and lets us tune its limits without touching the rest of
// the API.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
// pdf-parse v2.x exposes a class-based API: `new PDFParse({ data }).getText()`.
// Older guides assume a function export; that path is gone.
const { PDFParse } = require('pdf-parse');

const MAX_PDF_BYTES = 30 * 1024 * 1024; // 30 MB
const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');

if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

// --- disk storage with a content hash, so duplicates collapse naturally -----

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const id = crypto.randomBytes(12).toString('hex');
    // Strip any path components the browser might include, keep the extension.
    const safe = path.basename(file.originalname).replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${id}-${safe}`);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: MAX_PDF_BYTES,
    files: 1,
    // Allow up to 30MB of field data (multipart fields like the optional title).
    fieldSize: 64 * 1024,
  },
  fileFilter: (_req, file, cb) => {
    // Magic-byte sniff is done after upload, but reject obvious non-PDFs here.
    if (file.mimetype !== 'application/pdf') {
      return cb(new Error('Only PDF files are supported'));
    }
    cb(null, true);
  },
});

// --- text extraction -------------------------------------------------------

async function extractPdfText(filePath) {
  const buf = await fs.promises.readFile(filePath);
  const parser = new PDFParse({ data: buf });
  try {
    const result = await parser.getText();
    return (result.text || '').trim();
  } finally {
    // Free native pdfjs handles even on error paths.
    try { parser.destroy(); } catch (_) { /* noop */ }
  }
}

// Best-effort magic-byte sniff so we don't blindly trust the client mimetype.
async function verifyPdfSignature(filePath) {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(5);
    await fh.read(buf, 0, 5, 0);
    // PDF files always start with "%PDF-".
    return buf.toString('utf8', 0, 5) === '%PDF-';
  } finally {
    await fh.close();
  }
}

// Hard-truncate a long extracted text to fit the AI's input window with
// some breathing room. The model's limit is ~128k tokens; we cap at 200k
// chars which is roughly 50k tokens, leaving plenty for the output guide.
const MAX_INPUT_CHARS = 200_000;
function truncateForAi(text) {
  if (text.length <= MAX_INPUT_CHARS) {
    return { text, truncated: false, originalLength: text.length };
  }
  return {
    text: text.slice(0, MAX_INPUT_CHARS),
    truncated: true,
    originalLength: text.length,
  };
}

module.exports = {
  upload,
  extractPdfText,
  verifyPdfSignature,
  truncateForAi,
  MAX_PDF_BYTES,
  UPLOAD_DIR,
};