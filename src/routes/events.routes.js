const express = require('express');
const crypto = require('crypto');
const { rateLimit } = require('express-rate-limit');
const router = express.Router();
const supabase = require('../config/supabase');
const { authenticateToken, optionalAuth, hasRole } = require('../middleware/auth');
const { requireStaffFeature } = require('../utils/permissions');
const { normalizePhone, isValidPhone } = require('../utils/phone');
const { createNotifications } = require('../utils/notifications');
const tg = require('../utils/telegram');
const multer = require('multer');

// Events: bootcamps / trainings / workshops made of sessions, with optional QR
// sign-up (sql/070_events.sql). Staff manage them; anyone with the QR code can
// read the public page and sign up (no account needed), then the teacher approves.

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no 0/O/1/I
const isAdminRole = (u) => u?.role === 'admin' || u?.role === 'super_admin';

// Today on the Cambodia calendar (UTC+7, no daylight saving), 'YYYY-MM-DD'.
const todayPP = () => new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
const cleanDate = (v) => (typeof v === 'string' && DATE_RE.test(v) && !Number.isNaN(Date.parse(v + 'T00:00:00Z')) ? v : null);
const hhmm = (t) => String(t || '').slice(0, 5);
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
// Text from the user: no invisible characters (zero-width spaces and soft hyphens come along when copying from PDFs and break how names look).
const str = (v, max) => String(v == null ? '' : v).replace(/[\u00AD\u200B\u200E\u200F\u2028\u2029\u202A-\u202E\u2060-\u2064\uFEFF]/g, '').trim().slice(0, max);

function newCode() {
  let s = '';
  for (let i = 0; i < 6; i++) s += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return s;
}
async function uniqueCode() {
  for (let i = 0; i < 6; i++) {
    const code = newCode();
    const { data } = await supabase.from('events').select('id').eq('reg_code', code).maybeSingle();
    if (!data) return code;
  }
  throw new Error('Could not make a registration code');
}

const publicSession = (s) => ({ id: s.id, title: s.title, date: s.session_date, start_time: hhmm(s.start_time), end_time: hhmm(s.end_time), trainer: s.trainer || null, group: s.group_name || null, kind: s.kind || 'class' });
const staffSession = (s) => ({ ...publicSession(s), meeting_url: s.meeting_url || null });
// Only http(s) links, so nothing like javascript: can be stored and shown as a button.
const cleanUrl = (v) => { const x = str(v, 500); if (!x) return null; try { const u = new URL(x); return /^https?:$/.test(u.protocol) ? u.toString() : false; } catch { return false; } };

/** open | closed | full | deadline | off — why people can (not) sign up right now. */
function regState(event, counted) {
  if (!event.reg_enabled) return 'off';
  if (!event.reg_open) return 'closed';
  if (event.reg_deadline && event.reg_deadline < todayPP()) return 'deadline';
  if (event.capacity && counted >= event.capacity) return 'full';
  return 'open';
}
const eventStatus = (e) => (e.end_date < todayPP() ? 'ended' : e.start_date > todayPP() ? 'upcoming' : 'ongoing');

const staffEvent = (e) => ({
  id: e.id, title: e.title, description: e.description || '', title_km: e.title_km || '', audience: e.audience, groups: e.groups || [], invited_text: e.invited_text || '',
  start_date: e.start_date, end_date: e.end_date, status: eventStatus(e),
  reg_enabled: e.reg_enabled, reg_open: e.reg_open, reg_code: e.reg_code, capacity: e.capacity || 0,
  reg_deadline: e.reg_deadline, reg_approval: e.reg_approval, owner_id: e.owner_id, created_at: e.created_at,
});


// ── Training materials (videos + PDFs per group) ────────────────────────────
const MATERIAL_BUCKET = 'course-materials';   // public bucket the server already uploads to
const MAX_PDF_BYTES = 25 * 1024 * 1024;
// Videos and thumbnails go straight from the browser to storage on a signed URL (not through this server).
const UPLOAD_TYPES = {
  video: { exts: ['mp4', 'mov', 'm4v', 'webm'], mime: /^video\//, max: 4 * 1024 * 1024 * 1024 },
  thumb: { exts: ['jpg', 'jpeg', 'png', 'webp'], mime: /^image\//, max: 5 * 1024 * 1024 },
};
const pdfUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_PDF_BYTES, files: 1 } });
const publicMaterial = (m) => ({ id: m.id, group: m.group_name || null, kind: m.kind, title: m.title, url: m.url, size: m.file_size || null, thumb: m.thumb_url || null, teacher: m.teacher || null, duration_min: m.duration_min || null, subject: m.subject || null, duration_sec: m.duration_sec || (m.duration_min ? m.duration_min * 60 : null), class_date: m.class_date || null, class_start: m.class_start ? hhmm(m.class_start) : null, class_end: m.class_end ? hhmm(m.class_end) : null });
const staffMaterial = (m) => ({ ...publicMaterial(m), uploaded: !!m.file_path, position: m.position, created_at: m.created_at });
const cleanDuration = (v) => { if (v === '' || v == null) return null; const n = Number(v); return Number.isInteger(n) && n > 0 && n < 1000 ? n : false; };
// Duration + a thumbnail frame for an uploaded video, read straight from its public URL with ffmpeg (no input needed from staff).
async function probeVideo(url, eventId) {
  const out = { duration_min: null, duration_sec: null, thumb_path: null, thumb_url: null };
  let ffmpegPath;
  try { ffmpegPath = require('ffmpeg-static'); } catch { return out; }
  if (!ffmpegPath) return out;
  const { execFile } = require('child_process');
  const run = (args) => new Promise((resolve) => execFile(ffmpegPath, args, { timeout: 90000, maxBuffer: 16 * 1024 * 1024, encoding: 'buffer' }, (err, stdout, stderr) => resolve({ err, stdout, stderr: String(stderr || '') })));
  try {
    const info = await run(['-hide_banner', '-i', url]);   // exits non-zero without an output; the Duration line is all we need
    const m = info.stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (m) { const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]); out.duration_sec = Math.max(1, Math.round(sec)); out.duration_min = Math.max(1, Math.round(sec / 60)); }
    const at = m && Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) > 6 ? '3' : '0';
    const frame = await run(['-hide_banner', '-loglevel', 'error', '-ss', at, '-i', url, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1']);
    if (!frame.err && frame.stdout && frame.stdout.length > 1000) {
      const path = `event-materials/${eventId}/${crypto.randomUUID()}.jpg`;
      const { error } = await supabase.storage.from(MATERIAL_BUCKET).upload(path, frame.stdout, { contentType: 'image/jpeg', upsert: false });
      if (!error) { out.thumb_path = path; out.thumb_url = supabase.storage.from(MATERIAL_BUCKET).getPublicUrl(path).data.publicUrl; }
    }
  } catch (e) { console.warn('Event video probe failed:', e.message); }
  return out;
}
// The class a material belongs to: { class_date, class_start, class_end } or {} / { error }. Empty date clears it.
function classTime(b) {
  if (b.class_date === undefined && b.class_start === undefined && b.class_end === undefined) return {};
  if (!b.class_date) return { fields: { class_date: null, class_start: null, class_end: null } };
  const d = cleanDate(b.class_date);
  if (!d) return { error: 'Class date is not a valid date' };
  const st = b.class_start ? String(b.class_start).slice(0, 5) : null, en = b.class_end ? String(b.class_end).slice(0, 5) : null;
  if ((st && !TIME_RE.test(st)) || (en && !TIME_RE.test(en))) return { error: 'Class time must look like 18:00' };
  if (st && en && st >= en) return { error: 'The class must end after it starts' };
  return { fields: { class_date: d, class_start: st, class_end: en } };
}
const sortMaterials = (rows) => [...(rows || [])].sort((a, b) => (a.position - b.position) || String(a.created_at).localeCompare(String(b.created_at)));
const runUpload = (req, res) => new Promise((resolve) => pdfUpload.single('file')(req, res, (err) => resolve(err || null)));

