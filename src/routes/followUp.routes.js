const express = require('express');
const router = express.Router();
const supabase = require('../config/supabase');
const { authenticateToken } = require('../middleware/auth');
const { requireFeature } = require('../utils/permissions');
const { fetchAllRows, fetchAllIn, courseProgress } = require('../utils/studentProgress');
const { buildLiveReport } = require('../utils/liveReport');
const cfg = require('../utils/followUpConfig');
const { buildEntry, matchesFilters, summarize, page, SORTS } = require('../utils/followUpModel');

// The Students -> Follow-up page. Rules and numbers come from utils/followUpRules.js and the hourly
// student_subject_metrics / student_onboarding tables (utils/followUpMetricsJob.js).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REASONS = ['time_clash', 'not_interested', 'no_internet_device', 'too_hard', 'family_work', 'sick', 'other', 'checked_in'];
const CHANNELS = ['telegram', 'call', 'sms'];
const KINDS = ['done', 'message', 'praise', 'note'];
const CASES = ['0', '1', '2', '3', '4', 'praise'];
const DAY = 86400000;

router.use(authenticateToken, (req, res, next) => {
  const role = req.account?.role || req.user?.role;
  if (!['admin', 'super_admin', 'teacher'].includes(role)) return res.status(403).json({ success: false, error: 'This action requires admin or teacher privileges' });
  req.staffRole = role === 'super_admin' ? 'admin' : role;
  next();
}, requireFeature('students'));   // staff only, and the 'students' feature (Permissions page) must be on

const cache = new Map();   // scope -> { at, entries, courses, metricsAt }
const TTL = 30 * 1000;
const scopeKey = (req) => (req.staffRole === 'admin' ? 'admin' : `t:${req.user.userId}`);

/** Every entry the viewer may see (all their classes), built from the stored metrics. */
async function loadEntries(req, fresh) {
  const key = scopeKey(req);
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < TTL) return hit;

  let cq = supabase.from('courses').select('id, title').eq('is_test', false).order('id', { ascending: true });
  if (req.staffRole !== 'admin') cq = cq.eq('teacher_id', req.user.userId);
  const courses = await fetchAllRows(() => cq);
  const titleBy = new Map(courses.map(c => [c.id, c.title]));
  const courseIds = courses.map(c => c.id);
  const empty = { at: Date.now(), entries: [], courses: [], metricsAt: null };
  if (!courseIds.length) return empty;

  const enrollments = await fetchAllIn(courseIds, ch => supabase.from('course_enrollments').select('id, course_id, student_id').in('course_id', ch).order('id', { ascending: true }));
  const students = await fetchAllIn(enrollments.map(e => e.student_id), ch => supabase.from('users')
    .select('id, name, phone, avatar_url, created_at').in('id', ch).eq('role', 'student').eq('is_active', true).eq('is_test', false).order('id', { ascending: true }));
  const ids = students.map(s => s.id);
  const since14 = new Date(Date.now() - cfg.windowDays * DAY).toISOString().slice(0, 10);
  // Activity is read further back than the 14-day rules window so "Last active" can show e.g. "40 days ago".
  const sinceActive = new Date(Date.now() - cfg.lastActiveDays * DAY).toISOString().slice(0, 10);

  const [metrics, onboarding, logs, activity, priv, devices] = await Promise.all([
    fetchAllIn(ids, ch => supabase.from('student_subject_metrics').select('*').in('student_id', ch).order('student_id', { ascending: true })),
    fetchAllIn(ids, ch => supabase.from('student_onboarding').select('*').in('student_id', ch).order('student_id', { ascending: true })),
    fetchAllIn(ids, ch => supabase.from('student_followups').select('id, student_id, kind, case_code, reason, channel, text, author_name, created_at').in('student_id', ch).order('created_at', { ascending: false })),
    fetchAllIn(ids, ch => supabase.from('activity_days').select('student_id, day').in('student_id', ch).gte('day', sinceActive).order('student_id', { ascending: true }).order('day', { ascending: true })),
    fetchAllIn(ids, ch => supabase.from('student_private').select('user_id, telegram_chat_id, telegram_username, telegram_phone, telegram_visibility').in('user_id', ch).order('user_id', { ascending: true })).catch(() => []),
    // Every app open bumps last_seen_at on the student's device, so this is "last time they used the app".
    fetchAllIn(ids, ch => supabase.from('device_sessions').select('user_id, last_seen_at').in('user_id', ch).order('user_id', { ascending: true })).catch(() => []),
  ]);
  const seenBy = new Map();
  devices.forEach(d => { if (d.last_seen_at && (!seenBy.has(d.user_id) || d.last_seen_at > seenBy.get(d.user_id))) seenBy.set(d.user_id, d.last_seen_at); });

  const by = (rows, k) => { const m = new Map(); rows.forEach(r => { if (!m.has(r[k])) m.set(r[k], []); m.get(r[k]).push(r); }); return m; };
  const metricsBy = by(metrics, 'student_id');
  const obBy = new Map(onboarding.map(o => [o.student_id, o]));
  const logBy = by(logs, 'student_id');
  const actBy = by(activity, 'student_id');
  const privBy = new Map(priv.map(p => [p.user_id, p]));
  const myCourses = by(enrollments, 'student_id');

  const entries = students.map(s => {
    const mrows = metricsBy.get(s.id) || [];
    const mByCourse = new Map(mrows.map(m => [m.course_id, m]));
    const enrolled = [...new Set((myCourses.get(s.id) || []).map(e => e.course_id))];
    const subjects = enrolled.map(cid => ({ course_id: cid, title: titleBy.get(cid) || '', m: mByCourse.get(cid) || {} }));
    const p = privBy.get(s.id) || {};
    const days = actBy.get(s.id) || [];
    const e = buildEntry({
      student: { ...s, has_telegram: !!p.telegram_chat_id, can_open_telegram: ['teachers', 'friends'].includes(p.telegram_visibility) && !!(p.telegram_username || p.telegram_phone) },
      subjects, onboarding: obBy.get(s.id) || null, logs: logBy.get(s.id) || [], activeDays: days.filter(d => String(d.day).slice(0, 10) >= since14).length,
    });
    // Last active: the latest app open or activity day, whichever is newer.
    const lastDay = days.length ? `${String(days[days.length - 1].day).slice(0, 10)}T00:00:00Z` : null;
    e.registered_at = s.created_at || null;
    e.last_active = [seenBy.get(s.id), lastDay].filter(Boolean).map(v => new Date(v).toISOString()).sort().pop() || null;
    return e;
  });

  const metricsAt = metrics.reduce((m, r) => (!m || r.computed_at > m ? r.computed_at : m), null);
  const out = { at: Date.now(), entries, courses: courses.map(c => ({ id: c.id, title: c.title })), metricsAt };
  cache.set(key, out);
  return out;
}

