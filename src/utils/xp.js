const { v4: uuidv4 } = require('uuid');
const supabase = require('../config/supabase');
const { awardGold, GOLD_BY_REASON } = require('./gold');

// Base XP awards. Quiz and assignment awards are computed (see helpers below).
const XP_VALUES = {
  LESSON_COMPLETE: 15,
  UNIT_COMPLETE: 5,
  QUIZ_PASS_MIN: 10,          // a barely-passing quiz
  QUIZ_PASS_MAX: 50,          // a perfect quiz
  DAILY_QUIZ_COMPLETE: 50,    // flat, for finishing the daily practice set
  ASSIGNMENT_ONTIME: 75,
  ASSIGNMENT_LATE: 25,
  LIVE_CLASS_ATTEND: 20,
  PATH_CHEST: 30,

  // Daily Challenge (routes/dailyChallenge.routes.js) — its own XP scale by
  // difficulty, plus bonuses. Distinct from DAILY_QUIZ_COMPLETE above (the
  // older flat daily-practice set).
  DAILY_CHALLENGE_EASY: 25,
  DAILY_CHALLENGE_MEDIUM: 50,
  DAILY_CHALLENGE_HARD: 75,
  DAILY_CHALLENGE_EXPERT: 100,
  DAILY_CHALLENGE_PERFECT_BONUS: 25,   // 100% on the first attempt
  DAILY_CHALLENGE_SPEED_BONUS: 10,     // first attempt finished under 10 minutes
  DAILY_CHALLENGE_RETAKE_IMPROVED: 15, // a retake that beat the best score so far
  DAILY_CHALLENGE_STREAK_7: 50,
  DAILY_CHALLENGE_STREAK_14: 100,
  DAILY_CHALLENGE_STREAK_30: 200,

  // Completing a "Review Mistakes" session (Challenge 2 on the Daily tab) —
  // see POST /api/daily-challenge/review-complete.
  MISTAKE_REVIEW_COMPLETE: 25,
};

// difficulty ('EASY'|'MEDIUM'|'HARD'|'EXPERT') -> its base XP above.
const DAILY_CHALLENGE_XP_BY_DIFFICULTY = {
  EASY: XP_VALUES.DAILY_CHALLENGE_EASY,
  MEDIUM: XP_VALUES.DAILY_CHALLENGE_MEDIUM,
  HARD: XP_VALUES.DAILY_CHALLENGE_HARD,
  EXPERT: XP_VALUES.DAILY_CHALLENGE_EXPERT,
};

/**
 * XP for passing a quiz, scaled 10..50 by the score (0..100). Only ever
 * called when the student actually passed.
 */
function xpForQuizScore(score) {
  const s = Math.max(0, Math.min(100, Number(score) || 0));
  const { QUIZ_PASS_MIN: min, QUIZ_PASS_MAX: max } = XP_VALUES;
  return Math.round(min + (s / 100) * (max - min));
}

// ── Levels ────────────────────────────────────────────────────────────
// Class map v4 curve: going from level L to L+1 costs 60 + 20 * (L - 1) XP
// (level 2 at 60, level 3 at 140, ...), so reaching level n takes
// 10 * (n - 1) * (n + 4) XP in total. Levels 1..50. Levels never go down: XP
// only ever grows, and this curve gives every XP total a level at least as
// high as the old curve (80 + 40 per level) did.
// Kept in sync with the mobile client's lib/gamification.ts.
const MAX_LEVEL = 50;

function totalXpForLevel(level) {
  const n = Math.max(1, Math.floor(level));
  return 10 * (n - 1) * (n + 4);
}

// Flower stages: [first level, key, English, Khmer].
const LEVEL_STAGES = [
  [1, 'seed', 'Seed', 'គ្រាប់ពូជ'],
  [5, 'sprout', 'Sprout', 'ពន្លក'],
  [10, 'young_plant', 'Young plant', 'កូនឈើ'],
  [20, 'bud', 'Bud', 'ផ្កាក្រពុំ'],
  [30, 'bloom', 'Bloom', 'ផ្ការីក'],
  [40, 'golden', 'Golden Romduol', 'រំដួលមាស'],
];

function stageForLevel(level) {
  let idx = 0;
  LEVEL_STAGES.forEach(([from], i) => { if (level >= from) idx = i; });
  const [from, key, title, title_kh] = LEVEL_STAGES[idx];
  const next = LEVEL_STAGES[idx + 1];
  return { index: idx, key, title, title_kh, first_level: from, next_stage_level: next ? next[0] : null };
}

