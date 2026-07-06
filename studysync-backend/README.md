# StudySync Backend (Phase 2)

Node.js + Express + PostgreSQL + Google Gemini API + Redis + Socket.io. JWT auth, AI study-guide generation, **competitive multi-player study sessions with real-time scoring and leaderboards**.

## Stack

| Concern | Tech |
|---|---|
| Runtime | Node.js ≥ 18 |
| HTTP | Express |
| DB | PostgreSQL via `pg` (connection pool) |
| AI | Google Gemini 2.5 Flash Lite (free tier) via OpenAI-compatible endpoint |
| OCR | Google Gemini 2.5 Flash Lite vision (page-by-page for scanned PDFs) |
| Auth | JWT (jsonwebtoken) + bcryptjs |
| Real-time | Socket.io 4 (WebSocket transport with HTTP fallback) |
| Cache / leaderboards | Redis 4 (`redis` client) |

Dependencies are exactly: `express`, `pg`, `dotenv`, `bcryptjs`, `jsonwebtoken`, `axios`, `socket.io`, `redis`.

## Setup

```bash
# 1. Install
npm install

# 2. Configure env
cp .env.example .env
# Fill in DATABASE_URL, JWT_SECRET, GEMINI_API_KEY, REDIS_URL

# 3. Create DB + apply schemas
createdb studysync
psql -U postgres -d studysync -f db/schema.sql
psql -U postgres -d studysync -f db/schema_phase2.sql

# 4. Start a Redis instance (any of these works)
# - Local:  docker run -p 6379:6379 redis:7-alpine
# - macOS:  brew services start redis
# - Hosted: rediss://... (Upstash, Redis Cloud)

# 5. Run
npm start
```

Server: `http://localhost:3000` — `GET /health` reports Postgres + Redis status.

## Endpoints

### Auth (public) — Phase 1

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/api/auth/signup` | `{ email, password, username }` | `{ token, user }` |
| POST | `/api/auth/login` | `{ email, password }` | `{ token, user }` |

### Guides (auth) — Phase 1

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/api/guides/create-from-text` | `{ title?, text }` | `{ guide }` |
| GET  | `/api/guides` | — | `{ guides }` (metadata) |
| GET  | `/api/guides/:id` | — | `{ guide }` |

### Friends (auth) — Phase 2

| Method | Path | Body | Notes |
|---|---|---|---|
| POST   | `/api/friends/add` | `{ friend_email }` | Idempotent; returns existing row if duplicate |
| GET    | `/api/friends/list` | — | Returns `{ friends: [...], pendingIncoming: [...] }` |
| PUT    | `/api/friends/:id/accept` | — | Only the addressee (non-requester) can accept |
| DELETE | `/api/friends/:id` | — | Either party can remove |

### Sessions (auth) — Phase 2

| Method | Path | Body | Notes |
|---|---|---|---|
| POST | `/api/sessions/create` | `{ guide_id, session_name, duration_minutes, invited_user_ids? }` | Calls Claude to generate 5–10 MCQs from your guide |
| GET  | `/api/sessions/:id` | — | Hides `correct_index` from non-creators while session is active |
| POST | `/api/sessions/:id/join` | — | Idempotent; returns session + questions (no answers) |
| POST | `/api/sessions/:id/start` | — | Creator-only; sets `start_time`, broadcasts `session_started`, schedules end timer |
| POST | `/api/sessions/:id/submit-answer` | `{ question_id, answer }` | `answer` may be an index or a string; broadcasts `answer_submitted` + `leaderboard_updated` |
| GET  | `/api/sessions/:id/leaderboard` | — | Live scores from Redis (falls back to SQL) |
| GET  | `/api/sessions/leaderboard/global?scope=alltime\|weekly&limit=50` | — | Global leaderboard |

### Question format (in session payload)

```jsonc
{
  "id": 0,
  "prompt": "Which organelle is the site of photosynthesis?",
  "choices": ["Mitochondrion", "Chloroplast", "Ribosome", "Nucleus"],
  "correct_index": 1   // hidden from non-creators until session ends
}
```

## Real-time events (Socket.io)

### Connecting

```js
const socket = io('http://localhost:3000', {
  auth: { token: '<JWT from /api/auth/login>' }
});

socket.on('connect_error', (err) => console.error('WS auth failed:', err.message));
socket.on('hello', (data) => console.log('connected as', data.username));
```

### Client → server events

| Event | Payload | Effect |
|---|---|---|
| `join_session` | `{ session_id }` | Joins room `session:<id>`; emits `user_joined` to others |
| `leave_session` | `{ session_id }` | Leaves the room |

