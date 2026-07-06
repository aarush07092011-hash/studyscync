// socket.js - Socket.io setup
//
// Connection lifecycle:
//   1. Client opens socket with handshake.auth = { token: <JWT> }
//      (or Authorization: Bearer <token> header -- both supported).
//   2. We verify the JWT, attach socket.user = { id, email, username }.
//   3. Client emits 'join_session' { session_id } -> server adds them to
//      the room "session:<id>" and broadcasts presence.
//
// Events emitted by the server (brief-mandated):
//   - session_started      { session_id, started_at, duration_minutes }
//   - answer_submitted     { session_id, user_id, question_id, correct, awarded, totalScore }
//   - leaderboard_updated  { session_id, leaderboard: [{ userId, score, rank }, ...] }
//   - session_ended        { session_id, final_leaderboard }
//
// Plus a few useful additions (kept narrow so we don't drift from the spec):
//   - user_joined          { session_id, user_id, username }
//   - session_created      (sent to creator when POST /sessions/create succeeds)
//
// Auth failures close the socket with a code 4001 (custom, NOT 4xxx which
// Socket.io reserves for client errors). This lets the client distinguish
// "kick me, my token is bad" from "you wrote invalid JSON".

const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const { query } = require('./db');
const { safe, KEYS } = require('./db/redis');
const scoring = require('./services/scoring');

function buildIo(httpServer) {
  // Prefer the unified ALLOWED_ORIGINS; fall back to SOCKET_IO_ORIGINS so
  // existing envs keep working.
  const allowedOrigins = (process.env.ALLOWED_ORIGINS || process.env.SOCKET_IO_ORIGINS || '*')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const io = new Server(httpServer, {
    cors: {
      origin: allowedOrigins.includes('*') ? '*' : allowedOrigins,
      credentials: true,
    },
    // Be lenient about transport: many corporate / school networks block
    // raw WebSockets and force a fallback to long-polling. Both should
    // authenticate the same way at the handshake.
    transports: ['websocket', 'polling'],
    // Helpful for logs: send the JWT in auth.token so client code can be obvious.
  });

  // --- handshake auth ------------------------------------------------------
  io.use((socket, next) => {
    const token =
      socket.handshake.auth?.token ||
      (socket.handshake.headers.authorization || '').replace(/^Bearer\s+/i, '');

    if (!token) {
      return next(new Error('Missing token'));
    }
    try {
      const payload = jwt.verify(token, process.env.JWT_SECRET);
      socket.user = { id: payload.id, email: payload.email, username: payload.username };
      next();
    } catch (err) {
      return next(new Error(err.name === 'TokenExpiredError' ? 'Token expired' : 'Invalid token'));
    }
  });

  // --- connection ----------------------------------------------------------
  io.on('connection', (socket) => {
    const { id: userId, username } = socket.user;
    console.log(`[ws] connect uid=${userId} sid=${socket.id}`);

    // Every socket joins a personal room so we can target a user across devices.
    socket.join(`user:${userId}`);

    // emit:hello so the client can confirm auth worked
    socket.emit('hello', { user_id: userId, username });

    // --- client -> server events -------------------------------------------

    socket.on('join_session', async ({ session_id } = {}) => {
      if (!Number.isInteger(Number(session_id))) {
        return socket.emit('error_event', { message: 'session_id must be an integer' });
      }
      try {
        // Confirm the user is a participant (or the creator).
        const ok = await query(
          `SELECT 1 FROM session_participants
             WHERE session_id = $1 AND user_id = $2
             UNION
             SELECT 1 FROM competitive_sessions
             WHERE id = $1 AND creator_id = $2
             LIMIT 1`,
          [session_id, userId]
        );
        if (ok.rows.length === 0) {
          return socket.emit('error_event', { message: 'Not a participant in this session' });
        }
        socket.join(`session:${session_id}`);
        // Tell others in the room
        socket.to(`session:${session_id}`).emit('user_joined', {
          session_id,
          user_id: userId,
          username,
        });
        // And confirm to the joiner
        socket.emit('joined_session', { session_id });
      } catch (err) {
        console.error('[ws join_session]', err);
        socket.emit('error_event', { message: 'Failed to join session' });
      }
    });

    socket.on('leave_session', ({ session_id } = {}) => {
      if (!Number.isInteger(Number(session_id))) return;
      socket.leave(`session:${session_id}`);
      socket.to(`session:${session_id}`).emit('user_left', { session_id, user_id: userId });
    });

    // --- disconnect --------------------------------------------------------
    socket.on('disconnect', (reason) => {
      console.log(`[ws] disconnect uid=${userId} reason=${reason}`);
    });
  });

  return io;
}

