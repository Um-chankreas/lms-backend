const cfgDefault = require('./followUpConfig');
const { evaluateStudent, urgency, PRIORITY } = require('./followUpRules');

// Everything about one student that the Follow-up list needs, from already-loaded rows. Pure.

const DAY = 86400000;
const toMs = (v) => { if (v == null || v === '') return null; if (typeof v === 'number') return v; const ms = Date.parse(/(?:[zZ]|[+-]\d\d(?::?\d\d)?)$/.test(String(v)) || String(v).length <= 10 ? v : `${v}Z`); return Number.isNaN(ms) ? null : ms; };
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
const OUTREACH = new Set(['message', 'done', 'praise']);

/**
 * student: { id, name, avatar_url, phone, created_at, has_telegram }
 * subjects: [{ course_id, title, m }]   onboarding: row|null   logs: newest first   activeDays: number
 */
function buildEntry({ student, subjects, onboarding, logs, activeDays }, now = Date.now(), cfg = cfgDefault) {
  const ob = onboarding || { joined_at: student.created_at };
  const ev = evaluateStudent({ joined_at: ob.joined_at || student.created_at, onboarding: ob, subjects }, now, cfg);
  const mine = logs || [];
  const outreach = mine.filter(l => OUTREACH.has(l.kind));
  const lastOut = outreach[0] || null;
  const lastReason = (mine.find(l => l.reason && l.reason !== 'checked_in') || mine.find(l => l.reason) || {}).reason || null;

  // "Followed up" lasts a week. It ends sooner when a more urgent case than the one saved shows up.
  const lastDone = mine.find(l => l.kind === 'done' || l.kind === 'reopen');
  let followed = false;
  if (!ev.is_new && lastDone && lastDone.kind === 'done' && now - toMs(lastDone.created_at) < cfg.followedUpReturnDays * DAY) {
    const saved = PRIORITY[lastDone.case_code] || 0;
    const now_ = ev.main ? PRIORITY[ev.main.code] || 0 : 0;
    followed = now_ <= saved;
  }

  // Nobody to message: no phone, no linked bot and no Telegram contact the teacher may open. They get their own block.
  const unreachable = !student.phone && !student.has_telegram && !student.can_open_telegram;
  const needs = !ev.is_new && ev.cases.length > 0 && !followed && !unreachable;
  const lastOutMs = lastOut ? toMs(lastOut.created_at) : null;
  let nextAction = 'view';
  if (ev.is_new) {
    if (ev.new_case && (lastOutMs == null || now - lastOutMs >= cfg.welcomeCheckInDays * DAY)) nextAction = 'check_in';
    else if (!lastOut) nextAction = 'send_welcome';
  } else if (needs) nextAction = 'follow_up';
  else if (ev.doing_well && (lastOutMs == null || now - lastOutMs >= cfg.praiseEveryDays * DAY)) nextAction = 'send_praise';

  const steps = ev.steps;
  const nextStep = steps ? steps.find(s => s.state !== 'done') || null : null;
  return {
    student_id: student.id,
    name: student.name || '',
    avatar_url: student.avatar_url || null,
    phone: student.phone || null,
    has_telegram: !!student.has_telegram,
    can_open_telegram: !!student.can_open_telegram,
    unreachable,
    joined_at: ob.joined_at || student.created_at || null,
    is_new: ev.is_new, day: ev.day,
    steps, steps_done: steps ? steps.filter(s => s.state === 'done').length : 0, next_step: nextStep ? nextStep.key : null,
    new_case: ev.new_case, new_reasons: ev.new_reasons,
    subjects: ev.subjects.map((s, i) => ({ ...s, m: subjects[i].m })),
    cases: ev.cases, main: ev.main, extra: ev.extra, doing_well: ev.doing_well,
    followed, needs,
    active_days: activeDays || 0,
    contact: { count: outreach.length, last_at: lastOut ? iso(lastOutMs) : null, last_reason: lastReason },
    next_action: nextAction,
    urgency: ev.is_new ? (ev.new_case ? 50 : 0) : urgency(ev),
  };
}

/** 'active' (used the app in the last idleDays days) | 'idle' (longer ago) | 'never' (no activity on record). */
function activityOf(e, now = Date.now(), cfg = cfgDefault) {
  if (!e.last_active) return 'never';
  return now - toMs(e.last_active) < cfg.idleDays * DAY ? 'active' : 'idle';
}

/** Does the entry satisfy the filters? A case (from the case cards) only lists students who need follow-up for it. */
function matchesFilters(e, f) {
  if (f.case && !(e.needs && e.cases.some(c => c.code === f.case))) return false;
  if (f.subject && !e.subjects.some(s => s.course_id === f.subject)) return false;
  if (f.activity && activityOf(e) !== f.activity) return false;
  if (f.q && !String(e.name).toLowerCase().includes(String(f.q).toLowerCase())) return false;
  return true;
}

// Each comparator gives the order a teacher wants first (dir=desc, the default); dir=asc reverses it.
const byName = (a, b) => a.name.localeCompare(b.name);
const SORTS = {
  urgent: (a, b) => b.urgency - a.urgency,                                                          // most urgent first
  name: byName,                                                                                      // A to Z
  registered: (a, b) => String(b.registered_at || '').localeCompare(String(a.registered_at || '')),  // newest first
  last_active: (a, b) => String(b.last_active || '').localeCompare(String(a.last_active || '')),      // most recent first, never last
};

/** Case-card counts (students who need follow-up, per case; one student can be in several) and activity counts. */
function summarize(entries) {
  const cases = { '4': 0, '1': 0, '2': 0, '3': 0 };
  entries.filter(e => e.needs).forEach(e => { new Set(e.cases.map(c => c.code)).forEach(c => { cases[c] += 1; }); });
  const activity = { all: entries.length, active: 0, idle: 0, never: 0 };
  entries.forEach(e => { activity[activityOf(e)] += 1; });
  return { cases, activity };
}

function page(entries, { filters = {}, sort = 'urgent', dir = 'desc', pageNo = 1, size = cfgDefault.pageSize } = {}) {
  const cmp = SORTS[sort] || SORTS.urgent;
  const sign = dir === 'asc' ? -1 : 1;
  const list = entries.filter(e => matchesFilters(e, filters)).sort((a, b) => sign * cmp(a, b) || byName(a, b));
  const total = list.length;
  const pages = Math.max(1, Math.ceil(total / size));
  const p = Math.min(Math.max(1, pageNo), pages);
  return { rows: list.slice((p - 1) * size, p * size), total, page: p, pages, size };
}

module.exports = { buildEntry, activityOf, matchesFilters, summarize, page, SORTS };