### Server → client events

| Event | Payload | When |
|---|---|---|
| `hello` | `{ user_id, username }` | Right after successful auth |
| `joined_session` | `{ session_id }` | After `join_session` succeeds |
| `user_joined` | `{ session_id, user_id, username }` | Someone else joins your room |
| `user_left` | `{ session_id, user_id }` | Someone else leaves |
| `session_started` | `{ session_id, started_at, duration_minutes }` | Emitted to `session:<id>` room when creator calls `/start` |
| `answer_submitted` | `{ session_id, user_id, question_id, correct, awarded, totalScore }` | Anyone submits an answer |
| `leaderboard_updated` | `{ session_id, leaderboard: [{ userId, score, rank, correct_answers, total_questions }], total_questions }` | After every answer — each row now carries the live "N / M correct" so the UI can render it in real time |
| `session_ended` | `{ session_id, final_leaderboard: [{ userId, score, rank, correct_answers, total_questions }] }` | Server-side timer fires or session completed |
| `error_event` | `{ message }` | Something went wrong |

## Scoring

Per the brief:

```
Base Points        = 10
Time Bonus         = (time_remaining / total_duration) * 5
Streak Multiplier  = 1 + (correct_streak * 0.1)
Total              = round(Base * StreakMultiplier + TimeBonus)
```

- `correct_streak` includes the just-answered question if correct.
- A wrong answer doesn't subtract points — it just resets the streak to 0.
- All time math uses the server's `start_time`, so client-clock tampering can't cheat.
- Server enforces one answer per `(session, user, question)` via a Redis set.

Example scores:
| Time left | Streak | Total |
|---|---|---|
| 100% | 1 | `round(10 * 1.1 + 5) = 16` |
| 50% | 1 | `round(10 * 1.1 + 2.5) = 14` (rounded) |
| 50% | 5 | `round(10 * 1.5 + 2.5) = 18` |
| 0% | 3 | `round(10 * 1.3 + 0) = 13` |

## Architecture notes

