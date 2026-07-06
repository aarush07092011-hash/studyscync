// routes/auth.js - signup & login
//
// Endpoints:
//   POST /api/auth/signup  { email, password, username } -> { token, user }
//   POST /api/auth/login   { email, password }           -> { token, user }

const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { query } = require('../db');

const router = express.Router();

// --- helpers ---------------------------------------------------------------

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validateSignup({ email, password, username }) {
  if (!email || !EMAIL_RE.test(email)) return 'Valid email is required';
  if (!password || password.length < 8) return 'Password must be at least 8 characters';
  if (!username || username.length < 2 || username.length > 50) {
    return 'Username must be 2-50 characters';
  }
  return null;
}

function signToken(user) {
  return jwt.sign(
    { id: user.id, email: user.email, username: user.username },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
  );
}

// --- POST /api/auth/signup -------------------------------------------------
// Creates a new user. Password is bcrypt-hashed before storage.
// Returns a JWT so the client can immediately start authenticated requests.
router.post('/signup', async (req, res) => {
  const { email, password, username } = req.body || {};

  const validationError = validateSignup({ email, password, username });
  if (validationError) {
    return res.status(400).json({ error: validationError });
  }

  try {
    // Check uniqueness up-front for cleaner error messages.
    const existing = await query(
      'SELECT id FROM users WHERE email = $1 OR username = $2 LIMIT 1',
      [email.toLowerCase(), username]
    );
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'Email or username already in use' });
    }

    const password_hash = await bcrypt.hash(password, 10);

    const insert = await query(
      `INSERT INTO users (email, password_hash, username)
       VALUES ($1, $2, $3)
       RETURNING id, email, username, created_at`,
      [email.toLowerCase(), password_hash, username]
    );
    const user = insert.rows[0];

    const token = signToken(user);
    return res.status(201).json({ token, user });
  } catch (err) {
    console.error('[auth/signup]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// --- POST /api/auth/login --------------------------------------------------
// Verifies email + password and returns a JWT.
router.post('/login', async (req, res) => {
  const { email, password } = req.body || {};

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  try {
    const result = await query(
      'SELECT id, email, username, password_hash, created_at FROM users WHERE email = $1 LIMIT 1',
      [email.toLowerCase()]
    );
    const user = result.rows[0];
    if (!user) {
      // Generic message — don't leak which field was wrong.
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const token = signToken(user);
    // Don't leak the password_hash to the client.
    delete user.password_hash;
    return res.json({ token, user });
  } catch (err) {
    console.error('[auth/login]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;