const one = (v) => (Array.isArray(v) ? v[0] : v);
const oneOf = (v, list) => (list.includes(one(v)) ? one(v) : undefined);

/**
 * GET /api/follow-up?page=1&course_id=&case=4|1|2|3&activity=active|idle|never&q=&sort=urgent|name|registered|last_active&dir=asc|desc&fresh=1
 * Every student the viewer teaches. case = only those who need follow-up for that case.
 * -> { students, total, page, pages, size, counts: { cases, activity }, courses, metrics_at }
 */
router.get('/', async (req, res) => {
  try {
    const q = req.query;
    const model = await loadEntries(req, q.fresh === '1');
    const courseId = UUID.test(one(q.course_id) || '') ? one(q.course_id) : null;
    const search = q.q ? String(one(q.q)).slice(0, 80) : undefined;
    // The counts follow the subject and search the viewer picked, but not the case or activity chip.
    const scope = model.entries.filter(e => matchesFilters(e, { subject: courseId || undefined, q: search }));
    const filters = { subject: courseId || undefined, case: oneOf(q.case, ['1', '2', '3', '4']), activity: oneOf(q.activity, ['active', 'idle', 'never']), q: search };
    const p = page(model.entries, { filters, sort: oneOf(q.sort, Object.keys(SORTS)), dir: oneOf(q.dir, ['asc', 'desc']), pageNo: parseInt(one(q.page), 10) || 1 });
    res.json({ success: true, data: { students: p.rows, total: p.total, page: p.page, pages: p.pages, size: p.size, counts: summarize(scope), courses: model.courses, metrics_at: model.metricsAt } });
  } catch (error) {
    console.error('Follow-up list error:', error);
    res.status(500).json({ success: false, error: 'Failed to load follow-up: ' + error.message });
  }
});

/**
 * GET /api/follow-up/:studentId/activity?course_id=
 * One student's detail for the side panel: which of the last 14 days they were active (and their streak),
 * every live class they could join with joined/missed and minutes, and where they are in each subject's lessons.
 * course_id = only that subject. Only students in the viewer's classes.
 * -> { days: [{ day, active }], streak, active_days, subjects: [{ course_id, title, live: { joined, held, sessions }, lessons }] }
 */
