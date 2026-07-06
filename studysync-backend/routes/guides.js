// routes/guides.js - study-guide CRUD + AI generation
//
// Endpoints (all require a valid JWT):
//   POST /api/guides/create-from-text  { title?, text } -> the new guide
//   GET  /api/guides                   -> list of the caller's guides (metadata only)
//   GET  /api/guides/:id               -> full guide including content JSON

const express = require('express');
const { query } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { generateStudyGuide } = require('../services/gemini');
const { chatAboutGuide } = require('../services/chat');
const { ocrPdfViaGemini } = require('../services/ocr-gemini');
const {
  upload,
  extractPdfText,
  verifyPdfSignature,
  truncateForAi,
} = require('../services/uploads');

const router = express.Router();

// Heuristic refusal detector. Even when we send plenty of text, Gemini
// occasionally decides to "play safe" and generate a polite refusal that
// looks like real content (e.g. "Unfortunately, the provided study
// material is incomplete..."). We reject those before persisting so the
// user gets a real error instead of a junk guide.
const REFUSAL_PATTERNS = [
  /unfortunately.*does not contain/i,
  /incomplete.*does not contain/i,
  /no actual content/i,
  /i cannot generate a study guide/i,
  /i'm unable to create a study guide/i,
  /i apologize.*but i cannot/i,
  /i don't have enough information/i,
  /the provided (study )?material is (too )?(short|empty|incomplete)/i,
];
function looksLikeRefusal(summary) {
  if (!summary || typeof summary !== 'string') return false;
  return REFUSAL_PATTERNS.some((re) => re.test(summary));
}

// Apply auth to every guides endpoint.
router.use(requireAuth);

// --- POST /api/guides/create-from-text -------------------------------------
// Accepts raw text, sends it to Claude, and persists the resulting guide.
// Body: { title?: string, text: string }
router.post('/create-from-text', async (req, res) => {
  const { title, text } = req.body || {};

  if (!text || typeof text !== 'string' || text.trim().length < 100) {
    return res.status(400).json({
      error: 'Field "text" is required and must be at least 100 characters of real content',
    });
  }

  try {
    // Call Gemini -> { title, summary, detailed_summary, key_concepts, flashcards, practice_questions }
    const generated = await generateStudyGuide(text);

    if (looksLikeRefusal(generated.summary)) {
      console.warn('[guides/create-from-text] AI returned a refusal-like summary for', req.user.id);
      return res.status(422).json({
        error: 'The AI could not produce a guide from the provided text. ' +
               'Please supply more substantive material (at least a few sentences of actual content).',
      });
    }

    const finalTitle = (title && title.trim())
      ? title.trim().slice(0, 255)
      : (generated.title || 'Untitled Study Guide').slice(0, 255);

    const insert = await query(
      `INSERT INTO study_guides (user_id, title, content)
       VALUES ($1, $2, $3::jsonb)
       RETURNING id, user_id, title, content, created_at`,
      [req.user.id, finalTitle, JSON.stringify(generated)]
    );

    return res.status(201).json({ guide: insert.rows[0] });
  } catch (err) {
    console.error('[guides/create-from-text]', err);
    // Distinguish client-facing problems (bad input, missing API key) from server bugs.
    const msg = err.message || 'Failed to generate study guide';
    const isClientError =
      msg.includes('Input text') ||
      msg.includes('GEMINI_API_KEY') ||
      msg.includes('did not contain JSON') ||
      msg.includes('missing required field');
    return res.status(isClientError ? 400 : 500).json({ error: msg });
  }
});

