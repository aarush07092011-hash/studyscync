// services/scoring.js
//
// Pure scoring logic + Redis-backed score/streak updates.
//
// Scoring formula (specified in the Phase 2 brief):
//   Base Points          = 10
//   Time Bonus           = (time_remaining / total_time) * 5
//   Streak Multiplier    = 1 + (correct_streak * 0.1)
//   Total Score          = Base * StreakMultiplier + TimeBonus
//
// Streak semantics:
//   - "correct_streak" is the number of consecutive correct answers the user
//     has just achieved INCLUDING the current one. So:
//       first correct answer ever     -> streak = 1  -> multiplier = 1.1
//       second consecutive correct    -> streak = 2  -> multiplier = 1.2
//       answer after a wrong one      -> streak = 1  -> multiplier = 1.1
//   - A wrong answer does NOT subtract points, it just resets the streak
//     counter (so the next correct answer is worth the base 10 + small time bonus).

const { safe, KEYS } = require('../db/redis');

const BASE_POINTS = 10;
const MAX_TIME_BONUS = 5;
const STREAK_STEP = 0.1;

/**
 * Compute score components from raw inputs.
 * Exposed as a pure function so it's easy to unit-test.
 *
 * @param {object} args
 * @param {number} args.timeRemainingMs  ms left until session end
 * @param {number} args.totalDurationMs  session's full duration in ms
 * @param {number} args.correctStreak    consecutive correct answers INCLUDING this one
 * @returns {{ base: number, timeBonus: number, streakMultiplier: number, total: number }}
 */
function computeScore({ timeRemainingMs, totalDurationMs, correctStreak }) {
  const safeRemaining = Math.max(0, Math.min(timeRemainingMs, totalDurationMs));
  const timeBonus = (safeRemaining / totalDurationMs) * MAX_TIME_BONUS;
  const streakMultiplier = 1 + Math.max(0, correctStreak) * STREAK_STEP;
  const base = BASE_POINTS;
  const total = Math.round(base * streakMultiplier + timeBonus);
  return { base, timeBonus, streakMultiplier, total };
}

/**
 * Mark an answer as answered (so duplicates are rejected) and return whether
 * this is the first time we've seen it.
 */
async function recordAnswered(sessionId, userId, questionIndex) {
  const key = KEYS.sessionAnswered(sessionId);
  const tag = `${userId}:${questionIndex}`;
  const added = await safe((c) => c.sAdd(key, tag));
  // sAdd returns the number of newly-added members. With Redis down it returns null.
  if (added === null) return true;  // fail-open: assume first answer so user isn't blocked
  return added > 0;
}

/**
 * Increment a user's correct-answer streak. Returns the new value.
 * If the answer was wrong, the streak is reset to 0.
 */
async function bumpStreak(sessionId, userId, correct) {
  const key = KEYS.sessionStreaks(sessionId);
  if (!correct) {
    await safe((c) => c.hSet(key, userId.toString(), 0));
    return 0;
  }
  // HINCRBY is atomic, which matters under concurrent submissions.
  const newVal = await safe((c) => c.hIncrBy(key, userId.toString(), 1));
  return newVal ?? 1;
}

/**
 * Increment a user's cumulative correct-answer count.
 * Only called when the answer is correct (caller-side gate). Wrong answers
 * do NOT decrement -- the count is a lifetime tally for the session.
 *
 * Returns the new value, or null if Redis is unavailable. Returning null
 * (rather than throwing) lets the caller continue; endSession() will fall
 * back to 0 for this user if Redis stays down.
 */
async function incrementCorrectCount(sessionId, userId) {
  const key = KEYS.sessionCorrectCounts(sessionId);
  return await safe((c) => c.hIncrBy(key, userId.toString(), 1));
}

/**
 * Read all per-user correct counts for a session as { userId -> count }.
 * Returns an empty object if Redis is down.
 */
