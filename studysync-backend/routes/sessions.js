// routes/sessions.js - competitive sessions
//
// Endpoints (all require Authorization: Bearer <token>):
//   POST /api/sessions/create                  { guide_id, session_name, duration_minutes, invited_user_ids? }
//   GET  /api/sessions/:id                     -> session details (creator-only see correct_index unless active)
//   POST /api/sessions/:id/join                -> { session, questions } (no answers in payload)
//   POST /api/sessions/:id/start               -> creator starts the session (status -> active, sets start_time)
//   POST /api/sessions/:id/submit-answer       { question_id, answer }
//   GET  /api/sessions/:id/leaderboard         -> live scores from Redis
//   GET  /api/sessions/leaderboard/global      -> global leaderboard (?scope=weekly|alltime)
//
// The "io" Socket.io instance is injected via router.setIo() from server.js so
// HTTP endpoints can broadcast events after mutations.
// The "onSessionStart" callback is also injected from server.js — it schedules
// the end-of-session timer. Keeping the router free of direct socket imports
// avoids a circular dep (socket.js imports the router for nothing currently,
// but we don't want to tempt future readers).

const express = require('express');
const { query } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { generateSessionQuestions } = require('../services/gemini');
const scoring = require('../services/scoring');
const { safe, KEYS } = require('../db/redis');

const router = express.Router();
router.use(requireAuth);

let ioInstance = null;
let onSessionStart = null;
router.setIo = (io) => { ioInstance = io; };
router.setSessionStartHook = (fn) => { onSessionStart = fn; };

function roomName(sessionId) { return `session:${sessionId}`; }