// --- GET /api/guides -------------------------------------------------------
// Returns the caller's guides, newest first. Metadata only (no content body)
// so the list endpoint stays cheap even with many guides.
router.get('/', async (req, res) => {
  try {
    const result = await query(
      `SELECT id, user_id, title, created_at
       FROM study_guides
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 100`,
      [req.user.id]
    );
    return res.json({ guides: result.rows });
  } catch (err) {
    console.error('[guides/list]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// --- GET /api/guides/:id ---------------------------------------------------
// Returns a single guide owned by the caller. Returns 404 if it doesn't
// exist OR belongs to another user (intentionally ambiguous for privacy).
router.get('/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid guide id' });
  }

  try {
    const result = await query(
      `SELECT id, user_id, title, content, created_at
       FROM study_guides
       WHERE id = $1 AND user_id = $2
       LIMIT 1`,
      [id, req.user.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Guide not found' });
    }
    return res.json({ guide: result.rows[0] });
  } catch (err) {
    console.error('[guides/get]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// --- POST /api/guides/create-from-pdf --------------------------------------
// Accepts a multipart/form-data upload with:
//   - pdf: the PDF file (required, max 30 MB)
//   - title: optional guide title override
//
// Extracts text via pdf-parse, then funnels the extracted text through the
// same generateStudyGuide() pipeline as create-from-text. Stores the
// uploaded file on disk so we can re-run extraction later if needed.
router.post('/create-from-pdf', (req, res, next) => {
  // Multer is request-time middleware; wrap so we can handle its errors here.
  upload.single('pdf')(req, res, (err) => {
    if (err) {
      const msg = err.message || 'Upload failed';
      // multer sets err.code === 'LIMIT_FILE_SIZE' on size errors.
      const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      return res.status(status).json({ error: msg });
    }
    next();
  });
}, async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No PDF file uploaded (field name must be "pdf")' });
  }

  const filePath = req.file.path;
  const startedAt = Date.now();

  try {
    // Magic-byte sniff. Cheap insurance against renamed non-PDFs.
    const isPdf = await verifyPdfSignature(filePath);
    if (!isPdf) {
      return res.status(400).json({ error: 'File does not look like a PDF' });
    }

    const rawDirect = await extractPdfText(filePath);
    let raw = rawDirect;
    let source = 'direct';
    let ocrMs = 0;

    // If direct text extraction yields little/nothing, fall through to
    // Gemini Flash Lite vision (page-by-page OCR). Scanned textbooks and
    // image-only PDFs need OCR.
    if (!raw || raw.length < 100) {
      console.log('[guides/create-from-pdf] direct extraction got', raw?.length || 0, 'chars, falling back to Gemini OCR');
      const ocrResult = await ocrPdfViaGemini(filePath);
      raw = ocrResult.text || '';
      source = 'ocr';
      ocrMs = ocrResult.elapsed_ms || 0;
      if (!raw || raw.length < 100) {
        return res.status(400).json({
          error: `Could not extract usable text from this PDF. ` +
                 `Direct extraction got ${rawDirect?.length || 0} chars, OCR got ${raw?.length || 0} chars. ` +
                 `The document may be encrypted, blank, or contain only images of handwriting. ` +
                 `Try a different file or paste the content directly.`,
          direct_chars: rawDirect?.length || 0,
          ocr_chars: raw?.length || 0,
        });
      }
    }

    const extractedMs = Date.now() - startedAt;
    const { text: pdfText, truncated, originalLength } = truncateForAi(raw);

    // Reuse the text pipeline. We've already validated auth above.
    const generated = await generateStudyGuide(pdfText);

    if (looksLikeRefusal(generated.summary)) {
      console.warn('[guides/create-from-pdf] AI returned a refusal-like summary for', req.user.id, '- extracted', raw.length, 'chars');
      return res.status(422).json({
        error: 'The AI could not produce a guide from the extracted PDF text. ' +
               'The document may not contain enough readable content. ' +
               'Try a different PDF or paste the content directly.',
        extracted_chars: raw.length,
      });
    }

    const finalTitle = (req.body?.title && req.body.title.trim())
      ? req.body.title.trim().slice(0, 255)
      : (generated.title || 'Untitled Study Guide').slice(0, 255);

    const insert = await query(
      `INSERT INTO study_guides (user_id, title, content)
       VALUES ($1, $2, $3::jsonb)
       RETURNING id, user_id, title, content, created_at`,
      [req.user.id, finalTitle, JSON.stringify(generated)]
    );

    return res.status(201).json({
      guide: insert.rows[0],
      source: {
        kind: 'pdf',
        extraction: source,        // 'direct' or 'ocr'
        filename: req.file.originalname,
        bytes: req.file.size,
        extracted_chars: raw.length,
        extraction_ms: extractedMs,
        ocr_ms: ocrMs,
        truncated_for_ai: truncated,
        original_chars: originalLength,
      },
    });
  } catch (err) {
    console.error('[guides/create-from-pdf]', err);
    const msg = err.message || 'Failed to process PDF';
    const isClientError =
      msg.includes('Could not extract') ||
      msg.includes('does not look like a PDF') ||
      msg.includes('GEMINI_API_KEY') ||
      msg.includes('Gemini OCR failed') ||
      msg.includes('Input text') ||
      msg.includes('missing required field');
    return res.status(isClientError ? 400 : 500).json({ error: msg });
  }
  // Note: we deliberately leave the uploaded file on disk for now. A
  // future cleanup task can sweep uploads/ older than N days.
});

// --- POST /api/guides/:id/chat --------------------------------------------
// Chat with the AI about a single guide. Persists both the user's message
// and the assistant's reply to guide_chat_messages, then loads the prior
// transcript on the next call so the AI has context across turns.
//
// Owner-only: the caller must be the guide's owner (this is a personal
// study tool, not a shared feature in Phase 3).
router.post('/:id/chat', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid guide id' });
  }
  const { message } = req.body || {};
  if (!message || typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ error: 'message is required' });
  }
  if (message.length > 4_000) {
    return res.status(400).json({ error: 'message is too long (max 4,000 characters)' });
  }

  try {
    const guideRes = await query(
      'SELECT id, user_id, content FROM study_guides WHERE id = $1',
      [id]
    );
    if (guideRes.rows.length === 0) {
      return res.status(404).json({ error: 'Guide not found' });
    }
    if (guideRes.rows[0].user_id !== req.user.id) {
      return res.status(403).json({ error: 'You can only chat with your own guides' });
    }

    // Persist the user's message first so even a slow/failing AI call leaves
    // an audit trail.
    await query(
      `INSERT INTO guide_chat_messages (guide_id, user_id, role, content)
       VALUES ($1, $2, 'user', $3)`,
      [id, req.user.id, message.trim()]
    );

    // Load prior transcript (cap to last 30 turns to keep prompts manageable).
    const historyRes = await query(
      `SELECT role, content FROM (
         SELECT role, content, created_at FROM guide_chat_messages
         WHERE guide_id = $1 AND user_id = $2
         ORDER BY created_at DESC LIMIT 30
       ) sub ORDER BY created_at ASC`,
      [id, req.user.id]
    );
    const history = historyRes.rows.map((r) => ({ role: r.role, content: r.content }));

    // We already inserted the user's message, but the AI call also wants it
    // in the history; remove the duplicate trailing user turn that would
    // otherwise appear in the messages array.
    if (history.length && history[history.length - 1].content === message.trim()) {
      history.pop();
    }

    const reply = await chatAboutGuide(guideRes.rows[0].content, history, message);

    await query(
      `INSERT INTO guide_chat_messages (guide_id, user_id, role, content)
       VALUES ($1, $2, 'assistant', $3)`,
      [id, req.user.id, reply]
    );

    return res.json({ reply });
  } catch (err) {
    console.error('[guides/chat]', err);
    const msg = err.message || 'Failed to chat with the guide';
    const isClientError =
      msg.includes('message is required') ||
      msg.includes('too long') ||
      msg.includes('GEMINI_API_KEY');
    return res.status(isClientError ? 400 : 500).json({ error: msg });
  }
});