function levelInfo(xp) {
  const total = Math.max(0, xp || 0);
  let level = 1;
  while (level < MAX_LEVEL && total >= totalXpForLevel(level + 1)) level += 1;

  const base = totalXpForLevel(level);
  const next = level >= MAX_LEVEL ? base + 1 : totalXpForLevel(level + 1);
  const span = Math.max(next - base, 1);
  const intoLevel = level >= MAX_LEVEL ? span : total - base;
  const stage = stageForLevel(level);

  return {
    level,
    // `title` is the flower stage name (it used to be one of six rank titles).
    title: stage.title,
    stage: stage.key,
    stage_index: stage.index,
    stage_title_kh: stage.title_kh,
    xp_into_level: intoLevel,
    xp_for_next_level: span,
    xp_to_next_level: level >= MAX_LEVEL ? 0 : Math.max(span - intoLevel, 0),
    xp_total_for_level: base,
    xp_total_for_next_level: next,
    progress: Math.min(Math.max(intoLevel / span, 0), 1),
  };
}

/**
 * Award XP to a student: appends a row to the xp_events ledger (used for
 * time-windowed leaderboards and the per-subject breakdown) and bumps the
 * running users.xp lifetime total.
 *
 * @param {string}  studentId
 * @param {number}  amount
 * @param {string}  reason     short tag: 'lesson_complete' | 'quiz_pass' |
 *                             'daily_quiz' | 'assignment' | 'live_class' | …
 * @param {string?} courseId   course the XP came from, or null for
 *                             course-agnostic XP (daily practice)
 */
async function awardXp(studentId, amount, reason = 'other', courseId = null, extra = {}) {
  if (!amount) return false;

  // `extra` carries the v4 ledger columns (sql/076): { refId, baseXp, multiplier }.
  // With a refId the (student, source, ref) pair is unique, so a replay inserts
  // nothing and returns false — the caller must not count it twice.
  const row = {
    id: uuidv4(),
    student_id: studentId,
    amount,
    reason,
    course_id: courseId || null,
    created_at: new Date()
  };
  if (extra && (extra.refId != null || extra.baseXp != null || extra.multiplier != null)) {
    row.source = reason;
    if (extra.refId != null) row.ref_id = String(extra.refId);
    if (extra.baseXp != null) row.base_xp = extra.baseXp;
    if (extra.multiplier != null) row.multiplier = extra.multiplier;
  }
  const { error: ledgerError } = await supabase.from('xp_events').insert(row);
  if (ledgerError) {
    if (ledgerError.code === '23505') return false; // already awarded
    console.warn('xp_events insert failed:', ledgerError.message);
  }

  const { data: user } = await supabase
    .from('users')
    .select('xp')
    .eq('id', studentId)
    .single();

  const currentXp = user?.xp || 0;

  await supabase
    .from('users')
    .update({ xp: currentXp + amount })
    .eq('id', studentId);

  // Gold rides along with the XP event that earned it (see utils/gold.js).
  await awardGold(studentId, GOLD_BY_REASON[reason] || 0, reason, courseId);
  return true;
}

/**
 * Per-subject XP for a student, from the xp_events ledger: one entry per
 * course they've earned XP in (newest-earned first), plus a `general` bucket
 * for course-agnostic XP (daily practice). Used by the home + profile
 * "subject breakdown" and by a friend's public profile.
 *
 * Returns { total, general, courses: [{ course_id, title, category, icon,
 * color, xp }] }.
 */
async function getXpBreakdown(studentId) {
  const { data: events } = await supabase
    .from('xp_events')
    .select('amount, course_id')
    .eq('student_id', studentId);

  const rows = events || [];
  const total = rows.reduce((s, e) => s + (e.amount || 0), 0);

  const byCourse = new Map();
  let general = 0;
  for (const e of rows) {
    if (!e.course_id) { general += e.amount || 0; continue; }
    byCourse.set(e.course_id, (byCourse.get(e.course_id) || 0) + (e.amount || 0));
  }

  const courseIds = [...byCourse.keys()];
  let courseMeta = [];
  if (courseIds.length > 0) {
    const { data: courses } = await supabase
      .from('courses')
      .select('id, title, category, icon, color')
      .in('id', courseIds);
    courseMeta = courses || [];
  }
  const metaById = Object.fromEntries(courseMeta.map(c => [c.id, c]));

  const courses = courseIds
    .map(id => ({
      course_id: id,
      title: metaById[id]?.title || null,
      category: metaById[id]?.category || null,
      icon: metaById[id]?.icon || null,
      color: metaById[id]?.color || null,
      xp: byCourse.get(id)
    }))
    .sort((a, b) => b.xp - a.xp);

  return { total, general, courses };
}

module.exports = {
  awardXp, XP_VALUES, xpForQuizScore, levelInfo, totalXpForLevel, stageForLevel, LEVEL_STAGES, MAX_LEVEL, getXpBreakdown,
  DAILY_CHALLENGE_XP_BY_DIFFICULTY,
};
