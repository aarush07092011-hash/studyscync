// server.js - StudySync backend entry point (Phase 3 - production-ready)
//
// Responsibilities:
//   - Load env vars
//   - Wire up Express + JSON middleware
//   - CORS + helmet + rate-limit (production-only)
//   - Mount auth, guides, friends, and sessions routers
//   - Build the Socket.io server and hand its `io` reference into the routers
//   - Schedule session-end timers
//   - Provide /health and centralised error handling
//   - Graceful shutdown for HTTP, Socket.io, Postgres pool, and Redis

require('dotenv').config();

const http = require('http');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');

const { pool } = require('./db');
const { client: redisClient, ensureConnected: ensureRedis } = require('./db/redis');
const { buildIo, endSession } = require('./socket');

const authRoutes = require('./routes/auth');
const guidesRoutes = require('./routes/guides');
const friendsRoutes = require('./routes/friends');
const sessionsRoutes = require('./routes/sessions');

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);
const IS_PROD = process.env.NODE_ENV === 'production';

// --- trust proxy ------------------------------------------------------------
// When we run behind Render / Netlify / any reverse proxy, the X-Forwarded-For
// header is set. trust proxy 'loopback' is the safe default for one upstream
// proxy (Render puts a single hop in front of us).
app.set('trust proxy', 1);

// --- HTTP server + Socket.io ------------------------------------------------

const httpServer = http.createServer(app);
const io = buildIo(httpServer);

// Inject io + the session-end hook into the sessions router.
sessionsRoutes.setIo(io);
sessionsRoutes.setSessionStartHook(({ io: ioRef, sessionId, durationMinutes }) => {
  const ms = durationMinutes * 60 * 1000;
  // setTimeout, NOT setInterval. We schedule a single end.
  const timer = setTimeout(() => endSession(ioRef, sessionId), ms);
  // Don't keep the event loop alive just for this timer.
  if (typeof timer.unref === 'function') timer.unref();
  console.log(`[server] scheduled end of session ${sessionId} in ${durationMinutes}m`);
});

// --- CORS -------------------------------------------------------------------
// ALLOWED_ORIGINS is a comma-separated list of origins that may call our API
// and open a WebSocket. In production this should be the Netlify (or custom)
// domain of the frontend. In dev we default to localhost.
const allowedOrigins = (process.env.ALLOWED_ORIGINS ||
  process.env.SOCKET_IO_ORIGINS ||
  'http://localhost:5173,http://localhost:3000,http://localhost:3001'
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const corsOptions = {
  origin: (origin, cb) => {
    // Allow same-origin / curl (no Origin header) and any whitelisted origin.
    if (!origin) return cb(null, true);
    if (allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
      return cb(null, true);
    }
    return cb(new Error(`CORS: origin ${origin} not allowed`));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
};
app.use(cors(corsOptions));

// --- security middleware ----------------------------------------------------
app.use(helmet({
  // CORS is handled above; helmet's defaults are fine for an API.
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}));

// Global rate limit: 300 requests / 15 min / IP. Generous enough that the
// live-quiz polling won't trip it, but stops a single client from hammering us.
app.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please slow down.' },
}));

// Tighter limit on auth: 20 attempts / 15 min / IP. Stops credential-stuffing.
app.use('/api/auth', rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many auth attempts, try again later.' },
}));

// --- body parsing -----------------------------------------------------------

app.use(express.json({ limit: '2mb' }));

// Generous timeout for multipart PDF uploads + AI generation. Express/Node
// default to 0 (no timeout) which is fine, but we surface it explicitly so
// future readers know it's intentional.
app.use((req, _res, next) => {
  if (req.url.startsWith('/api/guides/create-from-pdf')) {
    req.setTimeout(180_000); // 3 minutes for big PDFs + AI summarization
  }
  next();
});

app.use((req, _res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  next();
});

// --- routes ----------------------------------------------------------------

app.get('/health', async (_req, res) => {
  const dbOk = await (async () => {
    try { await pool.query('SELECT 1'); return true; } catch { return false; }
  })();
  const redisOk = await (async () => {
    try {
      await ensureRedis();
      return (await redisClient.ping()) === 'PONG';
    } catch { return false; }
  })();
  const status = dbOk ? 'ok' : 'degraded';
  res.status(dbOk ? 200 : 503).json({ status, db: dbOk ? 'ok' : 'down', redis: redisOk ? 'ok' : 'down' });
});

app.use('/api/auth', authRoutes);
app.use('/api/guides', guidesRoutes);
app.use('/api/friends', friendsRoutes);
app.use('/api/sessions', sessionsRoutes);

// 404
app.use((req, res) => {
  res.status(404).json({ error: `Not found: ${req.method} ${req.url}` });
});

// Centralised error handler.
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  // CORS rejections land here. Surface them as 403s with a clear message.
  if (/CORS: origin/.test(err.message || '')) {
    return res.status(403).json({ error: err.message });
  }
  console.error('[unhandled]', err);
  res.status(500).json({ error: 'Internal server error' });
});

// --- startup ---------------------------------------------------------------

const server = httpServer.listen(PORT, () => {
  console.log(`StudySync API listening on http://localhost:${PORT}`);
  console.log(`Socket.io listening on ws://localhost:${PORT}`);
  console.log(`Health check: http://localhost:${PORT}/health`);
  console.log(`Mode: ${IS_PROD ? 'PRODUCTION' : 'development'}`);
  console.log(`Allowed origins: ${allowedOrigins.join(', ')}`);
  // Eagerly connect Redis so we surface connection issues at startup.
  ensureRedis().catch((err) => console.error('[redis] initial connect failed', err.message));
});

// --- graceful shutdown -----------------------------------------------------

function shutdown(signal) {
  console.log(`\n${signal} received, shutting down...`);
  server.close(async () => {
    try {
      await pool.end();
      console.log('DB pool closed.');
    } catch (err) {
      console.error('Error closing DB pool', err);
    }
    try {
      await redisClient.quit();
      console.log('Redis client closed.');
    } catch (err) {
      console.error('Error closing Redis client', err);
    }
    io.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

module.exports = app;
