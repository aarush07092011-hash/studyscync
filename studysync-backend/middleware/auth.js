// middleware/auth.js
// JWT bearer-token authentication middleware.
// Attach to any route that needs a logged-in user.

const jwt = require('jsonwebtoken');

/**
 * Express middleware that validates the Authorization header.
 * On success, attaches the decoded payload to req.user
 * (typically { id, email, username }).
 *
 * Responds with 401 if the token is missing, malformed, or expired.
 */
function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');

  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({ error: 'Missing or malformed Authorization header. Expected: Bearer <token>' });
  }

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    req.user = payload; // { id, email, username, iat, exp }
    next();
  } catch (err) {
    const message = err.name === 'TokenExpiredError' ? 'Token expired' : 'Invalid token';
    return res.status(401).json({ error: message });
  }
}

module.exports = { requireAuth };