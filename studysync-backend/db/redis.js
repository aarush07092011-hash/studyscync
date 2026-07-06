// db/redis.js - Redis client wrapper
//
// Used by Phase 2 for:
//   - Live per-session state (timer, participants, scores)
//   - Sorted-set leaderboards (ZADD / ZREVRANGE)
//   - Per-user correct-answer streak counters
//
// We expose a thin facade rather than the raw client so callers don't have
// to remember key naming conventions. Keys are namespaced under "ss:".

const { createClient } = require('redis');

const url = process.env.REDIS_URL || 'redis://localhost:6379';

// Singleton client (reused across the whole process).
const client = createClient({ url });

client.on('error', (err) => {
  // Log but don't crash: a Redis blip shouldn't take down the HTTP server.
  // Hot-path endpoints will fall back gracefully (see scoring.js).
  console.error('[redis] client error', err.message);
});

let connectPromise = null;
function ensureConnected() {
  if (!connectPromise) connectPromise = client.connect();
  return connectPromise;
}

// Helper: run a command only if connected. If Redis is down, returns null
// so the caller can fall back to Postgres without throwing to the user.
async function safe(op) {
  try {
    await ensureConnected();
    return await op(client);
  } catch (err) {
    console.error('[redis] op failed, falling back:', err.message);
    return null;
  }
}

// --- Key naming conventions ---
const KEYS = {
  // session:{id}:meta            -> hash with { status, startedAt, durationMs, totalQuestions }
  sessionMeta: (id) => `ss:session:${id}:meta`,
  // session:{id}:participants    -> set of userIds
  sessionParticipants: (id) => `ss:session:${id}:participants`,
  // session:{id}:scores          -> hash { userId -> score }
  sessionScores: (id) => `ss:session:${id}:scores`,
  // session:{id}:correctStreaks  -> hash { userId -> currentCorrectStreak }
  sessionStreaks: (id) => `ss:session:${id}:streaks`,
  // session:{id}:correctCounts   -> hash { userId -> cumulative correct answers }
  // CUMULATIVE: never decremented on a wrong answer. Lets the final leaderboard
  // display "X got 7/10 correct" without needing per-question history.
  sessionCorrectCounts: (id) => `ss:session:${id}:correctCounts`,
  // session:{id}:answered        -> set of "{userId}:{questionIndex}" so we can detect double-submits
  sessionAnswered: (id) => `ss:session:${id}:answered`,
  // leaderboard:weekly           -> sorted set (score, userId), TTL = 7 days
  leaderboardWeekly: () => `ss:lb:weekly`,
  // leaderboard:alltime          -> sorted set (score, userId)
  leaderboardAllTime: () => `ss:lb:alltime`,
  // streak:{userId}              -> integer, consecutive days active
  userStreak: (userId) => `ss:streak:${userId}`,
  // lastSessionDay:{userId}      -> "YYYY-MM-DD" string, for streak math
  lastSessionDay: (userId) => `ss:lastday:${userId}`,
};

module.exports = { client, ensureConnected, safe, KEYS };