/**
 * End a session: flip DB status, flush Redis scores into SQL, push into
 * the global leaderboard sorted sets, broadcast session_ended.
 *
 * Called from server.js via a setTimeout scheduled at session-start time.
 */
async function endSession(io, sessionId) {
  try {
    const sessionRes = await query(
      `SELECT id, creator_id, duration_minutes, status FROM competitive_sessions WHERE id = $1`,
      [sessionId]
    );
    const session = sessionRes.rows[0];
    if (!session || session.status === 'completed') return;

    // 1. Flip DB status to completed.
    await query(
      `UPDATE competitive_sessions SET status = 'completed', end_time = NOW() WHERE id = $1`,
      [sessionId]
    );
    await safe((c) => c.hSet(KEYS.sessionMeta(sessionId), { status: 'completed' }));

    // 2. Snapshot live Redis scores into session_scores.
    // getSessionLeaderboard now returns enriched entries with correct_answers
    // + total_questions; we re-use that here for the session_ended broadcast.
    const totalQuestionsRes = await query(
      `SELECT jsonb_array_length(questions) AS n FROM competitive_sessions WHERE id = $1`,
      [sessionId]
    );
    const totalQuestions = totalQuestionsRes.rows[0]?.n ?? 0;
    const leaderboard = await scoring.getSessionLeaderboard(sessionId, totalQuestions);
    // Pull the per-user cumulative correct-answer counts so the final
    // leaderboard can show "X got N/M correct". Returns {} if Redis is down.
    const correctCounts = await scoring.getSessionCorrectCounts(sessionId);

    for (const entry of leaderboard) {
      // entry.correct_answers was populated by getSessionLeaderboard above.
      // correctCounts is also read directly here as a belt-and-braces fallback
      // in case Redis came back online between the leaderboard read and now.
      const correctAnswers = correctCounts[entry.userId] ?? entry.correct_answers ?? 0;
      await query(
        `INSERT INTO session_scores
           (session_id, user_id, score, correct_answers, total_questions, time_taken, rank)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (session_id, user_id)
         DO UPDATE SET score = EXCLUDED.score,
                       correct_answers = EXCLUDED.correct_answers,
                       total_questions = EXCLUDED.total_questions,
                       rank = EXCLUDED.rank`,
        [sessionId, entry.userId, entry.score, correctAnswers, totalQuestions, session.duration_minutes * 60, entry.rank]
      );
      // 3. Push into the global leaderboard.
      await scoring.recordLeaderboardPoints(entry.userId, entry.score);
    }

    // 4. Mirror into leaderboard table (UPSERT). A separate cron can decay weekly_score.
    for (const entry of leaderboard) {
      await query(
        `INSERT INTO leaderboard (user_id, weekly_score, all_time_score, last_updated)
         VALUES ($1, $2, $2, NOW())
         ON CONFLICT (user_id) DO UPDATE
           SET all_time_score = leaderboard.all_time_score + EXCLUDED.all_time_score,
               weekly_score  = leaderboard.weekly_score  + EXCLUDED.weekly_score,
               last_updated  = NOW()`,
        [entry.userId, entry.score]
      );
    }

    // 5. Broadcast.
    if (io) {
      io.to(`session:${sessionId}`).emit('session_ended', {
        session_id: sessionId,
        final_leaderboard: leaderboard,
      });
    }

    console.log(`[ws] session ${sessionId} ended. ${leaderboard.length} participants scored.`);
  } catch (err) {
    console.error('[ws endSession]', err);
  }
}

module.exports = { buildIo, endSession };