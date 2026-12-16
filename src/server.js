// Must be first: loads .env.<NODE_ENV> then .env before anything reads process.env
require('./config/loadEnv');

const express = require('express');
const http = require('http');
const cors = require('cors');

const app = express();
const { corsOrigin } = require('./config/cors');
const { initLiveClassRealtime } = require('./realtime/liveClassSocket');
const { startClassScheduler } = require('./utils/classScheduler');
const { startAssignmentScheduler } = require('./utils/assignmentScheduler');
const { startTelegramReminderScheduler } = require('./utils/telegramReminderScheduler');
const { startLiveClassSweeper } = require('./utils/liveClassSweeper');
const { startFollowUpMetricsJob } = require('./utils/followUpMetricsJob');
const { startMessageQueue } = require('./utils/followUpMessageService');
const { startDailyDigestScheduler } = require('./utils/dailyDigestScheduler');

// Production sits behind one reverse proxy (Caddy). Trusting that single hop
// makes req.ip the real client address (from X-Forwarded-For) — which the auth
// rate limiter keys on — without letting clients spoof it with extra entries.
// TRUST_PROXY overrides: a hop count ("1"), or an Express value like "loopback".
const trustProxy = process.env.TRUST_PROXY ?? (process.env.NODE_ENV === 'production' ? '1' : '');
if (trustProxy) app.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy);

// ============ Middleware ============
// Allowed origins come from CORS_ORIGIN — see src/config/cors.js.
app.use(cors({
  origin: corsOrigin,
  credentials: true,
  allowedHeaders: ['Content-Type', 'Authorization'],
  // PATCH is used by admin.routes.js and notifications.routes.js — without
  // it here, a browser's CORS preflight for those routes fails silently and
  // the request never goes out, surfacing to the client as a bare
  // "Network Error" with no indication it was a CORS problem.
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  // videoTools.routes.js's /compress reports before/after size in these —
  // without exposing them, the browser's fetch/XHR can't read them cross-origin
  // even though the response carries them.
  exposedHeaders: ['X-Original-Size', 'X-Compressed-Size']
}));

// No explicit limit here defaults to Express's 100kb — too small once a
// unit's content embeds a base64 diagram image (rendered TikZ figures from
// the LaTeX import can easily be several hundred KB), which was surfacing
// to the client as a bare "Network Error" instead of a clear 413.
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// ============ Routes ============
app.use('/api/auth', require('./routes/auth.routes'));
app.use('/api/courses', require('./routes/courses.routes'));
app.use('/api/lessons', require('./routes/lessons.routes'));
app.use('/api/units', require('./routes/units.routes'));
app.use('/api/books', require('./routes/books.routes'));
app.use('/api/textbooks', require('./routes/textbooks.routes'));
app.use('/api/past-papers', require('./routes/pastPapers.routes'));
app.use('/api/library', require('./routes/library.routes'));
app.use('/api/formulas', require('./routes/formulas.routes'));
app.use('/api/video-tools', require('./routes/videoTools.routes'));
app.use('/api/latex-tools', require('./routes/latexTools.routes'));
app.use('/api/quizzes', require('./routes/quizzes.routes'));
app.use('/api/assignments', require('./routes/assignments.routes'));
app.use('/api/live-classes', require('./routes/liveClass.routes'));
app.use('/api/class-schedules', require('./routes/classSchedule.routes'));
app.use('/api/events', require('./routes/events.routes'));
app.use('/api/permissions', require('./routes/permissions.routes'));
app.use('/api/dashboard', require('./routes/dashboard.routes'));
app.use('/api/leaderboard', require('./routes/leaderboard.routes'));
app.use('/api/profile', require('./routes/profile.routes'));
app.use('/api/devices', require('./routes/devices.routes'));
app.use('/api/admin/agora-accounts', require('./routes/agoraAccounts.routes'));
app.use('/api/admin/agora-usage', require('./routes/agoraUsage.routes'));
app.use('/api/admin', require('./routes/admin.routes'));
app.use('/api/insights', require('./routes/studentInsights.routes'));
app.use('/api/follow-up', require('./routes/followUp.routes'));
app.use('/api/follow-up-messages', require('./routes/followUpMessages.routes'));
app.use('/api/notifications', require('./routes/notifications.routes'));
app.use('/api/daily-challenge', require('./routes/dailyChallenge.routes'));
app.use('/api/blitz', require('./routes/blitz.routes'));
app.use('/api/app-version', require('./routes/appVersion.routes'));
app.use('/api/bacii', require('./routes/bacii.routes'));
app.use('/api/stories', require('./routes/stories.routes'));
app.use('/api/essays', require('./routes/essays.routes'));
app.use('/api/skip-tests', require('./routes/skipTests.routes'));
app.use('/api/practice', require('./routes/practice.routes'));
app.use('/api/saved', require('./routes/saved.routes'));
app.use('/api/telegram', require('./routes/telegram.routes'));

