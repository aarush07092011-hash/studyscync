// routes/friends.js - friendship management
//
// Endpoints (all require Authorization: Bearer <token>):
//   POST   /api/friends/add            { friend_email } -> { friendship }
//   GET    /api/friends/list           -> { friends: [...] } (accepted only)
//   PUT    /api/friends/:id/accept     -> { friendship }  (must be the addressee)
//   DELETE /api/friends/:id            -> { ok: true }    (either side can remove)
//
// Friendships are stored with user1_id < user2_id (canonical pair) plus a
// requester_id so we know who sent the request.

const express = require('express');
const { query } = require('../db');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

function canonicalPair(a, b) {
  return a < b ? [a, b] : [b, a];
}

// --- POST /api/friends/add -------------------------------------------------
// Send a friend request to another user by email.
// Idempotent: re-sending returns the existing row instead of erroring.
router.post('/add', async (req, res) => {
  const { friend_email } = req.body || {};
  if (!friend_email) {
    return res.status(400).json({ error: 'friend_email is required' });
  }
  const friendEmail = String(friend_email).toLowerCase().trim();

  try {
    const friendRes = await query(
      'SELECT id, email, username FROM users WHERE email = $1 LIMIT 1',
      [friendEmail]
    );
    if (friendRes.rows.length === 0) {
      return res.status(404).json({ error: 'No user with that email' });
    }
    const friend = friendRes.rows[0];

    if (friend.id === req.user.id) {
      return res.status(400).json({ error: "You can't friend yourself" });
    }

    const [u1, u2] = canonicalPair(req.user.id, friend.id);

    // Upsert: if a row already exists, return it as-is.
    const existing = await query(
      'SELECT id, user1_id, user2_id, status, requester_id FROM friendships WHERE user1_id = $1 AND user2_id = $2',
      [u1, u2]
    );

    if (existing.rows.length > 0) {
      const row = existing.rows[0];
      // If a friend "unfriended" and the other tries to re-add, that creates a new pending row.
      return res.json({ friendship: row, alreadyExists: true });
    }

    const inserted = await query(
      `INSERT INTO friendships (user1_id, user2_id, status, requester_id)
       VALUES ($1, $2, 'pending', $3)
       RETURNING id, user1_id, user2_id, status, requester_id, created_at`,
      [u1, u2, req.user.id]
    );
    return res.status(201).json({ friendship: inserted.rows[0] });
  } catch (err) {
    console.error('[friends/add]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// --- GET /api/friends/list -------------------------------------------------
// Returns accepted friends of the caller, joined with username/email.
// Also returns pending requests you've received (so the UI can show them).
router.get('/list', async (req, res) => {
  try {
    const me = req.user.id;
    // Accepted friends: row involves me AND status = accepted
    const friends = await query(
      `SELECT f.id, f.created_at,
              u.id AS user_id, u.username, u.email
         FROM friendships f
         JOIN users u
           ON u.id = CASE WHEN f.user1_id = $1 THEN f.user2_id ELSE f.user1_id END
        WHERE (f.user1_id = $1 OR f.user2_id = $1)
          AND f.status = 'accepted'
        ORDER BY u.username ASC`,
      [me]
    );

    // Pending requests sent TO me (I'm the addressee, not the requester)
    const incoming = await query(
      `SELECT f.id, f.created_at, f.requester_id,
              u.username AS requester_username, u.email AS requester_email
         FROM friendships f
         JOIN users u ON u.id = f.requester_id
        WHERE (f.user1_id = $1 OR f.user2_id = $1)
          AND f.status = 'pending'
          AND f.requester_id <> $1`,
      [me]
    );

    return res.json({ friends: friends.rows, pendingIncoming: incoming.rows });
  } catch (err) {
    console.error('[friends/list]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// --- PUT /api/friends/:id/accept -------------------------------------------
// Only the addressee (the non-requester) can accept.
router.put('/:id/accept', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid friendship id' });
  }

  try {
    const result = await query(
      `SELECT id, user1_id, user2_id, status, requester_id
         FROM friendships WHERE id = $1`,
      [id]
    );
    const row = result.rows[0];
    if (!row) return res.status(404).json({ error: 'Friendship not found' });

    const isParticipant = (row.user1_id === req.user.id || row.user2_id === req.user.id);
    if (!isParticipant) return res.status(403).json({ error: 'Not your friendship' });
    if (row.requester_id === req.user.id) {
      return res.status(400).json({ error: 'You sent this request; you cannot accept it' });
    }
    if (row.status === 'accepted') {
      return res.json({ friendship: row, alreadyAccepted: true });
    }

    const updated = await query(
      `UPDATE friendships SET status = 'accepted' WHERE id = $1
       RETURNING id, user1_id, user2_id, status, requester_id, created_at`,
      [id]
    );
    return res.json({ friendship: updated.rows[0] });
  } catch (err) {
    console.error('[friends/accept]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// --- DELETE /api/friends/:id -----------------------------------------------
// Either party can remove the friendship. Hard delete (no soft-delete column).
router.delete('/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid friendship id' });
  }

  try {
    const result = await query(
      `DELETE FROM friendships
        WHERE id = $1 AND (user1_id = $2 OR user2_id = $2)
        RETURNING id`,
      [id, req.user.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Friendship not found or not yours' });
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error('[friends/delete]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;