async function getSessionCorrectCounts(sessionId) {
  const key = KEYS.sessionCorrectCounts(sessionId);
  const raw = await safe((c) => c.hGetAll(key));
  if (!raw) return {};
  const out = {};
  for (const [userId, count] of Object.entries(raw)) {
    out[parseInt(userId, 10)] = parseInt(count, 10);
  }
  return out;
}

/**
 * Add points to a user's session score in Redis.
 */
async function addToSessionScore(sessionId, userId, points) {
  const key = KEYS.sessionScores(sessionId);
  await safe((c) => c.hIncrBy(key, userId.toString(), points));
}

async function getSessionScore(sessionId, userId) {
  const key = KEYS.sessionScores(sessionId);
  const v = await safe((c) => c.hGet(key, userId.toString()));
  return v ? parseInt(v, 10) : 0;
}

/**
 * Read all scores for a session and return them as a leaderboard array,
 * sorted descending by score. Each entry has
 *   { userId, score, rank, correct_answers?, total_questions? }
 *
 * If a session question count is supplied (or can be inferred), we also fetch
 * the per-user cumulative correct-answer counts from Redis and include both
 * `correct_answers` and `total_questions` so the UI can render "7 / 10".
 *
 * Accepts an optional second argument to avoid an extra DB roundtrip when the
 * caller already has the total in hand.
 */
async function getSessionLeaderboard(sessionId, totalQuestions = null) {
  const scoreKey = KEYS.sessionScores(sessionId);
  const raw = await safe((c) => c.hGetAll(scoreKey));
  if (!raw) return [];

  const entries = Object.entries(raw).map(([userId, score]) => ({
    userId: parseInt(userId, 10),
    score: parseInt(score, 10),
  }));
  entries.sort((a, b) => b.score - a.score);
  entries.forEach((e, i) => { e.rank = i + 1; });

  // Enrich with correct-answer counts if we can. Both Redis calls are best-
  // effort via safe(); if Redis is down we just skip the enrichment rather
  // than drop the leaderboard.
  const correctCounts = await getSessionCorrectCounts(sessionId);
  if (Object.keys(correctCounts).length > 0 || totalQuestions !== null) {
    for (const e of entries) {
      e.correct_answers = correctCounts[e.userId] ?? 0;
      if (totalQuestions !== null) e.total_questions = totalQuestions;
    }
  }

  return entries;
}

/**
 * Push a user's score into the global weekly and all-time sorted sets.
 * Called when a session ends. Caller is responsible for flushing to SQL.
 */
async function recordLeaderboardPoints(userId, points) {
  const weekly = KEYS.leaderboardWeekly();
  const allTime = KEYS.leaderboardAllTime();
  await safe(async (c) => {
    // Weekly: add points and refresh the 7-day expiry window.
    await c.zIncrBy(weekly, points, userId.toString());
    await c.expire(weekly, 7 * 24 * 60 * 60);
    // All-time: never expires.
    await c.zIncrBy(allTime, points, userId.toString());
  });
}

async function getGlobalLeaderboard(scope = 'alltime', limit = 50) {
  const key = scope === 'weekly' ? KEYS.leaderboardWeekly() : KEYS.leaderboardAllTime();
  const raw = await safe((c) => c.zRangeWithScores(key, 0, limit - 1, { REV: true }));
  if (!raw) return [];
  return raw.map((entry, idx) => ({
    userId: parseInt(entry.value, 10),
    score: entry.score,
    rank: idx + 1,
  }));
}

module.exports = {
  BASE_POINTS,
  MAX_TIME_BONUS,
  STREAK_STEP,
  computeScore,
  recordAnswered,
  bumpStreak,
  incrementCorrectCount,
  getSessionCorrectCounts,
  addToSessionScore,
  getSessionScore,
  getSessionLeaderboard,
  recordLeaderboardPoints,
  getGlobalLeaderboard,
};