// ── Public: the sign-up page behind the QR code ─────────────────────────────

const publicReadLimiter = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: 'draft-8', legacyHeaders: false, message: { success: false, error: 'Too many requests. Try again in a minute.' } });
const registerLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false, message: { success: false, error: 'Too many sign-ups from this connection. Try again later.' } });

async function loadPublicEvent(code) {
  const c = String(code || '').toUpperCase();
  if (!/^[A-Z0-9]{4,12}$/.test(c)) return null;
  const { data: event } = await supabase.from('events').select('*').eq('reg_code', c).eq('reg_enabled', true).maybeSingle();
  return event || null;
}
async function countedRegistrations(eventId) {
  const { count } = await supabase.from('event_registrations').select('id', { count: 'exact', head: true }).eq('event_id', eventId).neq('status', 'declined');
  return count || 0;
}

/** GET /api/events/public/:code -> { event, state, spots_left } */
router.get('/public/:code', publicReadLimiter, async (req, res) => {
  try {
    const event = await loadPublicEvent(req.params.code);
    if (!event) return res.status(404).json({ success: false, error: 'This registration link is not valid.' });
    const [{ data: sessions }, counted] = await Promise.all([
      supabase.from('event_sessions').select('*').eq('event_id', event.id).order('session_date').order('start_time'),
      countedRegistrations(event.id),
    ]);
    const state = regState(event, counted);
    res.json({
      success: true,
      data: {
        event: {
          title: event.title, title_km: event.title_km || '', description: event.description || '', audience: event.audience, groups: event.groups || [],
          start_date: event.start_date, end_date: event.end_date, reg_deadline: event.reg_deadline,
          requires_approval: event.reg_approval, sessions: (sessions || []).map(publicSession),
        },
        state,
        spots_left: event.capacity ? Math.max(0, event.capacity - counted) : null,
      },
    });
  } catch (error) {
    console.error('Event public read error:', error);
    res.status(500).json({ success: false, error: 'Could not load this event.' });
  }
});

