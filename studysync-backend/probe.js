// Session e2e probe: signup -> create guide -> create session -> start -> submit-answer
// Uses raw socket.io-client + axios, simulating two browser users side-by-side.

const axios = require('axios');
const { io } = require('socket.io-client');

(async () => {
  try {
    // --- User A (creator) ---
    const a = await axios.post('http://localhost:3001/api/auth/signup', {
      email: 'aa' + Date.now() + '@s.test', password: 'TestPass123', username: 'aa' + Date.now(),
    });
    const aTok = a.data.token;
    console.log('[A] signup OK');

    // Create a guide
    const g = await axios.post('http://localhost:3001/api/guides/create-from-text',
      { text: 'The French Revolution was a period of radical political and societal change in France from 1789 to 1799. It began with the Estates-General in May 1789 and ended with the rise of Napoleon Bonaparte. Key events include the storming of the Bastille on July 14, 1789, and the Reign of Terror from 1793 to 1794.' },
      { headers: { Authorization: 'Bearer ' + aTok }, timeout: 90000 });
    const gid = g.data.guide.id;
    console.log('[A] guide id:', gid);

    // Create a session
    const ses = await axios.post('http://localhost:3001/api/sessions/create',
      { guide_id: gid, session_name: 'probe', duration_minutes: 2 },
      { headers: { Authorization: 'Bearer ' + aTok }, timeout: 60000 });
    const sid = ses.data.session.id;
    console.log('[A] session id:', sid, 'status:', ses.data.session.status, 'Q count:', ses.data.session.questions?.length);
    if (!ses.data.session.questions?.length) { console.log('NO QUESTIONS'); return; }
    console.log('[A] Q1 prompt:', ses.data.session.questions[0].prompt?.slice(0, 80));
    console.log('[A] Q1 correct_index:', ses.data.session.questions[0].correct_index);

    // Connect socket as A
    const sockA = io('http://localhost:3001', { auth: { token: aTok }, transports: ['websocket'] });
    await new Promise((r) => sockA.on('connect', r));
    console.log('[A] socket connected');

    // Listen for answer_submitted + leaderboard_updated + session_started
    sockA.on('session_started', (d) => console.log('[A] EVENT session_started:', d));
    sockA.on('answer_submitted', (d) => console.log('[A] EVENT answer_submitted:', d));
    sockA.on('leaderboard_updated', (d) => console.log('[A] EVENT leaderboard_updated:', JSON.stringify(d.leaderboard)));
    sockA.on('session_ended', (d) => console.log('[A] EVENT session_ended:', JSON.stringify(d.final_leaderboard)));
    sockA.on('error_event', (d) => console.log('[A] EVENT error:', d));
    sockA.on('user_joined', (d) => console.log('[A] EVENT user_joined:', d));

    // Join session room
    sockA.emit('join_session', { session_id: sid });
    await new Promise((r) => setTimeout(r, 300));

    // Start the session
    const started = await axios.post(`http://localhost:3001/api/sessions/${sid}/start`,
      {}, { headers: { Authorization: 'Bearer ' + aTok } });
    console.log('[A] start response:', JSON.stringify(started.data));
    await new Promise((r) => setTimeout(r, 500));

    // Submit a wrong answer on Q1 then a right answer on Q2
    await axios.post(`http://localhost:3001/api/sessions/${sid}/submit-answer`,
      { question_id: 0, answer: 0 }, // assuming correct is not 0
      { headers: { Authorization: 'Bearer ' + aTok } });
    await new Promise((r) => setTimeout(r, 500));

    const correctIdx = ses.data.session.questions[1].correct_index;
    const rightAns = await axios.post(`http://localhost:3001/api/sessions/${sid}/submit-answer`,
      { question_id: 1, answer: correctIdx },
      { headers: { Authorization: 'Bearer ' + aTok } });
    console.log('[A] Q2 submit response:', JSON.stringify(rightAns.data));

    // Check leaderboard
    const lb = await axios.get(`http://localhost:3001/api/sessions/${sid}/leaderboard`,
      { headers: { Authorization: 'Bearer ' + aTok } });
    console.log('[A] leaderboard endpoint:', JSON.stringify(lb.data));

    await new Promise((r) => setTimeout(r, 1000));
    sockA.disconnect();
    console.log('DONE');
  } catch (e) {
    console.log('ERR', e.response?.status, JSON.stringify(e.response?.data, null, 2) || e.message);
  }
  process.exit(0);
})();