- **Redis is best-effort.** Every Redis call goes through `safe()` which logs and returns `null` on failure. Sessions still work — the `submit-answer` flow falls back to PostgreSQL `session_scores`, and the `/leaderboard` endpoint falls back to the same table.
- **Server-side timers.** When `/start` runs, `server.js` schedules a single `setTimeout(endSession, duration)`. If the process restarts mid-session, in-flight Redis state survives (Redis isn't local), but the timer is lost — you'd need a recovery sweep or `bullmq` for production-grade durability.
- **`correct_index` privacy.** Non-creators see questions without answers until the session completes. The `/api/sessions/:id` route strips `correct_index` from the payload unless `status='completed'` or `req.user.id === creator_id`.
- **Friendship canonicalisation.** Friendships are stored with `user1_id < user2_id` plus a `requester_id`, so the `(A,B)` vs `(B,A)` race is impossible at the DB level (the `CHECK` constraint enforces it; the unique index on `(user1_id, user2_id)` blocks dupes).
- **Socket auth.** JWT is verified once at the handshake; failures close the socket with the error message surfaced to `connect_error`. No re-auth on every event.

## Project layout (Phase 2)

```
studysync-backend/
├── server.js               # entry; wires Express + Socket.io + shutdown
├── socket.js               # Socket.io setup + endSession()
├── package.json
├── .env.example
├── db/
│   ├── index.js            # pg Pool
│   ├── redis.js            # Redis client + KEYS namespace + safe()
│   ├── schema.sql          # Phase 1
│   └── schema_phase2.sql   # Phase 2
├── middleware/
│   └── auth.js             # requireAuth (JWT bearer)
├── routes/
│   ├── auth.js             # Phase 1
│   ├── guides.js           # Phase 1
│   ├── friends.js          # Phase 2
│   └── sessions.js         # Phase 2
└── services/
    ├── gemini.js           # Phase 1 + Phase 2 (guide gen + session MCQ gen)
    ├── chat.js             # Phase 1 (chat-with-guide)
    ├── ocr-gemini.js       # Phase 3 (scanned PDF OCR via Gemini vision)
    ├── scoring.js          # Phase 2 (formula + Redis ops)
    └── uploads.js          # Phase 3 (multer + pdf-parse text extraction)
```

## Free-tier notes (Gemini)

- Model: `gemini-2.5-flash-lite` (configurable via `GEMINI_MODEL`).
- Free tier is generous for single-user dev, but every PDF page in a scanned
  document costs one Gemini call (concurrency defaults to 2 via
  `OCR_CONCURRENCY`). For a 20-page scanned PDF, plan on ~20 sequential
  requests.
- On HTTP 429 the OCR client waits the `Retry-After` window and retries
  once per page. Beyond that, the error is surfaced to the caller.

## Quick end-to-end smoke test

```bash
# 1. Sign up & grab a token
TOKEN=$(curl -s -X POST http://localhost:3000/api/auth/signup \
  -H "Content-Type: application/json" \
  -d '{"email":"a@b.com","password":"hunter2!!","username":"alpha"}' \
  | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).token")

# 2. Create a study guide (Phase 1)
GUIDE=$(curl -s -X POST http://localhost:3000/api/guides/create-from-text \
  -H "Content-Type: application/json" -H "Authorization: Bearer $TOKEN" \
  -d '{"text":"Photosynthesis is the process by which green plants use sunlight to synthesize foods from CO2 and water. The light reactions occur in the thylakoid membranes..."}' \
  | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).guide.id")

# 3. Create a competitive session (Phase 2)
SESSION=$(curl -s -X POST http://localhost:3000/api/sessions/create \
  -H "Content-Type: application/json" -H "Authorization: Bearer $TOKEN" \
  -d "{\"guide_id\":$GUIDE,\"session_name\":\"Friday Quiz\",\"duration_minutes\":10}" \
  | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).session.id")

# 4. Start it
curl -s -X POST http://localhost:3000/api/sessions/$SESSION/start \
  -H "Authorization: Bearer $TOKEN"

# 5. Submit an answer
curl -s -X POST http://localhost:3000/api/sessions/$SESSION/submit-answer \
  -H "Content-Type: application/json" -H "Authorization: Bearer $TOKEN" \
  -d '{"question_id":0,"answer":1}'

# 6. Check the live leaderboard
curl -s http://localhost:3000/api/sessions/$SESSION/leaderboard \
  -H "Authorization: Bearer $TOKEN"
```

For a full real-time demo, write a small Node client that connects via Socket.io and listens for `leaderboard_updated`.

## Known limitations / Phase 3 candidates

- **No realtime push-notifications for friend invites.** `invited_user_ids` is accepted but not yet used; would target `user:<id>` rooms.
- **No reconnect recovery.** A client that drops mid-session and rejoins still works (their score persists in Redis), but they miss any events fired while offline.
- **No anti-cheat for answer speed.** A user could script instant answers; rate-limit per user is a Phase 3 concern.
- **No weekly score decay.** `leaderboard.weekly_score` grows unbounded for now; needs a cron that resets it every 7 days.
- **Single-process.** Session-end timers live in `setTimeout` inside this Node process. Scale-out would require `bullmq` / Redis-backed delayed jobs.
## Deployment (production)

The backend is a long-lived Node process � it needs WebSocket support, persistent DB/Redis connections, and timers. **Don't put it on Netlify/Vercel serverless functions**; use Render, Railway, or Fly.

### Quick path: Render

1. Push this repo to GitHub.
2. Render ? "New +" ? "Blueprint" ? pick the repo. Render reads ../render.yaml and pre-fills everything.
3. In the dashboard Environment tab, fill in:
   - DATABASE_URL � your **Neon** (https://neon.tech) Postgres URL. Neon has a free tier that never expires.
   - REDIS_URL � your **Upstash** (https://upstash.com) Redis URL. Free tier: 10K commands/day.
   - GEMINI_API_KEY � from https://aistudio.google.com/apikey
   - ALLOWED_ORIGINS � your Netlify URL (e.g. https://studysync.netlify.app)
4. Apply schemas once Render is up:
   `ash
   psql "" -f db/schema.sql
   psql "" -f db/schema_phase2.sql
   `
5. Hit https://<your-render-url>/health � should return {"status":"ok","db":"ok","redis":"ok"}.

### Free tier caveats

- Render's free plan **spins down after 15 min of inactivity**; the first request after a quiet period takes ~30-50s. WebSocket connections keep it warm while a session is running.
- Render's free Postgres is a 90-day trial � use **Neon** for a permanent free tier.
- uploads/ is ephemeral on Render � uploaded PDFs are processed immediately and their text is persisted, so this only matters if you want to keep the original file. A future improvement: stream uploads straight to S3 / Cloudflare R2.
- For production traffic, upgrade the Render Web Service to the Starter plan (\/mo) to avoid the cold-start.

### Required environment variables

See .env.example. The backend will **crash at boot** if any are missing, except ALLOWED_ORIGINS which defaults to localhost. In production, set it to your frontend origin.