// --- GET /api/guides/:id/chat --------------------------------------------
// Returns the full transcript for a guide, oldest first.
router.get('/:id/chat', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid guide id' });
  }
  try {
    const guideRes = await query(
      'SELECT id, user_id FROM study_guides WHERE id = $1',
      [id]
    );
    if (guideRes.rows.length === 0) {
      return res.status(404).json({ error: 'Guide not found' });
    }
    if (guideRes.rows[0].user_id !== req.user.id) {
      return res.status(403).json({ error: 'You can only view your own chat history' });
    }

    const msgsRes = await query(
      `SELECT id, role, content, created_at FROM guide_chat_messages
       WHERE guide_id = $1 AND user_id = $2
       ORDER BY created_at ASC LIMIT 200`,
      [id, req.user.id]
    );
    return res.json({ messages: msgsRes.rows });
  } catch (err) {
    console.error('[guides/chat/get]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// --- DELETE /api/guides/:id/chat -----------------------------------------
// Wipe the conversation history for a guide.
router.delete('/:id/chat', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid guide id' });
  }
  try {
    const guideRes = await query(
      'SELECT user_id FROM study_guides WHERE id = $1',
      [id]
    );
    if (guideRes.rows.length === 0) {
      return res.status(404).json({ error: 'Guide not found' });
    }
    if (guideRes.rows[0].user_id !== req.user.id) {
      return res.status(403).json({ error: 'You can only clear your own chat history' });
    }
    await query(
      'DELETE FROM guide_chat_messages WHERE guide_id = $1 AND user_id = $2',
      [id, req.user.id]
    );
    return res.json({ ok: true });
  } catch (err) {
    console.error('[guides/chat/delete]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;