// The "Join class" button in a Telegram reminder. Telegram buttons only open http(s)
// links, so this page hands the student on to the app's own learnquest:// link.
app.get('/open/live-class/:id', (req, res) => {
  const id = String(req.params.id);
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(404).send('Not found');
  const link = `learnquest://live-class/${id}`;
  res.set('Cache-Control', 'no-store').type('html').send(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>Romduol Scholars</title><meta http-equiv="refresh" content="0;url=${link}"></head>` +
    `<body style="font-family:sans-serif;text-align:center;padding:48px 20px"><h2>Romduol Scholars</h2>` +
    `<p>កំពុងបើកកម្មវិធី... / Opening the app...</p>` +
    `<p><a href="${link}" style="display:inline-block;background:#006A3A;color:#fff;padding:14px 28px;border-radius:12px;text-decoration:none;font-weight:bold">បើកថ្នាក់ / Open class</a></p>` +
    `<script>location.href=${JSON.stringify(link)}</script></body></html>`
  );
});

// Every button on a follow-up Telegram message opens one of these. Telegram buttons only take https links, so the
// page hands the student on to the app (learnquest://). Kinds the app has a screen for open that screen;
// /open/app opens the app itself.
app.get('/open/:kind{/:id}', (req, res) => {
  const { kind, id } = req.params;
  const ids = { lesson: 'lesson', unit: 'unit', 'live-class': 'live-class' };
  let link;
  if (kind === 'app') link = 'learnquest://';
  else if (ids[kind] && /^[0-9a-f-]{36}$/i.test(String(id))) link = `learnquest://${ids[kind]}/${id}`;
  else return res.status(404).send('Not found');
  res.set('Cache-Control', 'no-store').type('html').send(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>Romduol Scholars</title><meta http-equiv="refresh" content="0;url=${link}"></head>` +
    `<body style="font-family:sans-serif;text-align:center;padding:48px 20px"><h2>Romduol Scholars</h2>` +
    `<p>កំពុងបើកកម្មវិធី... / Opening the app...</p>` +
    `<p><a href="${link}" style="display:inline-block;background:#006A3A;color:#fff;padding:14px 28px;border-radius:12px;text-decoration:none;font-weight:bold">បើកកម្មវិធី / Open the app</a></p>` +
    `<script>location.href=${JSON.stringify(link)}</script></body></html>`
  );
});

// ============ Health Check ============
app.get('/', (req, res) => {
  res.json({
    message: '🎓 LMS Backend API is running!',
    version: '1.0.0',
    endpoints: {
      auth: '/api/auth',
      courses: '/api/courses',
      lessons: '/api/lessons',
      quizzes: '/api/quizzes',
      assignments: '/api/assignments',
      liveClasses: '/api/live-classes',
      dashboard: '/api/dashboard'
    }
  });
});

// ============ Error Handling ============
app.use((error, req, res, next) => {
  console.error('Error:', error);

  res.status(error.status || 500).json({
    success: false,
    error: error.message || 'Internal Server Error',
    ...(process.env.NODE_ENV === 'development' && { stack: error.stack })
  });
});

// ============ 404 Handler ============
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: 'Route not found'
  });
});

// ============ Start Server ============
const PORT = process.env.PORT || 5000;
const HOST = '0.0.0.0'; // Bind to 0.0.0.0 to accept connections on local IP

const httpServer = http.createServer(app);

// Attach the live-class realtime (Socket.IO) layer to the same HTTP server.
initLiveClassRealtime(httpServer);

// Polls class_schedules and fires "starting soon" reminders — see
// src/utils/classScheduler.js for why this is an in-process interval
// rather than pg_cron/Edge Functions.
startClassScheduler();
startAssignmentScheduler();
startTelegramReminderScheduler();
startLiveClassSweeper();
startFollowUpMetricsJob();
startMessageQueue();   // sends follow-up Telegram messages that were queued for the sending window   // hourly student_subject_metrics / student_onboarding for the Follow-up page

// Fires the once-a-day "today's most active" shout-out + "come learn"
// reminders — see src/utils/dailyDigestScheduler.js.
startDailyDigestScheduler();

// Closes Agora usage stays that never got a leave event (see utils/agoraUsage.js).
require('./utils/agoraUsage').startUsageSweeper();

const server = httpServer.listen(PORT, HOST, () => {
  console.log(`
╔════════════════════════════════════════╗
║   🎓 LMS Backend Server Running        ║
╚════════════════════════════════════════╝
 
📍 Local:     http://localhost:${PORT}
📡 Network:   http://0.0.0.0:${PORT}
🔧 Environment: ${process.env.NODE_ENV}
📊 Database: Supabase
🎥 Video: Agora
🔌 Realtime: Socket.IO (/socket.io)
 
✅ Press Ctrl+C to stop the server
  `);
});

// Node's default requestTimeout (5 min) is the time allowed to receive a whole
// request body — too short for multi-GB uploads to /api/video-tools on a slow
// connection. headersTimeout still guards against clients that stall early.
server.requestTimeout = 60 * 60 * 1000;

// ============ Graceful Shutdown ============
process.on('SIGTERM', () => {
  console.log('SIGTERM received, shutting down gracefully');
  server.close(() => {
    console.log('Server closed');
    process.exit(0);
  });
});

module.exports = app;