/** POST /api/events/public/:code/register { name, phone, telegram?, grade?, province? } */
router.post('/public/:code/register', registerLimiter, optionalAuth, async (req, res) => {
  try {
    const event = await loadPublicEvent(req.params.code);
    if (!event) return res.status(404).json({ success: false, error: 'This registration link is not valid.' });

    // Signed in (the app): the account supplies the name and phone, so only the group is needed.
    let acct = null;
    if (req.user?.userId) {
      const { data } = await supabase.from('users').select('id, name, phone, is_active').eq('id', req.user.userId).maybeSingle();
      if (data && data.is_active !== false) acct = data;
    }
    const name = str(req.body?.name, 120) || (acct ? str(acct.name, 120) : '');
    const typedPhone = normalizePhone(req.body?.phone);
    const phone = typedPhone || (acct?.phone ? normalizePhone(acct.phone) : '');
    let telegram = str(req.body?.telegram, 64).replace(/^@+/, '').replace(/^https?:\/\/t\.me\//i, '');
    if (!name) return res.status(400).json({ success: false, error: 'Please enter your name.' });
    // A signed-in student may have no phone on the account; everyone else must give one.
    if (!(acct && !phone) && !isValidPhone(phone)) return res.status(400).json({ success: false, error: 'Please enter a valid phone number.' });
    if (telegram && !/^[A-Za-z0-9_]{3,32}$/.test(telegram)) return res.status(400).json({ success: false, error: 'Telegram username looks wrong (letters, numbers and _ only).' });
    telegram = telegram ? '@' + telegram : null;

    // Someone who already signed up just sees where they stand.
    let existing = null;
    if (acct) ({ data: existing } = await supabase.from('event_registrations').select('id, status').eq('event_id', event.id).eq('user_id', acct.id).maybeSingle());
    if (!existing && phone) ({ data: existing } = await supabase.from('event_registrations').select('id, status').eq('event_id', event.id).eq('phone', phone).maybeSingle());
    if (existing) return res.status(409).json({ success: false, error: 'You are already registered for this event.', data: { status: existing.status } });

    const state = regState(event, await countedRegistrations(event.id));
    if (state !== 'open') {
      const msg = { closed: 'Registration is closed.', deadline: 'Registration has closed.', full: 'Sorry, this event is full.', off: 'Registration is not open.' }[state];
      return res.status(403).json({ success: false, error: msg, data: { state } });
    }

    // Events with groups: the person picks theirs (e.g. Grades 8–10).
    const groups = event.groups || [];
    const group = str(req.body?.group, 60);
    if (groups.length && !groups.includes(group)) return res.status(400).json({ success: false, error: 'Please choose your group.' });
    const account = acct || (phone ? (await supabase.from('users').select('id').eq('phone', phone).maybeSingle()).data : null);
    const row = {
      event_id: event.id, name, phone: phone || null, telegram,
      grade: str(req.body?.grade, 20) || null, province: str(req.body?.province, 60) || null, group_name: groups.length ? group : null,
      status: event.reg_approval ? 'pending' : 'approved', user_id: account?.id || null,
    };
    let { data, error } = await supabase.from('event_registrations').insert(row).select('id, status, created_at').single();
    // sql/074 (phone may be empty) not run yet: an account without a phone must still be able to sign up.
    if (error && error.code === '23502' && !row.phone && account?.id) {
      console.warn('event_registrations.phone is still NOT NULL — run sql/074_event_reg_account.sql. Using a placeholder for now.');
      ({ data, error } = await supabase.from('event_registrations').insert({ ...row, phone: `app:${account.id}` }).select('id, status, created_at').single());
    }
    if (error) {
      if (error.code === '23505') return res.status(409).json({ success: false, error: 'This phone number is already registered.' });
      throw error;
    }
    // Ticket number: the event's abbreviation + this sign-up's place in line, e.g. RST-0133. Nothing stored; it is
    // counted again from sign-up order, so it only shifts if an earlier sign-up is deleted.
    const abbr = (/\(([A-Za-z0-9]{2,8})\)/.exec(event.title || '') || [])[1]
      || String(event.title || 'EVT').split(/\s+/).filter(Boolean).map(w => w[0]).join('').slice(0, 4);
    const { count: place } = await supabase.from('event_registrations').select('id', { count: 'exact', head: true }).eq('event_id', event.id).lte('created_at', data.created_at);
    const regNo = `${abbr.toUpperCase()}-${String(place || 1).padStart(4, '0')}`;
    res.status(201).json({ success: true, data: { status: data.status, requires_approval: event.reg_approval, reg_no: regNo, name, group: groups.length ? group : null } });
  } catch (error) {
    console.error('Event register error:', error);
    res.status(500).json({ success: false, error: 'Could not register. Please try again.' });
  }
});

/** POST /api/events/public/:code/status { phone } -> { status } — lets a student check if they were approved. */
router.post('/public/:code/status', publicReadLimiter, async (req, res) => {
  try {
    const event = await loadPublicEvent(req.params.code);
    const phone = normalizePhone(req.body?.phone);
    if (!event || !isValidPhone(phone)) return res.status(404).json({ success: false, error: 'Not found' });
    const { data } = await supabase.from('event_registrations').select('status').eq('event_id', event.id).eq('phone', phone).maybeSingle();
    if (!data) return res.status(404).json({ success: false, error: 'No registration found for this phone number.' });
    res.json({ success: true, data: { status: data.status } });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Could not check.' });
  }
});

// ── A student's own events (the app's Home card) ────────────────────────────

/**
 * GET /api/events/my -> { events: [{ code, title, description, audience, start_date, end_date, group,
 *   reg_status: pending|approved, sessions: [...only theirs...], next_session }] }
 * Events the signed-in user registered for that have not ended yet. Web sign-ups made with the
 * same phone number before they had the app account are linked on the way.
 */
router.get('/my', authenticateToken, async (req, res) => {
  try {
    const uid = req.user.userId;
    const { data: me } = await supabase.from('users').select('phone').eq('id', uid).maybeSingle();
    if (me?.phone) {
      await supabase.from('event_registrations').update({ user_id: uid }).eq('phone', normalizePhone(me.phone)).is('user_id', null);
    }
    const { data: regs } = await supabase.from('event_registrations').select('event_id, status, group_name, created_at').eq('user_id', uid).neq('status', 'declined');
    const ids = [...new Set((regs || []).map(r => r.event_id))];
    if (!ids.length) return res.json({ success: true, data: { events: [] } });
    const today = todayPP();
    const [{ data: events }, { data: sessions }] = await Promise.all([
      supabase.from('events').select('*').in('id', ids),
      supabase.from('event_sessions').select('*').in('event_id', ids).order('session_date').order('start_time'),
    ]);
    const out = (events || []).filter(e => e.end_date >= today).map(e => {
      const reg = regs.find(r => r.event_id === e.id);
      const mine = (sessions || []).filter(s => s.event_id === e.id && (!reg.group_name || !s.group_name || s.group_name === reg.group_name)).map(s => ({ ...publicSession(s), meeting_url: reg.status === 'approved' ? (s.meeting_url || null) : null }));
      const upcoming = mine.filter(s => s.kind !== 'break' && s.date >= today);
      return {
        code: e.reg_code, title: e.title, description: e.description || '', audience: e.audience,
        start_date: e.start_date, end_date: e.end_date, group: reg.group_name || null, reg_status: reg.status,
        sessions: mine, next_session: upcoming[0] || null,
      };
    }).sort((a, b) => (a.next_session ? a.next_session.date + a.next_session.start_time : '9') < (b.next_session ? b.next_session.date + b.next_session.start_time : '9') ? -1 : 1);
    res.json({ success: true, data: { events: out } });
  } catch (error) {
    console.error('My events error:', error);
    res.status(500).json({ success: false, error: 'Failed to load your events' });
  }
});

/** GET /api/events/featured -> { event: { code, title, start_date, end_date } | null } — the running tournament (RST), so the app needn't hard-code its code. */
router.get('/featured', publicReadLimiter, async (req, res) => {
  try {
    const { data } = await supabase.from('events').select('reg_code, title, start_date, end_date').eq('reg_enabled', true).eq('audience', 'students').gte('end_date', todayPP()).or('title.ilike.%tournament%,title.ilike.%(RST)%').order('start_date', { ascending: true }).limit(1);
    const e = data && data[0];
    res.json({ success: true, data: { event: e ? { code: e.reg_code, title: e.title, start_date: e.start_date, end_date: e.end_date } : null } });
  } catch (error) {
    console.error('Featured event error:', error);
    res.status(500).json({ success: false, error: 'Failed to load the event' });
  }
});

/** GET /api/events/my/:code/materials -> { groups: [{ name, videos, pdfs }], materials } — the training videos/PDFs of an event, for anyone (guests included). */
router.get('/my/:code/materials', publicReadLimiter, async (req, res) => {   // open to everyone with the event code, guests included
  try {
    const event = await loadPublicEvent(req.params.code);
    if (!event) return res.status(404).json({ success: false, error: 'Event not found' });
    const { data } = await supabase.from('event_materials').select('*').eq('event_id', event.id);
    const materials = sortMaterials(data).map(publicMaterial);
    const names = event.groups || [];
    const groups = names.map(name => {
      const mine = materials.filter(m => m.group === name || !m.group);
      return { name, videos: mine.filter(m => m.kind === 'video').length, pdfs: mine.filter(m => m.kind === 'pdf').length };
    });
    res.json({ success: true, data: { event: { title: event.title, title_km: event.title_km || '' }, groups, materials } });
  } catch (error) {
    console.error('Event materials (app) error:', error);
    res.status(500).json({ success: false, error: 'Failed to load the training' });
  }
});

// ── Staff ───────────────────────────────────────────────────────────────────

router.use(authenticateToken, hasRole('teacher', 'admin', 'super_admin'), requireStaffFeature('events'));   // 'events' switch on the Permissions page

/** The event when the viewer may manage it (owner, or an admin); else sends the error and returns null. */
async function ownedEvent(req, res) {
  const id = req.params.id;
  if (!UUID_REGEX.test(id)) { res.status(404).json({ success: false, error: 'Event not found' }); return null; }
  const { data: event } = await supabase.from('events').select('*').eq('id', id).maybeSingle();
  if (!event) { res.status(404).json({ success: false, error: 'Event not found' }); return null; }
  if (!isAdminRole(req.user) && event.owner_id !== req.user.userId) { res.status(403).json({ success: false, error: 'You can only manage your own events' }); return null; }
  return event;
}

/** Validated event fields from a request body. Returns { error } or { fields }. */
function eventFields(body, current) {
  const f = {};
  const merged = { ...(current || {}) };
  if (body.title !== undefined) { f.title = str(body.title, 160); if (!f.title) return { error: 'Give the event a name' }; merged.title = f.title; }
  else if (!current) return { error: 'Give the event a name' };
  if (body.title_km !== undefined) f.title_km = str(body.title_km, 160) || null;
  if (body.description !== undefined) f.description = str(body.description, 2000) || null;
  if (body.audience !== undefined) { if (!['students', 'teachers'].includes(body.audience)) return { error: 'Audience must be students or teachers' }; f.audience = body.audience; }
  if (body.groups !== undefined) {
    const g = Array.isArray(body.groups) ? body.groups.map(x => str(x, 40)).filter(Boolean) : [];
    if (g.length > 10) return { error: 'At most 10 groups' };
    if (new Set(g.map(x => x.toLowerCase())).size !== g.length) return { error: 'Two groups have the same name' };
    f.groups = g;
  }
  if (body.invited_text !== undefined) f.invited_text = str(body.invited_text, 200) || null;
  if (body.start_date !== undefined) { f.start_date = cleanDate(body.start_date); if (!f.start_date) return { error: 'Pick a start date' }; merged.start_date = f.start_date; }
  if (body.end_date !== undefined) { f.end_date = cleanDate(body.end_date); if (!f.end_date) return { error: 'Pick an end date' }; merged.end_date = f.end_date; }
  if (!merged.start_date || !merged.end_date) return { error: 'Pick a start and an end date' };
  if (merged.end_date < merged.start_date) return { error: 'End date must be on or after the start date' };
  if (body.reg_open !== undefined) f.reg_open = !!body.reg_open;
  if (body.reg_approval !== undefined) f.reg_approval = !!body.reg_approval;
  if (body.capacity !== undefined) {
    const n = Number(body.capacity);
    if (body.capacity !== null && body.capacity !== '' && (!Number.isInteger(n) || n < 0 || n > 100000)) return { error: 'Capacity must be a whole number (0 = no limit)' };
    f.capacity = n > 0 ? n : null;
  }
  if (body.reg_deadline !== undefined) {
    f.reg_deadline = body.reg_deadline ? cleanDate(body.reg_deadline) : null;
    if (body.reg_deadline && !f.reg_deadline) return { error: 'Closing date is not a valid date' };
    merged.reg_deadline = f.reg_deadline;
  }
  if (merged.reg_deadline && merged.reg_deadline > merged.end_date) return { error: 'The closing date cannot be after the event ends' };
  return { fields: f };
}

/** GET /api/events/teachers -> { teachers: [{ id, name }] } — active teacher accounts, for the "Trainer" picker. */
router.get('/teachers', async (req, res) => {
  try {
    const { data, error } = await supabase.from('users').select('id, name').eq('role', 'teacher').eq('is_active', true).eq('is_test', false).order('name', { ascending: true }).limit(500);
    if (error) throw error;
    res.json({ success: true, data: { teachers: (data || []).filter(u => u.name).map(u => ({ id: u.id, name: u.name })) } });
  } catch (error) {
    console.error('Event teachers error:', error);
    res.status(500).json({ success: false, error: 'Failed to load teachers' });
  }
});

/** GET /api/events -> { events: [... + sessions_count, next_session, registrations: {pending, approved}] } */
router.get('/', async (req, res) => {
  try {
    let q = supabase.from('events').select('*').order('start_date', { ascending: false });
    if (!isAdminRole(req.user)) q = q.eq('owner_id', req.user.userId);
    const { data: events, error } = await q;
    if (error) throw error;
    const ids = (events || []).map(e => e.id);
    const [{ data: sessions }, { data: regs }] = ids.length ? await Promise.all([
      supabase.from('event_sessions').select('event_id, title, session_date, start_time').in('event_id', ids),
      supabase.from('event_registrations').select('event_id, status').in('event_id', ids),
    ]) : [{ data: [] }, { data: [] }];
    const today = todayPP();
    res.json({
      success: true,
      data: {
        events: (events || []).map(e => {
          const mine = (sessions || []).filter(s => s.event_id === e.id).sort((a, b) => (a.session_date + a.start_time < b.session_date + b.start_time ? -1 : 1));
          const next = mine.find(s => s.session_date >= today);
          const r = (regs || []).filter(x => x.event_id === e.id);
          return {
            ...staffEvent(e), sessions_count: mine.length,
            next_session: next ? { title: next.title, date: next.session_date, start_time: hhmm(next.start_time) } : null,
            registrations: { pending: r.filter(x => x.status === 'pending').length, approved: r.filter(x => x.status === 'approved').length },
          };
        }),
      },
    });
  } catch (error) {
    console.error('Events list error:', error);
    res.status(500).json({ success: false, error: 'Failed to load events' });
  }
});

/** POST /api/events { title, audience, start_date, end_date, reg_enabled?, capacity?, reg_deadline?, reg_approval?, description?, invited_text? } */
router.post('/', async (req, res) => {
  try {
    const { error: bad, fields } = eventFields(req.body || {}, null);
    if (bad) return res.status(400).json({ success: false, error: bad });
    const regEnabled = !!req.body.reg_enabled;
    const row = {
      audience: 'students', reg_approval: false, ...fields, owner_id: req.user.userId, reg_enabled: regEnabled, reg_open: true,
      reg_code: regEnabled ? await uniqueCode() : null,
      reg_deadline: fields.reg_deadline === undefined ? (regEnabled ? fields.start_date : null) : fields.reg_deadline,
    };
    const { data, error } = await supabase.from('events').insert(row).select('*').single();
    if (error) throw error;
    res.status(201).json({ success: true, data: { event: staffEvent(data) } });
  } catch (error) {
    console.error('Event create error:', error);
    res.status(500).json({ success: false, error: 'Failed to create the event' });
  }
});

/** GET /api/events/:id -> { event, sessions, registrations } */
router.get('/:id', async (req, res) => {
  try {
    const event = await ownedEvent(req, res);
    if (!event) return;
    const [{ data: sessions }, { data: regs }] = await Promise.all([
      supabase.from('event_sessions').select('*').eq('event_id', event.id).order('session_date').order('start_time'),
      supabase.from('event_registrations').select('id, name, phone, telegram, grade, province, group_name, status, user_id, created_at').eq('event_id', event.id).order('created_at', { ascending: false }),
    ]);
    const counted = (regs || []).filter(r => r.status !== 'declined').length;
    res.json({
      success: true,
      data: {
        event: staffEvent(event), sessions: (sessions || []).map(staffSession),
        registrations: (regs || []).map(r => ({ ...r, phone: /^app:/.test(r.phone || '') ? null : r.phone, has_account: !!r.user_id, user_id: undefined })),
        reg_state: regState(event, counted), spots_left: event.capacity ? Math.max(0, event.capacity - counted) : null,
      },
    });
  } catch (error) {
    console.error('Event get error:', error);
    res.status(500).json({ success: false, error: 'Failed to load the event' });
  }
});

/** PUT /api/events/:id — any of the event fields, including reg_enabled / reg_open / capacity / reg_deadline / reg_approval. */
router.put('/:id', async (req, res) => {
  try {
    const event = await ownedEvent(req, res);
    if (!event) return;
    const { error: bad, fields } = eventFields(req.body || {}, event);
    if (bad) return res.status(400).json({ success: false, error: bad });
    if (req.body.reg_enabled !== undefined) {
      fields.reg_enabled = !!req.body.reg_enabled;
      if (fields.reg_enabled && !event.reg_code) fields.reg_code = await uniqueCode();
      if (fields.reg_enabled && !(fields.reg_deadline ?? event.reg_deadline)) fields.reg_deadline = fields.end_date || event.end_date;
    }
    // Dates may not move past existing sessions.
    if (fields.start_date || fields.end_date) {
      const { data: out } = await supabase.from('event_sessions').select('id').eq('event_id', event.id)
        .or(`session_date.lt.${fields.start_date || event.start_date},session_date.gt.${fields.end_date || event.end_date}`).limit(1);
      if (out && out.length) return res.status(400).json({ success: false, error: 'Some sessions fall outside these dates. Move or delete them first.' });
    }
    const wasApproving = !!event.reg_approval;
    const { data, error } = await supabase.from('events').update({ ...fields, updated_at: new Date().toISOString() }).eq('id', event.id).select('*').single();
    if (error) throw error;
    // Switching to automatic approval: everyone already waiting is approved too (oldest first, up to the spots).
    if (wasApproving && fields.reg_approval === false) {
      const { count: taken } = await supabase.from('event_registrations').select('id', { count: 'exact', head: true }).eq('event_id', event.id).eq('status', 'approved');
      const room = data.capacity ? Math.max(0, data.capacity - (taken || 0)) : 100000;
      const { data: waiting } = await supabase.from('event_registrations').select('id').eq('event_id', event.id).eq('status', 'pending').order('created_at', { ascending: true }).limit(Math.min(room, 5000));
      if (waiting && waiting.length) await supabase.from('event_registrations').update({ status: 'approved', decided_at: new Date().toISOString() }).in('id', waiting.map(w => w.id));
    }
    res.json({ success: true, data: { event: staffEvent(data) } });
  } catch (error) {
    console.error('Event update error:', error);
    res.status(500).json({ success: false, error: 'Failed to update the event' });
  }
});

/** DELETE /api/events/:id */
router.delete('/:id', async (req, res) => {
  try {
    const event = await ownedEvent(req, res);
    if (!event) return;
    const { error } = await supabase.from('events').delete().eq('id', event.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (error) {
    console.error('Event delete error:', error);
    res.status(500).json({ success: false, error: 'Failed to delete the event' });
  }
});

const minutes = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };

/** GET /api/events/:id/materials -> { materials } */
router.get('/:id/materials', async (req, res) => {
  try {
    const event = await ownedEvent(req, res);
    if (!event) return;
    const { data, error } = await supabase.from('event_materials').select('*').eq('event_id', event.id);
    if (error) throw error;
    res.json({ success: true, data: { materials: sortMaterials(data).map(staffMaterial) } });
  } catch (error) {
    console.error('Event materials list error:', error);
    res.status(500).json({ success: false, error: 'Failed to load the materials' });
  }
});

/** Group name a material is for: one of the event's groups, or empty = every group. Returns { group } or { error }. */
function materialGroup(event, raw) {
  const g = str(raw, 60);
  if (!g) return { group: null };
  if (!(event.groups || []).includes(g)) return { error: 'Choose one of the event groups' };
  return { group: g };
}

/** POST /api/events/:id/materials/upload-url { kind: 'video'|'thumb', filename, content_type } -> { path, signed_url, public_url }
 * The browser PUTs the file to signed_url, then calls POST /materials with { file_path, thumb_path }. */
router.post('/:id/materials/upload-url', async (req, res) => {
  try {
    const event = await ownedEvent(req, res);
    if (!event) return;
    const b = req.body || {};
    const spec = UPLOAD_TYPES[b.kind];
    if (!spec) return res.status(400).json({ success: false, error: 'Unknown upload type' });
    const ext = String(b.filename || '').split('.').pop().toLowerCase();
    if (!spec.exts.includes(ext) || !spec.mime.test(String(b.content_type || ''))) return res.status(400).json({ success: false, error: `Use a ${spec.exts.join(', ').toUpperCase()} file` });
    const path = `event-materials/${event.id}/${crypto.randomUUID()}.${ext}`;
    const { data, error } = await supabase.storage.from(MATERIAL_BUCKET).createSignedUploadUrl(path);
    if (error) throw error;
    res.json({ success: true, data: { path, signed_url: data.signedUrl, public_url: supabase.storage.from(MATERIAL_BUCKET).getPublicUrl(path).data.publicUrl } });
  } catch (error) {
    console.error('Event material upload-url error:', error);
    res.status(500).json({ success: false, error: 'Could not start the upload' });
  }
});

/**
 * POST /api/events/:id/materials — add a training video or PDF.
 * multipart/form-data or JSON: { kind: 'video'|'pdf', title, group?, url? } + `file` (a PDF) for an uploaded PDF.
 * A video is a link (YouTube, Google Drive, Zoom recording…). A PDF is either an uploaded file or a link.
 */
router.post('/:id/materials', async (req, res) => {
  try {
    const event = await ownedEvent(req, res);
    if (!event) return;
    const upErr = await runUpload(req, res);
    if (upErr) return res.status(400).json({ success: false, error: upErr.code === 'LIMIT_FILE_SIZE' ? `The PDF is larger than ${MAX_PDF_BYTES / 1024 / 1024} MB` : 'Upload failed' });
    const b = req.body || {};
    const kind = b.kind === 'pdf' ? 'pdf' : b.kind === 'video' ? 'video' : null;
    if (!kind) return res.status(400).json({ success: false, error: 'Choose video or PDF' });
    const title = str(b.title, 160);
    if (!title) return res.status(400).json({ success: false, error: 'Give it a title' });
    const g = materialGroup(event, b.group);
    if (g.error) return res.status(400).json({ success: false, error: g.error });

    const ct = classTime(b);
    if (ct.error) return res.status(400).json({ success: false, error: ct.error });
    const subject = str(b.subject, 60) || null;
    const teacher = str(b.teacher, 80) || null;
    const duration = cleanDuration(b.duration_min);
    if (duration === false) return res.status(400).json({ success: false, error: 'Length must be a number of minutes' });
    let url = null, filePath = null, size = null, thumbUrl = null, thumbPath = null;
    const own = `event-materials/${event.id}/`;
    const ownPath = (p, exts) => typeof p === 'string' && p.startsWith(own) && !p.includes('..') && exts.includes(p.split('.').pop().toLowerCase());
    if (b.thumb_path) {
      if (!ownPath(b.thumb_path, UPLOAD_TYPES.thumb.exts)) return res.status(400).json({ success: false, error: 'Bad thumbnail' });
      thumbPath = b.thumb_path;
      thumbUrl = supabase.storage.from(MATERIAL_BUCKET).getPublicUrl(thumbPath).data.publicUrl;
    }
    if (b.file_path) {
      if (kind !== 'video' || !ownPath(b.file_path, UPLOAD_TYPES.video.exts)) return res.status(400).json({ success: false, error: 'Bad video upload' });
      filePath = b.file_path;
      url = supabase.storage.from(MATERIAL_BUCKET).getPublicUrl(filePath).data.publicUrl;
      size = Number.isFinite(Number(b.file_size)) ? Math.min(Math.round(Number(b.file_size)), 2147483647) : null;
    } else if (req.file) {
      if (kind !== 'pdf') return res.status(400).json({ success: false, error: 'Only PDFs can be uploaded. Paste a link for a video.' });
      if (req.file.buffer.subarray(0, 4).toString() !== '%PDF') return res.status(400).json({ success: false, error: 'That file is not a PDF' });
      filePath = `event-materials/${event.id}/${crypto.randomUUID()}.pdf`;
      const { error: upError } = await supabase.storage.from(MATERIAL_BUCKET).upload(filePath, req.file.buffer, { contentType: 'application/pdf', upsert: false });
      if (upError) throw upError;
      url = supabase.storage.from(MATERIAL_BUCKET).getPublicUrl(filePath).data.publicUrl;
      size = req.file.size;
    } else {
      url = cleanUrl(b.url);
      if (!url) return res.status(400).json({ success: false, error: kind === 'pdf' ? 'Upload a PDF or paste a link' : 'Paste the video link' });
    }
    // An uploaded video: work out its length and (if no thumbnail was given) a thumbnail from the video itself.
    let autoDuration = null, autoSec = null;
    if (filePath && kind === 'video') {
      const probe = await probeVideo(url, event.id);
      autoDuration = probe.duration_min; autoSec = probe.duration_sec;
      if (!thumbPath && probe.thumb_path) { thumbPath = probe.thumb_path; thumbUrl = probe.thumb_url; }
    }
    const { count } = await supabase.from('event_materials').select('id', { count: 'exact', head: true }).eq('event_id', event.id);
    const { data, error } = await supabase.from('event_materials').insert({ event_id: event.id, group_name: g.group, kind, title, url, file_path: filePath, file_size: size, thumb_url: thumbUrl, thumb_path: thumbPath, teacher, subject, duration_min: duration || autoDuration, duration_sec: duration ? duration * 60 : autoSec, ...(ct.fields || {}), position: count || 0 }).select('*').single();
    if (error) { await supabase.storage.from(MATERIAL_BUCKET).remove([filePath, thumbPath].filter(Boolean)).catch(() => { }); throw error; }
    res.status(201).json({ success: true, data: { material: staffMaterial(data) } });
  } catch (error) {
    console.error('Event material add error:', error);
    res.status(500).json({ success: false, error: 'Failed to add the material' });
  }
});

/** PUT /api/events/:id/materials/:mid — change { title, group, url (links only), position }. */
router.put('/:id/materials/:mid', async (req, res) => {
  try {
    const event = await ownedEvent(req, res);
    if (!event) return;
    if (!UUID_REGEX.test(req.params.mid)) return res.status(404).json({ success: false, error: 'Material not found' });
    const { data: cur } = await supabase.from('event_materials').select('*').eq('id', req.params.mid).eq('event_id', event.id).maybeSingle();
    if (!cur) return res.status(404).json({ success: false, error: 'Material not found' });
    const b = req.body || {}, f = {};
    const ct = classTime(b);
    if (ct.error) return res.status(400).json({ success: false, error: ct.error });
    Object.assign(f, ct.fields || {});
    if (b.subject !== undefined) f.subject = str(b.subject, 60) || null;
    if (b.teacher !== undefined) f.teacher = str(b.teacher, 80) || null;
    // Only a changed length counts (the edit form sends the old one back untouched, which must not round the exact seconds).
    if (b.duration_min !== undefined && (Number(b.duration_min) || 0) !== (cur.duration_min || 0)) { const d = cleanDuration(b.duration_min); if (d === false) return res.status(400).json({ success: false, error: 'Length must be a number of minutes' }); f.duration_min = d; f.duration_sec = d ? d * 60 : null; }
    let oldThumb = null;
    if (b.thumb_path !== undefined) {
      if (b.thumb_path) {
        const own = `event-materials/${event.id}/`;
        if (typeof b.thumb_path !== 'string' || !b.thumb_path.startsWith(own) || b.thumb_path.includes('..') || !UPLOAD_TYPES.thumb.exts.includes(b.thumb_path.split('.').pop().toLowerCase())) return res.status(400).json({ success: false, error: 'Bad thumbnail' });
        f.thumb_path = b.thumb_path; f.thumb_url = supabase.storage.from(MATERIAL_BUCKET).getPublicUrl(b.thumb_path).data.publicUrl;
      } else { f.thumb_path = null; f.thumb_url = null; }
      oldThumb = cur.thumb_path;
    }
    if (b.title !== undefined) { f.title = str(b.title, 160); if (!f.title) return res.status(400).json({ success: false, error: 'Give it a title' }); }
    if (b.group !== undefined) { const g = materialGroup(event, b.group); if (g.error) return res.status(400).json({ success: false, error: g.error }); f.group_name = g.group; }
    if (b.url !== undefined && !cur.file_path) { const u = cleanUrl(b.url); if (!u) return res.status(400).json({ success: false, error: 'Paste a valid link' }); f.url = u; }
    if (b.position !== undefined && Number.isInteger(Number(b.position))) f.position = Number(b.position);
    let oldFile = null;
    if (b.file_path) {
      const own = `event-materials/${event.id}/`;
      if (cur.kind !== 'video' || typeof b.file_path !== 'string' || !b.file_path.startsWith(own) || b.file_path.includes('..') || !UPLOAD_TYPES.video.exts.includes(b.file_path.split('.').pop().toLowerCase())) return res.status(400).json({ success: false, error: 'Bad video upload' });
      f.file_path = b.file_path;
      f.url = supabase.storage.from(MATERIAL_BUCKET).getPublicUrl(b.file_path).data.publicUrl;
      f.file_size = Number.isFinite(Number(b.file_size)) ? Math.min(Math.round(Number(b.file_size)), 2147483647) : null;
      oldFile = cur.file_path;
      const probe = await probeVideo(f.url, event.id);
      f.duration_min = probe.duration_min; f.duration_sec = probe.duration_sec;
      if (b.thumb_path === undefined && probe.thumb_path) { f.thumb_path = probe.thumb_path; f.thumb_url = probe.thumb_url; oldThumb = cur.thumb_path; }
    }
    if (!Object.keys(f).length) return res.json({ success: true, data: { material: staffMaterial(cur) } });
    const { data, error } = await supabase.from('event_materials').update(f).eq('id', cur.id).select('*').single();
    if (error) throw error;
    const stale = [oldThumb && oldThumb !== f.thumb_path ? oldThumb : null, oldFile].filter(Boolean);
    if (stale.length) await supabase.storage.from(MATERIAL_BUCKET).remove(stale).catch(() => { });
    res.json({ success: true, data: { material: staffMaterial(data) } });
  } catch (error) {
    console.error('Event material update error:', error);
    res.status(500).json({ success: false, error: 'Failed to update the material' });
  }
});

/** DELETE /api/events/:id/materials/:mid — also removes an uploaded PDF from storage. */
router.delete('/:id/materials/:mid', async (req, res) => {
  try {
    const event = await ownedEvent(req, res);
    if (!event) return;
    if (!UUID_REGEX.test(req.params.mid)) return res.status(404).json({ success: false, error: 'Material not found' });
    const { data: cur } = await supabase.from('event_materials').select('id, file_path, thumb_path').eq('id', req.params.mid).eq('event_id', event.id).maybeSingle();
    if (!cur) return res.status(404).json({ success: false, error: 'Material not found' });
    const { error } = await supabase.from('event_materials').delete().eq('id', cur.id);
    if (error) throw error;
    const gone = [cur.file_path, cur.thumb_path].filter(Boolean);
    if (gone.length) await supabase.storage.from(MATERIAL_BUCKET).remove(gone).catch(() => { });
    res.json({ success: true });
  } catch (error) {
    console.error('Event material delete error:', error);
    res.status(500).json({ success: false, error: 'Failed to delete the material' });
  }
});


/**
 * POST /api/events/:id/sessions
 *   { title?, date, start_time, end_time, trainer?, group?, kind?: class|break|milestone, repeat_weekly?, end_date? }
 * - group: one of the event's groups; empty = every group.
 * - kind 'break' = a no-class day; with end_date it covers every day from date to end_date (a break needs no times).
 * - kind 'milestone' = something for every group (e.g. the online round).
 * - repeat_weekly adds one session a week from `date` until the event ends.
 * Overlaps are refused only when they hit the same group (or everyone), or the same trainer.
 */
router.post('/:id/sessions', async (req, res) => {
  try {
    const event = await ownedEvent(req, res);
    if (!event) return;
    const b = req.body || {};
    const kind = ['class', 'break', 'milestone'].includes(b.kind) ? b.kind : 'class';
    const date = cleanDate(b.date);
    if (!date) return res.status(400).json({ success: false, error: 'Pick a date' });
    const lastDate = kind === 'break' && b.end_date ? cleanDate(b.end_date) : date;
    if (!lastDate || lastDate < date) return res.status(400).json({ success: false, error: 'The last day must be on or after the first day' });
    if (date < event.start_date || lastDate > event.end_date) return res.status(400).json({ success: false, error: `Pick dates between ${event.start_date} and ${event.end_date}` });

    const groups = event.groups || [];
    // Who it is for: one or several groups (grades). Empty / all of them = everyone.
    const wanted = kind === 'class' ? [...new Set((Array.isArray(b.groups) ? b.groups : (b.group ? [b.group] : [])).map(x => str(x, 60)).filter(Boolean))] : [];
    if (wanted.some(g => !groups.includes(g))) return res.status(400).json({ success: false, error: 'Choose from the event groups' });
    const targets = !wanted.length || (groups.length && wanted.length === groups.length) ? [null] : wanted;   // null = every group

    let start = b.start_time, end = b.end_time;
    if (kind === 'break') { start = '00:00'; end = '23:59'; }
    if (!TIME_RE.test(start || '') || !TIME_RE.test(end || '')) return res.status(400).json({ success: false, error: 'Times must look like 08:00' });
    if (minutes(start) >= minutes(end)) return res.status(400).json({ success: false, error: 'The session must end after it starts, on the same day' });

    const { count: have } = await supabase.from('event_sessions').select('id', { count: 'exact', head: true }).eq('event_id', event.id);
    const base = str(b.title, 160) || (kind === 'break' ? 'No class' : kind === 'milestone' ? 'Final round' : `Session ${(have || 0) + 1}`);
    let dates = [];
    if (kind === 'break') { for (let d = date; d <= lastDate; d = addDays(d, 1)) dates.push(d); }
    else { dates = [date]; if (b.repeat_weekly) for (let d = addDays(date, 7); d <= event.end_date; d = addDays(d, 7)) dates.push(d); }
    if (dates.length > 60) return res.status(400).json({ success: false, error: 'Too many sessions at once' });

    const link = kind === 'break' ? null : cleanUrl(b.meeting_url);
    if (link === false) return res.status(400).json({ success: false, error: 'The meeting link must start with http:// or https://' });
    const trainer = kind === 'class' ? (str(b.trainer, 80) || null) : null;
    if (kind !== 'break') {
      const { data: sameDay } = await supabase.from('event_sessions').select('id, title, session_date, start_time, end_time, trainer, group_name, kind').eq('event_id', event.id).in('session_date', dates);
      for (const group of targets) {
        const clash = (sameDay || []).find(s => s.kind !== 'break'
          && minutes(hhmm(s.start_time)) < minutes(end) && minutes(start) < minutes(hhmm(s.end_time))
          && (!s.group_name || !group || s.group_name === group || (trainer && s.trainer === trainer)));
        if (clash) return res.status(409).json({ success: false, error: `This overlaps “${clash.title}” on ${clash.session_date} (${hhmm(clash.start_time)} – ${hhmm(clash.end_time)}${clash.group_name ? ', ' + clash.group_name : ''}).` });
      }
    }

    const rows = [];
    for (const group of targets) {
      dates.forEach((d, i) => rows.push({ event_id: event.id, title: b.repeat_weekly && dates.length > 1 && kind !== 'break' ? `${base} · week ${i + 1}` : base, session_date: d, start_time: start, end_time: end, trainer, group_name: group, kind, meeting_url: link }));
    }
    if (rows.length > 120) return res.status(400).json({ success: false, error: 'Too many sessions at once' });
    const { data, error } = await supabase.from('event_sessions').insert(rows).select('*');
    if (error) throw error;
    res.status(201).json({ success: true, data: { sessions: data.map(staffSession) } });
  } catch (error) {
    console.error('Event session add error:', error);
    res.status(500).json({ success: false, error: 'Failed to add the session' });
  }
});

/**
 * PUT /api/events/:id/sessions/:sessionId — change a session. Any of:
 *   { title, date, start_time, end_time, trainer, group, meeting_url }
 * (the type — class / day off / everyone — stays as it was). Overlaps are checked like when adding.
 */
router.put('/:id/sessions/:sessionId', async (req, res) => {
  try {
    const event = await ownedEvent(req, res);
    if (!event) return;
    if (!UUID_REGEX.test(req.params.sessionId)) return res.status(404).json({ success: false, error: 'Session not found' });
    const { data: cur } = await supabase.from('event_sessions').select('*').eq('id', req.params.sessionId).eq('event_id', event.id).maybeSingle();
    if (!cur) return res.status(404).json({ success: false, error: 'Session not found' });

    const b = req.body || {};
    const kind = cur.kind || 'class';
    const f = {};
    if (b.title !== undefined) { const t = str(b.title, 160); if (!t) return res.status(400).json({ success: false, error: 'Give it a name' }); f.title = t; }
    if (b.date !== undefined) {
      const d = cleanDate(b.date);
      if (!d) return res.status(400).json({ success: false, error: 'Pick a date' });
      if (d < event.start_date || d > event.end_date) return res.status(400).json({ success: false, error: `Pick a date between ${event.start_date} and ${event.end_date}` });
      f.session_date = d;
    }
    if (kind !== 'break') {
      if (b.start_time !== undefined) { if (!TIME_RE.test(b.start_time || '')) return res.status(400).json({ success: false, error: 'Times must look like 08:00' }); f.start_time = b.start_time; }
      if (b.end_time !== undefined) { if (!TIME_RE.test(b.end_time || '')) return res.status(400).json({ success: false, error: 'Times must look like 08:00' }); f.end_time = b.end_time; }
      if (b.meeting_url !== undefined) { const l = cleanUrl(b.meeting_url); if (l === false) return res.status(400).json({ success: false, error: 'The meeting link must start with http:// or https://' }); f.meeting_url = l; }
    }
    if (kind === 'class') {
      if (b.trainer !== undefined) f.trainer = str(b.trainer, 80) || null;
      if (b.group !== undefined) {
        const g = str(b.group, 60) || null;
        if (g && !(event.groups || []).includes(g)) return res.status(400).json({ success: false, error: 'Choose one of the event groups' });
        f.group_name = g;
      }
    }

    const next = { ...cur, ...f };
    if (kind !== 'break') {
      const st = hhmm(next.start_time), en = hhmm(next.end_time);
      if (minutes(st) >= minutes(en)) return res.status(400).json({ success: false, error: 'The session must end after it starts, on the same day' });
      const { data: sameDay } = await supabase.from('event_sessions').select('id, title, session_date, start_time, end_time, trainer, group_name, kind').eq('event_id', event.id).eq('session_date', next.session_date);
      const clash = (sameDay || []).find(x => x.id !== cur.id && x.kind !== 'break'
        && minutes(hhmm(x.start_time)) < minutes(en) && minutes(st) < minutes(hhmm(x.end_time))
        && (!x.group_name || !next.group_name || x.group_name === next.group_name || (next.trainer && x.trainer === next.trainer)));
      if (clash) return res.status(409).json({ success: false, error: `This overlaps “${clash.title}” on ${clash.session_date} (${hhmm(clash.start_time)} – ${hhmm(clash.end_time)}${clash.group_name ? ', ' + clash.group_name : ''}).` });
    }
    if (!Object.keys(f).length) return res.json({ success: true, data: { session: staffSession(cur) } });
    const { data, error } = await supabase.from('event_sessions').update(f).eq('id', cur.id).select('*').maybeSingle();
    if (error) throw error;
    res.json({ success: true, data: { session: staffSession(data) } });
  } catch (error) {
    console.error('Event session update error:', error);
    res.status(500).json({ success: false, error: 'Failed to save the session' });
  }
});

/** DELETE /api/events/:id/sessions/:sessionId */
router.delete('/:id/sessions/:sessionId', async (req, res) => {
  try {
    const event = await ownedEvent(req, res);
    if (!event) return;
    if (!UUID_REGEX.test(req.params.sessionId)) return res.status(404).json({ success: false, error: 'Session not found' });
    const { error } = await supabase.from('event_sessions').delete().eq('id', req.params.sessionId).eq('event_id', event.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Failed to delete the session' });
  }
});

/**
 * POST /api/events/:id/registrations/:rid/(approve|decline)
 * Approving tells the student when they have a Romduol account with that phone
 * (Telegram if linked, else an app notification). Anyone else checks the status
 * on the sign-up page.
 */
async function decide(req, res, status) {
  try {
    const event = await ownedEvent(req, res);
    if (!event) return;
    if (!UUID_REGEX.test(req.params.rid)) return res.status(404).json({ success: false, error: 'Registration not found' });
    if (status === 'approved' && event.capacity) {
      const { count } = await supabase.from('event_registrations').select('id', { count: 'exact', head: true }).eq('event_id', event.id).eq('status', 'approved');
      if ((count || 0) >= event.capacity) return res.status(409).json({ success: false, error: 'The event is full. Raise the capacity first.' });
    }
    const { data: reg, error } = await supabase.from('event_registrations')
      .update({ status, decided_at: new Date().toISOString() }).eq('id', req.params.rid).eq('event_id', event.id).select('id, name, status, user_id').maybeSingle();
    if (error) throw error;
    if (!reg) return res.status(404).json({ success: false, error: 'Registration not found' });

    let notified = false;
    if (status === 'approved' && reg.user_id) {
      const body = `You are confirmed for “${event.title}”, ${event.start_date} – ${event.end_date}.`;
      try {
        const reachable = await tg.reachableStudents([reg.user_id]);
        const sent = reachable.length ? await tg.sendToStudents(reachable, () => ({ text: `✅ ${tg.escapeHtml(body)}` })) : [];
        if (!sent.length) await createNotifications([{ user_id: reg.user_id, type: 'event_confirmed', title: '✅ You are registered', body, data: { event_id: event.id }, kind: 'class' }]);
        notified = true;
      } catch (e) { console.warn('event confirmation notice failed:', e.message); }
    }
    res.json({ success: true, data: { status: reg.status, notified } });
  } catch (error) {
    console.error('Event decide error:', error);
    res.status(500).json({ success: false, error: 'Failed to save' });
  }
}
router.post('/:id/registrations/:rid/approve', (req, res) => decide(req, res, 'approved'));
router.post('/:id/registrations/:rid/decline', (req, res) => decide(req, res, 'declined'));

/** DELETE /api/events/:id/registrations/:rid — remove a sign-up (the person can sign up again). */
router.delete('/:id/registrations/:rid', async (req, res) => {
  try {
    const event = await ownedEvent(req, res);
    if (!event) return;
    if (!UUID_REGEX.test(req.params.rid)) return res.status(404).json({ success: false, error: 'Registration not found' });
    const { data, error } = await supabase.from('event_registrations').delete().eq('id', req.params.rid).eq('event_id', event.id).select('id');
    if (error) throw error;
    if (!data || !data.length) return res.status(404).json({ success: false, error: 'Registration not found' });
    res.json({ success: true });
  } catch (error) {
    console.error('Event registration delete error:', error);
    res.status(500).json({ success: false, error: 'Failed to remove the sign-up' });
  }
});

/** GET /api/events/:id/registrations/export -> CSV (Excel opens it) */
router.get('/:id/registrations/export', async (req, res) => {
  try {
    const event = await ownedEvent(req, res);
    if (!event) return;
    const { data: regs } = await supabase.from('event_registrations').select('name, phone, telegram, grade, province, group_name, status, created_at').eq('event_id', event.id).order('created_at');
    const cell = (v) => { const s = String(v == null ? '' : v); const safe = /^[=+\-@\t\r]/.test(s) ? "'" + s : s; return `"${safe.replace(/"/g, '""')}"`; };
    const lines = [['Name', 'Phone', 'Telegram', 'Grade', 'Group', 'Province', 'Status', 'Registered at'].map(cell).join(',')]
      .concat((regs || []).map(r => [r.name, r.phone, r.telegram, r.grade, r.group_name, r.province, r.status, r.created_at].map(cell).join(',')));
    const name = event.title.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'event';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}-registrations.csv"`);
    res.send('﻿' + lines.join('\r\n'));   // BOM so Excel reads Khmer
  } catch (error) {
    res.status(500).json({ success: false, error: 'Failed to export' });
  }
});

module.exports = router;
