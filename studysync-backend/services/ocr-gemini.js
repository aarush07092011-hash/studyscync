// services/ocr-gemini.js -- page-by-page OCR for scanned/image-only PDFs,
// powered by Google Gemini Flash Lite's vision capability.
//
// We replaced the old PaddleOCR Python service (and the in-process tesseract
// fallback) with this single-file Node implementation:
//   1. Render each page of the PDF to a PNG bitmap via pdf-parse's
//      `getScreenshot` (re-uses the same library that powers direct text
//      extraction, so no Poppler / system binary dependency).
//   2. Send each PNG to Gemini Flash Lite as an inline image.
//   3. Concatenate per-page text with page-break markers.
//
// Free-tier considerations:
//   - Free Gemini has per-minute and per-day request limits. We default to
//     OCR_CONCURRENCY=2 so a 20-page PDF doesn't burst the limit.
//   - On HTTP 429 we wait for the Retry-After header (or 5s) and retry once
//     per page; subsequent 429s surface to the caller.
//
// Env:
//   OCR_ENABLED        "true"/"false"  default true
//   OCR_PAGE_LIMIT     max pages per PDF (default 20)
//   OCR_DPI            render scale; 2.0 ~= 144 DPI (default 2.0)
//   OCR_TIMEOUT_MS     per-page request timeout in ms (default 120000)
//   OCR_CONCURRENCY    parallel Gemini calls (default 2)
//   GEMINI_API_KEY     your free-tier key
//   GEMINI_MODEL       default 'gemini-2.5-flash-lite'

const fs = require('fs');
const axios = require('axios');
const { PDFParse } = require('pdf-parse');

const GEMINI_VISION_URL =
  'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';

function isEnabled() {
  return String(process.env.OCR_ENABLED || 'true').toLowerCase() !== 'false';
}

function pageLimit() {
  return parseInt(process.env.OCR_PAGE_LIMIT || '20', 10);
}

function renderScale() {
  // pdf-parse's getScreenshot takes a `scale` factor; 2.0 ~ 144 DPI which is
  // a good balance between OCR accuracy and upload size.
  return parseFloat(process.env.OCR_DPI || '2.0');
}

function concurrency() {
  return Math.max(1, parseInt(process.env.OCR_CONCURRENCY || '2', 10));
}

function timeoutMs() {
  return parseInt(process.env.OCR_TIMEOUT_MS || '120000', 10);
}

function requireGeminiKey() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.startsWith('***') || apiKey.length < 20) {
    throw new Error('GEMINI_API_KEY is missing or still set to the placeholder value');
  }
  return apiKey;
}

/**
 * Render each page of a PDF to a PNG buffer.
 * Returns [{ pageNumber, png: Buffer }, ...].
 */
async function renderPages(filePath) {
  const buf = await fs.promises.readFile(filePath);
  const parser = new PDFParse({ data: buf });
  const scale = renderScale();
  const limit = Math.min(pageLimit(), 100); // hard cap; gemini inline images have a ~20MB total request limit
  const pages = [];
  try {
    const info = await parser.getInfo();
    const total = info?.total || info?.pages || 1;
    const last = Math.min(limit, total);
    for (let i = 1; i <= last; i++) {
      const shot = await parser.getScreenshot(i, { scale });
      pages.push({ pageNumber: i, png: Buffer.from(shot.data) });
    }
  } finally {
    try { parser.destroy(); } catch (_) { /* noop */ }
  }
  return pages;
}

/**
 * Send one PNG to Gemini and return the transcribed text.
 * Retries once on 429.
 */
async function ocrOnePage(apiKey, model, png, retries = 1) {
  const prompt = `You are an OCR engine. Transcribe the text on this page verbatim, preserving reading order and paragraph breaks. Output ONLY the transcribed text — no commentary, no markdown fences, no preamble. If the page is blank, output a single empty line.`;

  const body = {
    model,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          {
            type: 'image_url',
            // OpenAI-compatible image_url content type. Gemini accepts the
            // same shape via the v1beta/openai surface.
            image_url: {
              url: `data:image/png;base64,${png.toString('base64')}`,
            },
          },
        ],
      },
    ],
    temperature: 0.1,
    max_tokens: 4096,
  };

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const r = await axios.post(GEMINI_VISION_URL, body, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        timeout: timeoutMs(),
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
      });
      const text = r.data?.choices?.[0]?.message?.content;
      return (text || '').trim();
    } catch (err) {
      const status = err.response?.status;
      const apiMsg = err.response?.data?.error?.message || err.message;
      if (status === 429 && attempt < retries) {
        const waitMs = parseInt(err.response?.headers?.['retry-after'] || '5', 10) * 1000;
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }
      throw new Error(`Gemini OCR failed${status ? ` (HTTP ${status})` : ''}: ${apiMsg}`);
    }
  }
  // Unreachable; the loop either returns or throws.
  return '';
}

/**
 * OCR every page in `pages` with bounded concurrency. Returns an array
 * parallel to `pages` containing the transcribed strings.
 */
async function ocrPagesBounded(pages, onProgress) {
  const apiKey = requireGeminiKey();
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash-lite';
  const results = new Array(pages.length);
  const workers = Math.min(concurrency(), pages.length);
  let cursor = 0;

  async function workerLoop(workerIdx) {
    while (cursor < pages.length) {
      const idx = cursor++;
      const page = pages[idx];
      try {
        results[idx] = await ocrOnePage(apiKey, model, page.png);
      } catch (err) {
        // Record the error on this slot and continue with the rest. The
        // caller will see the message in the concatenated output so the
        // user knows which page(s) failed.
        results[idx] = `[OCR error on page ${page.pageNumber}: ${err.message}]`;
      }
      if (typeof onProgress === 'function') {
        const done = results.filter((r) => r !== undefined).length;
        onProgress(done, pages.length);
      }
      // Hint the loop variable is intentional (used to make the linter
      // happy in case anyone enables one).
      void workerIdx;
    }
  }

  await Promise.all(Array.from({ length: workers }, (_, i) => workerLoop(i)));
  return results;
}

/**
 * OCR a PDF on disk by sending each page to Gemini Flash Lite.
 *
 * @param {string} filePath - absolute path to the PDF
 * @param {object} [opts]
 * @param {(done: number, total: number) => void} [opts.onProgress]
 * @returns {Promise<{ text: string, pages: number, chars: number, elapsed_ms: number, engine: string }>}
 */
async function ocrPdfViaGemini(filePath, opts = {}) {
  if (!isEnabled()) {
    throw new Error('OCR is disabled (set OCR_ENABLED=true)');
  }
  if (!fs.existsSync(filePath)) {
    throw new Error('PDF not found: ' + filePath);
  }

  const startedAt = Date.now();
  const pages = await renderPages(filePath);
  if (pages.length === 0) {
    return { text: '', pages: 0, chars: 0, elapsed_ms: Date.now() - startedAt, engine: 'gemini-vision' };
  }

  const perPage = await ocrPagesBounded(pages, opts.onProgress);
  const text = perPage
    .map((t, i) => `--- Page ${pages[i].pageNumber} ---\n${(t || '').trim()}`)
    .join('\n\n');

  return {
    text,
    pages: pages.length,
    chars: text.length,
    elapsed_ms: Date.now() - startedAt,
    engine: 'gemini-vision',
  };
}

module.exports = {
  ocrPdfViaGemini,
  isEnabled,
  pageLimit,
  concurrency,
  timeoutMs,
};