// --- POST /api/sessions/create ---------------------------------------------
// Creator provides a guide_id. We call Gemini to generate 5-10 MCQs from it
// and persist the session in 'waiting' status. invited_user_ids is optional
// and currently informational (Phase 3 will turn into push notifications).
router.post('/create', async (req, res) => {
  const { guide_id, session_name, duration_minutes, invited_user_ids } = req.body || {};

  if (!guide_id || !Number.isInteger(Number(guide_id))) {
    return res.status(400).json({ error: 'guide_id is required' });
  }
  if (!session_name || !session_name.trim()) {
    return res.status(400).json({ error: 'session_name is required' });
  }
  if (!Number.isInteger(Number(duration_minutes)) || duration_minutes <= 0 || duration_minutes > 120) {
    return res.status(400).json({ error: 'duration_minutes must be an integer between 1 and 120' });
  }

  try {
    // Confirm the guide exists AND belongs to the caller.
    const guideRes = await query(
      'SELECT id, user_id, title, content FROM study_guides WHERE id = $1',
      [guide_id]
    );
    if (guideRes.rows.length === 0) {
      return res.status(404).json({ error: 'Guide not found' });
    }
    if (guideRes.rows[0].user_id !== req.user.id) {
      return res.status(403).json({ error: 'You can only build sessions from your own guides' });
    }

    // Generate MCQs from the guide's stored content.
    let questions;
    try {
      const generated = await generateSessionQuestions(guideRes.rows[0].content, 7);
      // Belt-and-suspenders: pg's JSONB binding breaks if Gemini returns the
      // questions as a stringified JSON instead of an array. Coerce here.
      if (typeof generated === 'string') {
        try {
          questions = JSON.parse(generated);
        } catch (_) {
          throw new Error('AI returned a non-JSON questions payload');
        }
      } else {
        questions = generated;
      }
      if (!Array.isArray(questions)) {
        throw new Error('AI did not return an array of questions');
      }
    } catch (err) {
      console.error('[sessions/create] Gemini failed', err);
      return res.status(502).json({ error: `Failed to generate questions: ${err.message}` });
    }

    const inserted = await query(
      `INSERT INTO competitive_sessions
        (creator_id, session_name, guide_id, duration_minutes, status, questions)
       VALUES ($1, $2, $3, $4, 'waiting', $5::jsonb)
       RETURNING id, creator_id, session_name, guide_id, duration_minutes,
                 status, start_time, end_time, questions, created_at`,
      [req.user.id, session_name.trim().slice(0, 255), guide_id, duration_minutes, JSON.stringify(questions)]
    );
    const session = inserted.rows[0];

    // Track creator as a participant immediately.
    await query(
      `INSERT INTO session_participants (session_id, user_id) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [session.id, req.user.id]
    );
    await safe((c) => c.sAdd(KEYS.sessionParticipants(session.id), req.user.id.toString()));

    // Optional: validate invited_user_ids exist (and are friends? skip for now).
    // We just no-op the array if it's malformed; this is Phase 2 nice-to-have.
    void invited_user_ids;

    // Notify the creator's socket room (if connected).
    if (ioInstance) {
      ioInstance.to(roomName(session.id)).emit('session_created', { session });
    }

    return res.status(201).json({ session });
  } catch (err) {
    console.error('[sessions/create]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// --- GET /api/sessions/leaderboard/global ----------------------------------
// IMPORTANT: registered BEFORE /:id routes so "leaderboard" isn't parsed as
// an integer id and 400'd. Express matches in declaration order.
router.get('/leaderboard/global', async (req, res) => {
  const scope = req.query.scope === 'weekly' ? 'weekly' : 'alltime';
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '50', 10)));
  try {
    const lb = await scoring.getGlobalLeaderboard(scope, limit);
    return res.json({ scope, leaderboard: lb });
  } catch (err) {
    console.error('[sessions/global-leaderboard]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// --- GET /api/sessions/:id -------------------------------------------------
// Returns session details. To avoid leaking answers, we strip correct_index
// from the questions array unless the caller is the creator OR the session
// is completed.
router.get('/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid session id' });
  }
  try {
    const result = await query(
      `SELECT id, creator_id, session_name, guide_id, duration_minutes,
              status, start_time, end_time, questions, created_at
         FROM competitive_sessions WHERE id = $1`,
      [id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Session not found' });
    const session = result.rows[0];

    const isCreator = session.creator_id === req.user.id;
    const isCompleted = session.status === 'completed';
    if (!isCreator && !isCompleted) {
      // Hide the correct answers from non-creator viewers while session is active.
      session.questions = session.questions.map((q) => {
        const { correct_index, ...rest } = q;
        return rest;
      });
    }

    return res.json({ session });
  } catch (err) {
    console.error('[sessions/get]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// --- POST /api/sessions/:id/join -------------------------------------------
// Adds the caller as a participant. Idempotent.
router.post('/:id/join', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid session id' });
  }
  try {
    const sessionRes = await query(
      `SELECT id, creator_id, status, start_time, end_time, duration_minutes, questions
         FROM competitive_sessions WHERE id = $1`,
      [id]
    );
    if (sessionRes.rows.length === 0) return res.status(404).json({ error: 'Session not found' });
    const session = sessionRes.rows[0];

    if (session.status === 'completed') {
      return res.status(400).json({ error: 'Session already ended' });
    }

    await query(
      `INSERT INTO session_participants (session_id, user_id) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [id, req.user.id]
    );
    await safe((c) => c.sAdd(KEYS.sessionParticipants(id), req.user.id.toString()));

    // Hide correct_index from joiners (they need the questions but not the answers).
    const questionsForClient = session.questions.map((q) => {
      const { correct_index, ...rest } = q;
      return rest;
    });

    if (ioInstance) {
      ioInstance.to(roomName(id)).emit('user_joined', {
        session_id: id,
        user_id: req.user.id,
        username: req.user.username,
      });
    }

    return res.json({
      session: {
        id: session.id,
        creator_id: session.creator_id,
        status: session.status,
        start_time: session.start_time,
        end_time: session.end_time,
        duration_minutes: session.duration_minutes,
      },
      questions: questionsForClient,
    });
  } catch (err) {
    console.error('[sessions/join]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// --- POST /api/sessions/:id/start ------------------------------------------
// Creator-only. Flips status -> 'active' and sets start_time.
// Also seeds the Redis meta hash and broadcasts session_started.
router.post('/:id/start', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid session id' });
  }
  try {
    const sessionRes = await query(
      `SELECT id, creator_id, status, duration_minutes
         FROM competitive_sessions WHERE id = $1`,
      [id]
    );
    if (sessionRes.rows.length === 0) return res.status(404).json({ error: 'Session not found' });
    const session = sessionRes.rows[0];
    if (session.creator_id !== req.user.id) {
      return res.status(403).json({ error: 'Only the creator can start the session' });
    }
    if (session.status !== 'waiting') {
      return res.status(400).json({ error: `Cannot start a session in status '${session.status}'` });
    }

    const startedAt = Date.now();
    const totalMs = session.duration_minutes * 60 * 1000;

    await query(
      `UPDATE competitive_sessions
          SET status = 'active', start_time = NOW(),
              end_time = NOW() + ($1 || ' minutes')::interval
        WHERE id = $2`,
      [String(session.duration_minutes), id]
    );

    await safe((c) => c.hSet(KEYS.sessionMeta(id), {
      status: 'active',
      startedAt: startedAt.toString(),
      totalDurationMs: totalMs.toString(),
      totalQuestions: '0', // updated after creation-time -- we'll fix below
    }));

    if (ioInstance) {
      ioInstance.to(roomName(id)).emit('session_started', {
        session_id: id,
        started_at: new Date(startedAt).toISOString(),
        duration_minutes: session.duration_minutes,
      });
    }

    // Schedule end-of-session work. Implemented in server.js so we don't
    // create a circular require (socket.js already requires db, which is fine,
    // but we'd rather keep this router self-contained).
    if (typeof onSessionStart === 'function') {
      onSessionStart({ io: ioInstance, sessionId: id, durationMinutes: session.duration_minutes });
    }

    return res.json({ ok: true, session_id: id, started_at: new Date(startedAt).toISOString() });
  } catch (err) {
    console.error('[sessions/start]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// --- POST /api/sessions/:id/submit-answer ----------------------------------
// Caller's identity is the JWT subject. Body: { question_id, answer }.
// answer may be either an integer (the index into the choices array) or a
// string (matched case-insensitively against the choice text).
router.post('/:id/submit-answer', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid session id' });
  }
  const { question_id, answer } = req.body || {};
  if (!Number.isInteger(Number(question_id))) {
    return res.status(400).json({ error: 'question_id must be an integer' });
  }
  if (answer === undefined || answer === null) {
    return res.status(400).json({ error: 'answer is required' });
  }

  try {
    const sessionRes = await query(
      `SELECT id, status, start_time, end_time, duration_minutes, questions
         FROM competitive_sessions WHERE id = $1`,
      [id]
    );
    if (sessionRes.rows.length === 0) return res.status(404).json({ error: 'Session not found' });
    const session = sessionRes.rows[0];

    if (session.status !== 'active') {
      return res.status(400).json({ error: `Session is not active (status: ${session.status})` });
    }
    if (!session.start_time) {
      return res.status(500).json({ error: 'Session has no start_time despite being active' });
    }

    const question = session.questions[Number(question_id)];
    if (!question) return res.status(400).json({ error: 'Unknown question_id' });

    // Reject double-submits via the answered-set.
    const firstTime = await scoring.recordAnswered(id, req.user.id, Number(question_id));
    if (!firstTime) {
      return res.status(409).json({ error: 'You already answered this question' });
    }

    // Score the answer.
    const correct = evaluateAnswer(question, answer);
    const newStreak = await scoring.bumpStreak(id, req.user.id, correct);

    // Time math: derive remaining time from authoritative server start_time.
    const totalDurationMs = session.duration_minutes * 60 * 1000;
    const elapsedMs = Date.now() - new Date(session.start_time).getTime();
    const timeRemainingMs = Math.max(0, totalDurationMs - elapsedMs);

    let awarded = { base: 0, timeBonus: 0, streakMultiplier: 0, total: 0 };
    if (correct) {
      // Per the brief, streak INCLUDES the current correct answer.
      awarded = scoring.computeScore({
        timeRemainingMs,
        totalDurationMs,
        correctStreak: newStreak,
      });
      await scoring.addToSessionScore(id, req.user.id, awarded.total);
      // Bump the cumulative correct-answer count for the final leaderboard.
      // Safe to ignore the return value; endSession() reads the hash itself.
      await scoring.incrementCorrectCount(id, req.user.id);
    }

    const totalScore = await scoring.getSessionScore(id, req.user.id);

    // Broadcast updated leaderboard to the room.
    // Pass totalQuestions so each entry can show "N / M correct" in the UI.
    const totalQuestions = session.questions.length;
    const leaderboard = await scoring.getSessionLeaderboard(id, totalQuestions);
    if (ioInstance) {
      ioInstance.to(roomName(id)).emit('answer_submitted', {
        session_id: id,
        user_id: req.user.id,
        question_id: Number(question_id),
        correct,
        awarded,
        totalScore,
      });
      ioInstance.to(roomName(id)).emit('leaderboard_updated', {
        session_id: id,
        leaderboard,
        total_questions: totalQuestions,
      });
    }

    return res.json({
      correct,
      awarded,
      totalScore,
      streak: newStreak,
    });
  } catch (err) {
    console.error('[sessions/submit-answer]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// --- GET /api/sessions/:id/leaderboard -------------------------------------
// Live scores from Redis. If Redis is down, falls back to session_scores.
router.get('/:id/leaderboard', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid session id' });
  }
  try {
    // Confirm session exists (and caller is a participant).
    const participant = await query(
      `SELECT 1 FROM session_participants WHERE session_id = $1 AND user_id = $2`,
      [id, req.user.id]
    );
    if (participant.rows.length === 0) {
      // Also allow the creator even if the join row is missing (e.g. they never called /join).
      const owner = await query(
        `SELECT 1 FROM competitive_sessions WHERE id = $1 AND creator_id = $2`,
        [id, req.user.id]
      );
      if (owner.rows.length === 0) {
        return res.status(403).json({ error: 'You are not in this session' });
      }
    }

    // Fetch the total question count so we can show "N / M correct" on each row.
    const totalRes = await query(
      `SELECT jsonb_array_length(questions) AS n FROM competitive_sessions WHERE id = $1`,
      [id]
    );
    const totalQuestions = totalRes.rows[0]?.n ?? null;

    let leaderboard = await scoring.getSessionLeaderboard(id, totalQuestions);
    if (!leaderboard || leaderboard.length === 0) {
      // Fall back to SQL (covers the Redis-down case after a session completed).
      // session_scores already has correct_answers persisted from endSession().
      const sqlRows = await query(
        `SELECT user_id, score, correct_answers
           FROM session_scores
          WHERE session_id = $1
          ORDER BY score DESC`,
        [id]
      );
      leaderboard = sqlRows.rows.map((r, i) => ({
        userId: r.user_id,
        score: r.score,
        correct_answers: r.correct_answers ?? 0,
        total_questions: totalQuestions,
        rank: i + 1,
      }));
    }

    return res.json({ session_id: id, total_questions: totalQuestions, leaderboard });
  } catch (err) {
    console.error('[sessions/leaderboard]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// --- helpers ---------------------------------------------------------------

function evaluateAnswer(question, submitted) {
  // Numeric answer: compare to correct_index.
  if (Number.isInteger(submitted)) {
    return submitted === question.correct_index;
  }
  // String answer: case-insensitive exact match against the correct choice.
  if (typeof submitted === 'string') {
    const correctText = question.choices[question.correct_index];
    return submitted.trim().toLowerCase() === String(correctText).trim().toLowerCase();
  }
  return false;
}

module.exports = router;