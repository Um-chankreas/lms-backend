const supabase = require('../config/supabase');
const { awardXp } = require('./xp');

// Flat bonus for the first XP-worthy thing a student does each day, while
// their streak is alive. Shown as "+10 Combo XP" on the quiz-complete screen.
const COMBO_XP = 10;
const DAY_MS = 86400000;

// UTC YYYY-MM-DD — matches how quiz_date / daily keys are written elsewhere.
function dayKey(d = new Date()) {
  return new Date(d).toISOString().slice(0, 10);
}

// Consecutive active days ending today (or yesterday, if today isn't done yet).
function computeStreak(daySet, tKey) {
  let cursor = new Date(tKey + 'T00:00:00Z');
  if (!daySet.has(dayKey(cursor))) {
    cursor = new Date(cursor.getTime() - DAY_MS);
    if (!daySet.has(dayKey(cursor))) return 0;
  }
  let streak = 0;
  while (daySet.has(dayKey(cursor))) {
    streak += 1;
    cursor = new Date(cursor.getTime() - DAY_MS);
  }
  return streak;
}

// Mon..Sun of the week containing today (UTC).
function weekDays(daySet, today = new Date()) {
  const tKey = dayKey(today);
  const t = new Date(tKey + 'T00:00:00Z');
  const mondayOffset = (t.getUTCDay() + 6) % 7; // Mon = 0
  const monday = new Date(t.getTime() - mondayOffset * DAY_MS);
  const labels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  return labels.map((weekday, i) => {
    const key = dayKey(new Date(monday.getTime() + i * DAY_MS));
    return { weekday, date: key, active: daySet.has(key), today: key === tKey };
  });
}

async function loadDays(studentId) {
  const since = dayKey(new Date(Date.now() - 60 * DAY_MS));
  const { data } = await supabase
    .from('activity_days')
    .select('day')
    .eq('student_id', studentId)
    .gte('day', since);
  return new Set((data || []).map(r => (typeof r.day === 'string' ? r.day.slice(0, 10) : dayKey(r.day))));
}

// ── Streak freeze ───────────────────────────────────────────────────────
// A student who holds freezes (won from surprise boxes) and missed a day keeps
// the streak: one freeze is spent per missed day, by itself, the next time the
// student comes back. The saved days live in their own table so reports that
// read activity_days still only count days the student really studied.

/**
 * The missed days freezes should cover, oldest first. Empty when nothing was
 * missed, there was no streak worth saving (under 2 days), or there are not
 * enough freezes to reach back to it.
 */
function daysToFreeze(daySet, tKey, freezes) {
  if (!(freezes > 0)) return [];
  const gap = [];
  let cursor = new Date(new Date(tKey + 'T00:00:00Z').getTime() - DAY_MS);
  while (!daySet.has(dayKey(cursor))) {
    gap.unshift(dayKey(cursor));
    if (gap.length > freezes) return [];
    cursor = new Date(cursor.getTime() - DAY_MS);
  }
  if (gap.length === 0) return [];
  return computeStreak(daySet, dayKey(cursor)) >= 2 ? gap : [];
}

async function freezeCount(studentId) {
  const { data } = await supabase
    .from('student_items').select('quantity')
    .eq('student_id', studentId).eq('item', 'streak_freeze').maybeSingle();
  return data?.quantity || 0;
}

/** Days already saved by a freeze. `ready` is false until sql/087 has been run. */
async function loadFrozen(studentId) {
  const since = dayKey(new Date(Date.now() - 60 * DAY_MS));
  const { data, error } = await supabase
    .from('streak_freeze_days').select('day')
    .eq('student_id', studentId).gte('day', since);
  return { ready: !error, days: (data || []).map(r => String(r.day).slice(0, 10)) };
}

/** Spends freezes on the missed days and returns the days saved just now. */
async function spendFreezes(studentId, gap, have) {
  // Take the freezes first, and only if the count is still what we read, so two
  // requests at the same moment can't both spend (or save for free).
  const { data: taken } = await supabase
    .from('student_items').update({ quantity: have - gap.length })
    .eq('student_id', studentId).eq('item', 'streak_freeze').eq('quantity', have)
    .select('quantity');
  if (!taken?.length) return null;
  const { error } = await supabase
    .from('streak_freeze_days')
    .upsert(gap.map(day => ({ student_id: studentId, day })), { onConflict: 'student_id,day' });
  if (error) {
    console.warn('streak_freeze_days upsert failed:', error.message);
    await supabase.from('student_items').update({ quantity: have })
      .eq('student_id', studentId).eq('item', 'streak_freeze').eq('quantity', have - gap.length);
    return [];
  }
  return gap;
}

async function comboAwardedToday(studentId, tKey) {
  const { data } = await supabase
    .from('xp_events')
    .select('id')
    .eq('student_id', studentId)
    .eq('reason', 'streak_combo')
    .gte('created_at', `${tKey}T00:00:00.000Z`)
    .limit(1);
  return (data || []).length > 0;
}

async function summarise(studentId, justAwardedCombo = false) {
  const tKey = dayKey();
  const [daySet, frozen, have] = await Promise.all([loadDays(studentId), loadFrozen(studentId), freezeCount(studentId)]);
  frozen.days.forEach(d => daySet.add(d));
  let left = have;
  let saved = [];
  const gap = frozen.ready ? daysToFreeze(daySet, tKey, have) : [];
  if (gap.length) {
    const spent = await spendFreezes(studentId, gap, have);
    if (spent) { saved = spent; left = have - spent.length; }
    else { // another request got there first: read what it saved
      (await loadFrozen(studentId)).days.forEach(d => daySet.add(d));
      left = await freezeCount(studentId);
    }
    saved.forEach(d => daySet.add(d));
  }
  const comboToday = justAwardedCombo || (await comboAwardedToday(studentId, tKey));
  return {
    current: computeStreak(daySet, tKey),
    week: weekDays(daySet),
    combo_xp: COMBO_XP,
    combo_earned_today: comboToday,
    combo_awarded: justAwardedCombo, // was it granted on THIS request
    freeze_ready: frozen.ready,      // freezes really work on this server
    freezes: left,
    frozen_days: [...new Set([...frozen.days, ...saved])].sort(),
  };
}

/**
 * Mark today as an active day for `studentId` and, once per day, grant the
 * flat combo bonus. Safe to call from any completion path (idempotent).
 * Returns the streak summary for the quiz-complete screen.
 */
async function recordActivity(studentId) {
  const tKey = dayKey();
  const { error } = await supabase
    .from('activity_days')
    .upsert({ student_id: studentId, day: tKey }, { onConflict: 'student_id,day' });
  if (error) console.warn('activity_days upsert failed:', error.message);

  let justAwardedCombo = false;
  if (!(await comboAwardedToday(studentId, tKey))) {
    await awardXp(studentId, COMBO_XP, 'streak_combo');
    justAwardedCombo = true;
  }
  return summarise(studentId, justAwardedCombo);
}

// For endpoints that only display the streak. Its one write is spending a
// freeze on a day that was already missed (see above).
async function getStreakSummary(studentId) {
  return summarise(studentId);
}

module.exports = { recordActivity, getStreakSummary, computeStreak, daysToFreeze, COMBO_XP };