router.get('/:studentId/activity', async (req, res) => {
  try {
    const { studentId } = req.params;
    if (!UUID.test(studentId)) return res.status(404).json({ success: false, error: 'Student not found' });
    const model = await loadEntries(req, false);
    const entry = model.entries.find(e => e.student_id === studentId);
    if (!entry) return res.status(404).json({ success: false, error: 'Student not found' });
    const only = UUID.test(one(req.query.course_id) || '') ? one(req.query.course_id) : null;
    const courses = entry.subjects.filter(s => !only || s.course_id === only).map(s => ({ id: s.course_id, title: s.title }));
    const courseIds = courses.map(c => c.id);

    const now = Date.now();
    const PP = 7 * 3600 * 1000;
    const dayPP = (ms) => new Date(ms + PP).toISOString().slice(0, 10);
    const windowFrom = new Date(now - cfg.windowDays * DAY).toISOString();
    const since = new Date(now - 90 * DAY).toISOString().slice(0, 10);

    const [enrollments, classes, schedules, activity, progress] = await Promise.all([
      courseIds.length ? supabase.from('course_enrollments').select('id, course_id, student_id, enrolled_at').eq('student_id', studentId).in('course_id', courseIds).then(r => r.data || []) : [],
      courseIds.length ? fetchAllIn(courseIds, ch => supabase.from('live_classes').select('id, course_id, status, started_at, ended_at').in('course_id', ch).gte('started_at', windowFrom).order('id', { ascending: true })) : [],
      courseIds.length ? fetchAllIn(courseIds, ch => supabase.from('class_schedules').select('id, course_id, days_of_week, start_time, end_time').eq('is_active', true).in('course_id', ch).order('id', { ascending: true })) : [],
      supabase.from('activity_days').select('day').eq('student_id', studentId).gte('day', since).order('day', { ascending: true }).then(r => r.data || []),
      courseProgress({ courseIds, studentIds: [studentId] }),
    ]);
    const participants = classes.length
      ? await fetchAllIn(classes.map(c => c.id), ch => supabase.from('live_class_participants').select('id, live_class_id, user_id, joined_at, left_at').eq('role', 'student').eq('user_id', studentId).in('live_class_id', ch).order('id', { ascending: true }))
      : [];
    const report = buildLiveReport({ courses, enrollments, students: [{ id: studentId, name: entry.name }], classes, participants, schedules, now, withLog: true });
    const log = (report.students[0] && report.students[0].session_log) || [];

    // Last 14 days (Cambodia calendar), oldest first, and the run of active days up to today (or yesterday).
    const activeSet = new Set(activity.map(a => String(a.day).slice(0, 10)));
    const days = [];
    for (let i = cfg.windowDays - 1; i >= 0; i -= 1) { const d = dayPP(now - i * DAY); days.push({ day: d, active: activeSet.has(d) }); }
    let streak = 0;
    for (let i = activeSet.has(dayPP(now)) ? 0 : 1; activeSet.has(dayPP(now - i * DAY)); i += 1) streak += 1;

    const subjects = courses.map(c => {
      const sessions = log.filter(l => l.course_id === c.id).map(({ course_id, ...rest }) => rest);
      const p = progress.get(studentId, c.id);
      return {
        course_id: c.id, title: c.title,
        live: { joined: sessions.filter(x => x.attended).length, held: sessions.length, sessions },
        lessons: p ? { percentage: p.percentage, lessons_done: p.lessons_done, lessons_total: p.lessons_total, units_done: p.units_done, units_total: p.units_total, current: p.current, last_progress_at: p.last_progress_at, path: p.path } : null,
      };
    });
    res.json({ success: true, data: { days, streak, active_days: days.filter(d => d.active).length, subjects } });
  } catch (error) {
    console.error('Follow-up activity error:', error);
    res.status(500).json({ success: false, error: 'Failed to load the student activity: ' + error.message });
  }
});

/**
 * POST /api/follow-up/:studentId { kind: done|message|praise|note, reason?, note?, channel?, case_code?, course_id? }
 * 'done' = "Mark as followed up" (needs a reason, except a new student's check-in which is saved as 'checked_in').
 */
router.post('/:studentId', async (req, res) => {
  try {
    const { studentId } = req.params;
    const b = req.body || {};
    const kind = KINDS.includes(b.kind) ? b.kind : 'done';
    if (!UUID.test(studentId)) return res.status(404).json({ success: false, error: 'Student not found' });
    const model = await loadEntries(req, true);
    const student = model.entries.find(e => e.student_id === studentId);
    if (!student) return res.status(404).json({ success: false, error: 'Student not found' });

    let reason = REASONS.includes(b.reason) ? b.reason : null;
    if (kind === 'done' && student.is_new) reason = 'checked_in';
    if (kind === 'done' && !reason) return res.status(400).json({ success: false, error: 'Pick a reason first' });
    const note = String(b.note || '').trim().slice(0, 1000) || null;
    if (kind === 'note' && !note) return res.status(400).json({ success: false, error: 'Write a note first' });
    const caseCode = kind === 'praise' ? 'praise' : CASES.includes(String(b.case_code)) ? String(b.case_code) : (student.is_new ? '0' : student.main ? student.main.code : null);

    const { data: me } = await supabase.from('users').select('name').eq('id', req.user.userId).maybeSingle();
    const { data, error } = await supabase.from('student_followups').insert({
      student_id: studentId, author_id: req.user.userId, author_name: me?.name || null, contacted_by: req.user.userId,
      kind, text: note, reason: kind === 'done' ? reason : null, case_code: caseCode,
      channel: CHANNELS.includes(b.channel) ? b.channel : null,
      course_id: UUID.test(b.course_id || '') ? b.course_id : null,
    }).select('id, kind, case_code, reason, channel, text, author_name, created_at').single();
    if (error) throw error;
    cache.clear();
    res.status(201).json({ success: true, data: { entry: data } });
  } catch (error) {
    console.error('Follow-up save error:', error);
    res.status(500).json({ success: false, error: 'Failed to save: ' + error.message });
  }
});

// Shared with the messages routes: who the viewer may follow up, and a way to drop the cached list after a send.
router.loadEntries = loadEntries;
router.clearCache = () => cache.clear();

module.exports = router;
