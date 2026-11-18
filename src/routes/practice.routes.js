const express = require('express');
const { v4: uuidv4 } = require('uuid');
const supabase = require('../config/supabase');
const { authenticateToken, optionalAuth, isStudent } = require('../middleware/auth');
const { hasCourseAccess, ensureEnrolled } = require('../utils/access');
const { optionsFor, answersMatch } = require('../utils/quizGrading');
const { awardXp, levelInfo } = require('../utils/xp');
const { recordActivity, getStreakSummary } = require('../utils/streak');
const { evaluateAchievements } = require('../utils/achievements');
const M = require('../utils/mastery');

const router = express.Router();

/**
 * Class map v4 — practice sessions, mastery, chapter boxes. sql/076_map_v4.sql.
 * Every reward is decided here; the phone only shows what it is told.
 *
 *   GET  /api/practice/summary                    XP, level, today / week XP, daily goal, streak
 *   GET  /api/practice/progress?course_id=        chapters -> units with mastery, boxes, items
 *   POST /api/practice/start                      { unit_id, kind?, session_id? } -> 5 questions
 *   POST /api/practice/finish                     { session_id, unit_id?, kind?, question_ids?, answers[] } -> rewards (idempotent)
 *   POST /api/practice/lesson-done                { unit_id, watched_ratio } -> +10 once at >= 80%
 *   POST /api/practice/rewards/:chapterId/open    open a surprise box
 *   POST /api/practice/items/double-xp/use        start 15 minutes of double XP
 *
 * There is no database transaction here (supabase-js has none). Instead:
 *  - the session row is the lock: a finished session returns its stored result;
 *  - every XP row carries a unique (student, source, ref) key, so a retry of a
 *    half-finished request can't pay anything twice.
 */

const DAILY_GOAL_XP = 30;
const DAILY_GOAL_BONUS = 10;
const LESSON_XP = 10;
const UNIT_COMPLETE_XP = 20;
const STREAK_BONUS = { 7: 50, 30: 150 };
const LESSON_WATCH_RATIO = 0.8;
const DOUBLE_XP_MINUTES = 15;
const PROCESSING_STALE_MS = 2 * 60 * 1000;

const QUESTION_FIELDS = 'id, quiz_id, question, options, correct_answer, explanation, question_type, difficulty';

// ── helpers ─────────────────────────────────────────────────────────────

/** unit -> { unit, chapter (lessons row), course }; sends the error response and returns null if the student can't use it. */
async function loadUnitForStudent(req, res, unitId) {
  const { data: unit } = await supabase
    .from('lesson_units')
    .select('id, title, lesson_id, order_number, lessons(id, title, course_id, courses(id, is_free, teacher_id))')
    .eq('id', unitId)
    .maybeSingle();
  if (!unit) { res.status(404).json({ success: false, error: 'Unit not found' }); return null; }
  const chapter = unit.lessons;
  const course = chapter?.courses;
  if (!chapter || !course) { res.status(404).json({ success: false, error: 'Unit not found' }); return null; }
  await ensureEnrolled({ supabase, course, user: req.user });
  if (!(await hasCourseAccess({ supabase, course, user: req.user }))) {
    res.status(403).json({ success: false, error: 'Enroll in this course first' });
    return null;
  }
  return { unit, chapter, course };
}

/** A unit's question bank = the questions of every quiz attached to it. */
async function unitBank(unitId) {
  const { data: quizzes } = await supabase.from('quizzes').select('id').eq('unit_id', unitId);
  const quizIds = (quizzes || []).map(q => q.id);
  if (quizIds.length === 0) return [];
  const { data } = await supabase.from('quiz_questions').select(QUESTION_FIELDS).in('quiz_id', quizIds);
  // quiz_questions.options is stored as a JSON string.
  return (data || []).map(q => {
    let options = q.options;
    if (typeof options === 'string') { try { options = JSON.parse(options); } catch { options = []; } }
    return { ...q, options: Array.isArray(options) ? options : [] };
  });
}

async function loadProgress(studentId, unitId) {
  const { data } = await supabase.from('unit_progress').select('*').eq('student_id', studentId).eq('unit_id', unitId).maybeSingle();
  return data ? { ...M.emptyProgress(), ...data } : M.emptyProgress();
}

async function saveProgress(studentId, ctx, p) {
  const row = {
    student_id: studentId,
    unit_id: ctx.unit.id,
    chapter_id: ctx.chapter.id,
    course_id: ctx.course.id,
    lesson_done_at: p.lesson_done_at || null,
    mastery_step: p.mastery_step,
    mastery_points: p.mastery_points,
    good_sessions: p.good_sessions,
    good_days: p.good_days,
    good_day_keys: p.good_day_keys,
    jumped: !!p.jumped,
    proficient_at: p.proficient_at || null,
    review_stage: p.review_stage,
    review_due_at: p.review_due_at || null,
    completed_at: p.completed_at || null,
    updated_at: new Date().toISOString(),
  };
  const { error } = await supabase.from('unit_progress').upsert(row, { onConflict: 'student_id,unit_id' });
  if (error) throw error;
}

const dayXp = async (studentId, since, reasons) => {
  let q = supabase.from('xp_events').select('amount').eq('student_id', studentId).gte('created_at', since.toISOString());
  if (reasons) q = q.in('reason', reasons);
  const { data } = await q;
  return (data || []).reduce((s, r) => s + (r.amount || 0), 0);
};

async function currentXp(studentId) {
  const { data } = await supabase.from('users').select('xp, double_xp_until').eq('id', studentId).maybeSingle();
  return { xp: data?.xp || 0, doubleUntil: data?.double_xp_until ? new Date(data.double_xp_until) : null };
}

/**
 * After a unit's lesson or mastery changed: if it is now complete, pay the
 * once-only +20 and, when every unit of the chapter is complete, unlock the
 * chapter's box (contents drawn now and saved). Returns what happened.
 */
async function settleUnit(studentId, ctx, p, now) {
  const out = { unit_completed: false, unit_xp: 0, reward_unlocked: false };
  if (!M.isUnitComplete(p)) return { progress: p, ...out };

  if (!p.completed_at) {
    p = { ...p, completed_at: now.toISOString() };
    out.unit_completed = true;
  }
  // ref = unit id: pays once ever, whichever request gets here first.
  if (await awardXp(studentId, UNIT_COMPLETE_XP, 'unit_complete', ctx.course.id, { refId: ctx.unit.id, baseXp: UNIT_COMPLETE_XP, multiplier: 1 })) {
    out.unit_xp = UNIT_COMPLETE_XP;
  }
  await saveProgress(studentId, ctx, p);
  out.reward_unlocked = await unlockChapterBoxIfDone(studentId, ctx.chapter.id);
  return { progress: p, ...out };
}

async function unlockChapterBoxIfDone(studentId, chapterId) {
  const { data: units } = await supabase.from('lesson_units').select('id').eq('lesson_id', chapterId);
  const ids = (units || []).map(u => u.id);
  if (ids.length === 0) return false;
  const { data: rows } = await supabase.from('unit_progress').select('unit_id, completed_at').eq('student_id', studentId).in('unit_id', ids);
  const done = new Set((rows || []).filter(r => r.completed_at).map(r => r.unit_id));
  if (!ids.every(id => done.has(id))) return false;
  // The primary key (student, chapter) makes this a once-only draw.
  const { error } = await supabase.from('chapter_rewards').insert({ student_id: studentId, chapter_id: chapterId, contents: M.pickBoxContents() });
  return !error;
}

/** Bonuses that depend on the day's total: the 30 XP goal, and 7 / 30 day streak payouts. */
async function dailyBonuses(studentId, now) {
  const out = { daily_goal_xp: 0, streak_bonus_xp: 0, streak: null };
  const today = M.khDayKey(now);
  const earnedToday = await dayXp(studentId, M.khDayStart(now));
  if (earnedToday >= DAILY_GOAL_XP) {
    if (await awardXp(studentId, DAILY_GOAL_BONUS, 'daily_goal', null, { refId: today, baseXp: DAILY_GOAL_BONUS, multiplier: 1 })) {
      out.daily_goal_xp = DAILY_GOAL_BONUS;
    }
  }
  const streak = await recordActivity(studentId).catch(() => null);
  out.streak = streak;
  const bonus = streak && STREAK_BONUS[streak.current];
  if (bonus) {
    // ref = the day this streak started: the same streak can't pay twice.
    const startedOn = M.khDayKey(new Date(now.getTime() - (streak.current - 1) * 86400000));
    if (await awardXp(studentId, bonus, `streak_${streak.current}`, null, { refId: startedOn, baseXp: bonus, multiplier: 1 })) {
      out.streak_bonus_xp = bonus;
    }
  }
  return out;
}

const stepInfo = (p) => ({ step: p.mastery_step, name: M.STEP_NAMES[p.mastery_step], points: p.mastery_points });

// ── GET /summary ────────────────────────────────────────────────────────
router.get('/summary', authenticateToken, isStudent, async (req, res) => {
  try {
    const studentId = req.user.userId;
    const now = new Date();
    const [{ xp, doubleUntil }, today, week, streak] = await Promise.all([
      currentXp(studentId),
      dayXp(studentId, M.khDayStart(now)),
      dayXp(studentId, M.khWeekStart(now)),
      getStreakSummary(studentId),
    ]);
    res.json({
      success: true,
      data: {
        total_xp: xp,
        level: levelInfo(xp),
        xp_today: today,
        weekly_xp: week,
        daily_goal: { target: DAILY_GOAL_XP, done: today >= DAILY_GOAL_XP, bonus: DAILY_GOAL_BONUS },
        streak,
        double_xp_until: doubleUntil && doubleUntil > now ? doubleUntil.toISOString() : null,
      },
    });
  } catch (e) {
    console.error('practice summary failed:', e);
    res.status(500).json({ success: false, error: 'Failed to load summary' });
  }
});

// ── GET /progress ───────────────────────────────────────────────────────
router.get('/progress', optionalAuth, async (req, res) => {
  try {
    // Guests (and teachers previewing) get the same map with nothing done yet.
    const studentId = req.user?.role === 'student' ? req.user.userId : null;
    const courseId = String(req.query.course_id || '');
    if (!courseId) return res.status(400).json({ success: false, error: 'course_id is required' });
    const now = new Date();

    const { data: course } = await supabase.from('courses').select('id, is_free, teacher_id').eq('id', courseId).maybeSingle();
    if (!course) return res.status(404).json({ success: false, error: 'Course not found' });
    if (studentId) await ensureEnrolled({ supabase, course, user: req.user });
    const hasAccess = await hasCourseAccess({ supabase, course, user: req.user });

    const { data: chapters } = await supabase
      .from('lessons').select('id, title, order_number').eq('course_id', courseId)
      .order('order_number', { ascending: true }).order('created_at', { ascending: true });
    const chapterIds = (chapters || []).map(c => c.id);
    const { data: units } = chapterIds.length
      ? await supabase.from('lesson_units').select('id, lesson_id, title, order_number').in('lesson_id', chapterIds).order('order_number', { ascending: true })
      : { data: [] };
    const unitIds = (units || []).map(u => u.id);

    const [{ data: progRows }, { data: bankRows }, { data: rewardsRaw }, { data: items }] = await Promise.all([
      studentId && unitIds.length ? supabase.from('unit_progress').select('*').eq('student_id', studentId).in('unit_id', unitIds) : { data: [] },
      unitIds.length ? supabase.from('quizzes').select('id, unit_id').in('unit_id', unitIds) : { data: [] },
      studentId && chapterIds.length ? supabase.from('chapter_rewards').select('*').eq('student_id', studentId).in('chapter_id', chapterIds) : { data: [] },
      studentId ? supabase.from('student_items').select('item, quantity').eq('student_id', studentId) : { data: [] },
    ]);

    const quizByUnit = new Map();
    for (const r of bankRows || []) if (!quizByUnit.has(r.unit_id)) quizByUnit.set(r.unit_id, r.id);
    const hasPractice = new Set(quizByUnit.keys());
    const rewards = [...(rewardsRaw || [])];
    const progByUnit = new Map();
    for (const row of progRows || []) {
      // A missed review costs a step — settled lazily, whenever the map is read.
      let p = { ...M.emptyProgress(), ...row };
      const decayed = M.applyDecay(p, now);
      if (decayed.changed) {
        p = decayed.progress;
        await supabase.from('unit_progress').update({
          mastery_step: p.mastery_step, mastery_points: p.mastery_points, good_sessions: p.good_sessions,
          good_days: p.good_days, good_day_keys: p.good_day_keys, proficient_at: p.proficient_at,
          review_stage: p.review_stage, review_due_at: p.review_due_at, updated_at: now.toISOString(),
        }).eq('student_id', studentId).eq('unit_id', row.unit_id);
      }
      progByUnit.set(row.unit_id, p);
    }
    // Progress made before the map existed counts too: import it into unit_progress (no XP —
    // it was paid when it happened). The old path treated a unit as done when it was read OR its
    // practice quiz was passed, and a finished chapter (lesson_completions) as everything done,
    // so the map does the same:
    //   read / quiz passed / chapter finished  -> lesson done
    //   practice passed / chapter finished     -> Familiar
    //   a unit with no practice at all         -> Familiar as soon as its lesson is done
    // Without this a student who finished things the old way would find units still locked.
    if (studentId && unitIds.length) {
      const [{ data: reads }, { data: quizRows }, { data: chapterDone }] = await Promise.all([
        supabase.from('unit_completions').select('unit_id, completed_at').eq('student_id', studentId).in('unit_id', unitIds),
        supabase.from('quizzes').select('id, unit_id').in('unit_id', unitIds),
        supabase.from('lesson_completions').select('lesson_id, completed_at').eq('student_id', studentId).in('lesson_id', chapterIds),
      ]);
      const quizIds = (quizRows || []).map(q => q.id);
      const { data: passedSubs } = quizIds.length
        ? await supabase.from('quiz_submissions').select('quiz_id').eq('student_id', studentId).eq('passed', true).in('quiz_id', quizIds)
        : { data: [] };
      const passedQuiz = new Set((passedSubs || []).map(r => r.quiz_id));
      const readAt = new Map((reads || []).map(r => [r.unit_id, r.completed_at]));
      const unitPassed = new Set((quizRows || []).filter(q => passedQuiz.has(q.id)).map(q => q.unit_id));
      const unitHasQuiz = new Set((quizRows || []).map(q => q.unit_id));
      const chapterFinished = new Map((chapterDone || []).map(r => [r.lesson_id, r.completed_at]));
      const touched = new Set();
      for (const u of units || []) {
        let p = progByUnit.get(u.id) || M.emptyProgress();
        const before = `${p.lesson_done_at}|${p.mastery_step}`;
        const finished = chapterFinished.has(u.lesson_id);
        if (!p.lesson_done_at && (readAt.has(u.id) || unitPassed.has(u.id) || finished)) {
          const when = readAt.get(u.id) || chapterFinished.get(u.lesson_id) || new Date().toISOString();
          p = { ...p, lesson_done_at: new Date(when).toISOString() };
        }
        if (p.mastery_step < M.STEP.FAMILIAR && (unitPassed.has(u.id) || finished || (p.lesson_done_at && !unitHasQuiz.has(u.id)))) {
          p = { ...p, mastery_step: M.STEP.FAMILIAR, mastery_points: 50 };
        }
        if (`${p.lesson_done_at}|${p.mastery_step}` === before) continue;
        if (!p.completed_at && M.isUnitComplete(p)) p = { ...p, completed_at: new Date().toISOString() };
        await saveProgress(studentId, { unit: u, chapter: { id: u.lesson_id }, course: { id: courseId } }, p);
        progByUnit.set(u.id, p);
        touched.add(u.lesson_id);
      }
      for (const chapterId of touched) {
        if (await unlockChapterBoxIfDone(studentId, chapterId)) {
          const { data: r } = await supabase.from('chapter_rewards').select('*').eq('student_id', studentId).eq('chapter_id', chapterId).maybeSingle();
          if (r) rewards.push(r);
        }
      }
    }
    const rewardByChapter = new Map((rewards || []).map(r => [r.chapter_id, r]));

    const allUnitProgress = [];
    const out = (chapters || []).map((c, ci) => {
      const cu = (units || []).filter(u => u.lesson_id === c.id);
      const unitsOut = cu.map(u => {
        const p = progByUnit.get(u.id) || M.emptyProgress();
        allUnitProgress.push(p);
        return {
          id: u.id, title: u.title, order: u.order_number,
          lesson_done: !!p.lesson_done_at, jumped: !!p.jumped, completed: !!p.completed_at,
          has_practice: hasPractice.has(u.id),
          quiz_id: quizByUnit.get(u.id) || null,
          mastery: stepInfo(p),
          good_sessions: p.good_sessions, good_days: p.good_days,
          review_due_at: p.review_due_at || null,
          review_due: !!(p.review_due_at && new Date(p.review_due_at) <= now),
        };
      });
      const r = rewardByChapter.get(c.id);
      return {
        id: c.id, title: c.title, order: ci + 1,
        mastery_percent: M.masteryPercent(cu.map(u => progByUnit.get(u.id) || M.emptyProgress())),
        units: unitsOut,
        reward: r
          ? { state: r.opened_at ? 'opened' : 'ready', contents: r.contents, opened_at: r.opened_at }
          : { state: 'locked', units_left: unitsOut.filter(u => !u.completed).length },
      };
    });

    res.json({
      success: true,
      data: {
        course_id: courseId,
        has_access: hasAccess,
        guest: !studentId,
        subject_mastery_percent: M.masteryPercent(allUnitProgress.length ? allUnitProgress : []),
        chapters: out,
        items: Object.fromEntries((items || []).map(i => [i.item, i.quantity])),
      },
    });
  } catch (e) {
    console.error('practice progress failed:', e);
    res.status(500).json({ success: false, error: 'Failed to load progress' });
  }
});

// ── GET /resolve?quiz_id= ───────────────────────────────────────────────
// A unit's quiz is its practice bank now: the app asks which unit a quiz id belongs to and
// opens the practice flow for it. Chapter-level quizzes (no unit) answer `unit_id: null`.
router.get('/resolve', authenticateToken, isStudent, async (req, res) => {
  try {
    const quizId = String(req.query.quiz_id || '');
    if (!quizId) return res.status(400).json({ success: false, error: 'quiz_id is required' });
    const { data: quiz } = await supabase.from('quizzes').select('id, unit_id, status').eq('id', quizId).maybeSingle();
    if (!quiz) return res.status(404).json({ success: false, error: 'Quiz not found' });
    let unitId = quiz.unit_id || null;
    if (unitId && (await unitBank(unitId)).length === 0) unitId = null;
    res.json({ success: true, data: { unit_id: unitId } });
  } catch (e) {
    console.error('practice resolve failed:', e);
    res.status(500).json({ success: false, error: 'Failed to resolve quiz' });
  }
});

// ── POST /start ─────────────────────────────────────────────────────────
router.post('/start', authenticateToken, isStudent, async (req, res) => {
  try {
    const studentId = req.user.userId;
    const kind = req.body.kind === 'review' ? 'review' : 'practice';
    const ctx = await loadUnitForStudent(req, res, String(req.body.unit_id || ''));
    if (!ctx) return;

    const bank = await unitBank(ctx.unit.id);
    if (bank.length === 0) return res.status(404).json({ success: false, error: 'This unit has no practice questions yet' });

    // Last time each question was answered (any session of this student in this unit).
    const { data: sessions } = await supabase
      .from('practice_sessions').select('id, finished_at').eq('student_id', studentId).eq('unit_id', ctx.unit.id).not('finished_at', 'is', null)
      .gte('finished_at', new Date(Date.now() - 7 * 86400000).toISOString());
    const lastSeen = new Map();
    if (sessions?.length) {
      const when = new Map(sessions.map(s => [s.id, new Date(s.finished_at).getTime()]));
      const { data: answered } = await supabase.from('practice_answers').select('session_id, question_id').in('session_id', [...when.keys()]);
      for (const a of answered || []) lastSeen.set(a.question_id, Math.max(lastSeen.get(a.question_id) || 0, when.get(a.session_id)));
    }

    const picked = M.pickQuestions(bank, lastSeen, M.SESSION_SIZE);
    const sessionId = req.body.session_id ? String(req.body.session_id) : uuidv4();
    const { error } = await supabase.from('practice_sessions').insert({
      id: sessionId, student_id: studentId, unit_id: ctx.unit.id, chapter_id: ctx.chapter.id, course_id: ctx.course.id,
      kind, question_ids: picked.map(q => q.id), status: 'started',
    });
    if (error) {
      if (error.code === '23505') return res.status(409).json({ success: false, error: 'Session already exists' });
      throw error;
    }

    const p = await loadProgress(studentId, ctx.unit.id);
    res.status(201).json({
      success: true,
      data: {
        session_id: sessionId,
        unit: { id: ctx.unit.id, title: ctx.unit.title },
        kind,
        mastery: stepInfo(p),
        halved: p.mastery_step === M.STEP.MASTERED && kind === 'practice',
        // The answer key rides along (as in the existing quiz flow) so the phone can show
        // feedback offline. The server regrades everything on /finish.
        questions: picked.map(q => ({
          id: q.id, question: q.question, question_type: q.question_type, difficulty: q.difficulty || null,
          options: optionsFor(q, q.options), correct_answer: q.correct_answer, explanation: q.explanation || null,
        })),
      },
    });
  } catch (e) {
    console.error('practice start failed:', e);
    res.status(500).json({ success: false, error: 'Failed to start practice' });
  }
});

// ── POST /finish ────────────────────────────────────────────────────────
router.post('/finish', authenticateToken, isStudent, async (req, res) => {
  try {
    const studentId = req.user.userId;
    const sessionId = String(req.body.session_id || '');
    if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return res.status(400).json({ success: false, error: 'session_id must be a UUID' });
    const answers = Array.isArray(req.body.answers) ? req.body.answers : [];

    // 1. The session row is the lock.
    const { data: existing } = await supabase.from('practice_sessions').select('*').eq('id', sessionId).maybeSingle();
    if (existing && existing.student_id !== studentId) return res.status(403).json({ success: false, error: 'Not your session' });
    if (existing?.status === 'done' && existing.result) return res.json({ success: true, data: { ...existing.result, replay: true } });
    if (existing?.status === 'processing' && Date.now() - new Date(existing.started_at).getTime() < PROCESSING_STALE_MS && existing.finished_at === null) {
      // Another request is on it right now; the caller retries and gets the stored result.
      return res.status(409).json({ success: false, error: 'Session is being processed, retry shortly' });
    }

    const kind = existing?.kind || (req.body.kind === 'review' ? 'review' : 'practice');
    if (kind !== 'practice' && kind !== 'review') return res.status(400).json({ success: false, error: 'Unsupported session kind' });
    const unitId = existing?.unit_id || String(req.body.unit_id || '');
    const ctx = await loadUnitForStudent(req, res, unitId);
    if (!ctx) return;

    // Which questions: what the server served; or, for a session started offline, what the phone
    // reports — accepted only if every id really belongs to this unit's bank.
    const bank = await unitBank(ctx.unit.id);
    const bankById = new Map(bank.map(q => [q.id, q]));
    let questionIds = existing?.question_ids?.length ? existing.question_ids : (Array.isArray(req.body.question_ids) ? req.body.question_ids.map(String) : []);
    questionIds = [...new Set(questionIds)];
    if (questionIds.length === 0 || questionIds.length > 20 || questionIds.some(id => !bankById.has(id))) {
      return res.status(400).json({ success: false, error: 'Invalid question list' });
    }

    if (!existing) {
      const { error } = await supabase.from('practice_sessions').insert({
        id: sessionId, student_id: studentId, unit_id: ctx.unit.id, chapter_id: ctx.chapter.id, course_id: ctx.course.id,
        kind, question_ids: questionIds, status: 'processing',
      });
      if (error && error.code !== '23505') throw error;
    } else {
      await supabase.from('practice_sessions').update({ status: 'processing', started_at: new Date().toISOString() }).eq('id', sessionId);
    }

    // 2. Grade against the bank — an unanswered question is wrong.
    const given = new Map(answers.map(a => [String(a.question_id), a.answer]));
    const hinted = new Set(answers.filter(a => a.used_hint).map(a => String(a.question_id)));
    const flags = questionIds.map(id => {
      const q = bankById.get(id);
      return { correct: answersMatch(given.get(id), q.correct_answer, q.question_type), hint: hinted.has(id) };
    });

    // 3. Combo XP with the caps.
    const now = new Date();
    const before = await currentXp(studentId);
    const prevLevel = levelInfo(before.xp).level;
    let progress = await loadProgress(studentId, ctx.unit.id);
    const decayed = M.applyDecay(progress, now);
    progress = decayed.progress;
    const earnedToday = await dayXp(studentId, M.khDayStart(now), ['practice', 'review']);
    const boost = before.doubleUntil && before.doubleUntil > now ? 2 : 1;
    const scored = M.scoreSession(flags, {
      kind, halved: progress.mastery_step === M.STEP.MASTERED, dayXpBefore: earnedToday, boost,
    });

    let sessionXp = 0;
    for (let i = 0; i < scored.answers.length; i += 1) {
      const a = scored.answers[i];
      if (a.xp > 0 && await awardXp(studentId, a.xp, kind, ctx.course.id, { refId: `${sessionId}:${i}`, baseXp: a.base_xp, multiplier: a.multiplier })) {
        sessionXp += a.xp;
      }
    }

    // 4. Mastery, unit completion, chapter box.
    const stepBefore = progress.mastery_step;
    const applied = M.applySession(progress, { kind, correct: scored.correct, clean: scored.clean, total: flags.length, now });
    progress = applied.progress;
    await saveProgress(studentId, ctx, progress);
    const settled = await settleUnit(studentId, ctx, progress, now);
    progress = settled.progress;

    // 5. Day-level bonuses.
    const bonuses = await dailyBonuses(studentId, now);

    // 6. The per-answer record, then the stored result.
    await supabase.from('practice_answers').upsert(
      questionIds.map((id, i) => ({
        session_id: sessionId, question_id: id, position: i,
        correct: scored.answers[i].correct, used_hint: scored.answers[i].hint, combo_after: scored.answers[i].combo_after, xp: scored.answers[i].xp,
      })),
      { onConflict: 'session_id,question_id' },
    );

    const after = await currentXp(studentId);
    const levelAfter = levelInfo(after.xp);
    let chapterBox = null;
    if (settled.reward_unlocked) {
      const { data: rw } = await supabase.from('chapter_rewards').select('contents').eq('student_id', studentId).eq('chapter_id', ctx.chapter.id).maybeSingle();
      if (rw) chapterBox = { chapter_id: ctx.chapter.id, chapter_title: ctx.chapter.title, contents: rw.contents };
    }
    const result = {
      session_id: sessionId,
      kind,
      correct: scored.correct,
      total: flags.length,
      perfect: scored.correct === flags.length,
      answers: questionIds.map((id, i) => ({
        question_id: id, correct: scored.answers[i].correct, used_hint: scored.answers[i].hint, combo_after: scored.answers[i].combo_after,
        multiplier: scored.answers[i].multiplier, xp: scored.answers[i].xp,
        correct_answer: bankById.get(id).correct_answer, explanation: bankById.get(id).explanation || null,
      })),
      xp: {
        session: sessionXp,
        unit_complete: settled.unit_xp,
        daily_goal: bonuses.daily_goal_xp,
        streak_bonus: bonuses.streak_bonus_xp,
        total: sessionXp + settled.unit_xp + bonuses.daily_goal_xp + bonuses.streak_bonus_xp,
        halved: kind === 'practice' && stepBefore === M.STEP.MASTERED,
        boosted: boost > 1,
      },
      mastery: {
        before: { step: stepBefore, name: M.STEP_NAMES[stepBefore], points: M.POINTS_BY_STEP[stepBefore] },
        after: stepInfo(progress),
        changes: applied.changes,
        good_sessions: progress.good_sessions,
        good_days: progress.good_days,
      },
      unit_completed: settled.unit_completed,
      chapter_reward_unlocked: settled.reward_unlocked,
      chapter_box: chapterBox,
      hints: scored.answers.filter(a => a.hint).length,
      total_xp: after.xp,
      level_before: levelInfo(before.xp),
      level: levelAfter,
      leveled_up: levelAfter.level > prevLevel,
      streak: bonuses.streak,
      replay: false,
    };

    await supabase.from('practice_sessions').update({
      status: 'done', correct_count: scored.correct, finished_at: now.toISOString(), result,
    }).eq('id', sessionId);

    evaluateAchievements(studentId).catch(() => { });
    res.json({ success: true, data: result });
  } catch (e) {
    console.error('practice finish failed:', e);
    res.status(500).json({ success: false, error: 'Failed to finish practice' });
  }
});

// ── POST /lesson-done ───────────────────────────────────────────────────
router.post('/lesson-done', authenticateToken, isStudent, async (req, res) => {
  try {
    const studentId = req.user.userId;
    const ratio = Number(req.body.watched_ratio);
    if (!Number.isFinite(ratio) || ratio < LESSON_WATCH_RATIO) {
      return res.status(400).json({ success: false, error: 'Watch at least 80% of the lesson to finish it' });
    }
    const ctx = await loadUnitForStudent(req, res, String(req.body.unit_id || ''));
    if (!ctx) return;
    const now = new Date();
    const before = await currentXp(studentId);
    let progress = await loadProgress(studentId, ctx.unit.id);

    let lessonXp = 0;
    if (!progress.lesson_done_at) {
      progress = { ...progress, lesson_done_at: now.toISOString() };
      // A unit that has no practice questions can't be mastered further: finishing the lesson completes it.
      if (progress.mastery_step < M.STEP.FAMILIAR && (await unitBank(ctx.unit.id)).length === 0) {
        progress = { ...progress, mastery_step: M.STEP.FAMILIAR, mastery_points: 50 };
      }
      await saveProgress(studentId, ctx, progress);
    }
    if (await awardXp(studentId, LESSON_XP, 'lesson_watch', ctx.course.id, { refId: ctx.unit.id, baseXp: LESSON_XP, multiplier: 1 })) lessonXp = LESSON_XP;

    const settled = await settleUnit(studentId, ctx, progress, now);
    const bonuses = await dailyBonuses(studentId, now);
    const after = await currentXp(studentId);
    const level = levelInfo(after.xp);
    res.json({
      success: true,
      data: {
        xp: { lesson: lessonXp, unit_complete: settled.unit_xp, daily_goal: bonuses.daily_goal_xp, streak_bonus: bonuses.streak_bonus_xp,
              total: lessonXp + settled.unit_xp + bonuses.daily_goal_xp + bonuses.streak_bonus_xp },
        unit_completed: settled.unit_completed,
        chapter_reward_unlocked: settled.reward_unlocked,
        mastery: stepInfo(settled.progress),
        total_xp: after.xp, level, leveled_up: level.level > levelInfo(before.xp).level,
      },
    });
  } catch (e) {
    console.error('practice lesson-done failed:', e);
    res.status(500).json({ success: false, error: 'Failed to save lesson' });
  }
});

// ── POST /rewards/:chapterId/open ───────────────────────────────────────
router.post('/rewards/:chapterId/open', authenticateToken, isStudent, async (req, res) => {
  try {
    const studentId = req.user.userId;
    const chapterId = req.params.chapterId;
    const { data: row } = await supabase.from('chapter_rewards').select('*').eq('student_id', studentId).eq('chapter_id', chapterId).maybeSingle();
    if (!row) return res.status(404).json({ success: false, error: 'This box is not unlocked yet' });
    if (row.opened_at) return res.json({ success: true, data: { contents: row.contents, already_opened: true } });

    // Only the request that flips opened_at from null pays out.
    const { data: flipped } = await supabase.from('chapter_rewards')
      .update({ opened_at: new Date().toISOString() })
      .eq('student_id', studentId).eq('chapter_id', chapterId).is('opened_at', null).select('chapter_id');
    if (!flipped?.length) return res.json({ success: true, data: { contents: row.contents, already_opened: true } });

    const { data: chapter } = await supabase.from('lessons').select('course_id').eq('id', chapterId).maybeSingle();
    const before = await currentXp(studentId);
    await awardXp(studentId, row.contents.xp, 'chapter_box', chapter?.course_id || null, { refId: chapterId, baseXp: row.contents.xp, multiplier: 1 });

    const { data: item } = await supabase.from('student_items').select('quantity').eq('student_id', studentId).eq('item', row.contents.item).maybeSingle();
    await supabase.from('student_items').upsert({ student_id: studentId, item: row.contents.item, quantity: (item?.quantity || 0) + 1 }, { onConflict: 'student_id,item' });

    const after = await currentXp(studentId);
    const level = levelInfo(after.xp);
    res.json({ success: true, data: { contents: row.contents, already_opened: false, total_xp: after.xp, level, leveled_up: level.level > levelInfo(before.xp).level } });
  } catch (e) {
    console.error('practice open box failed:', e);
    res.status(500).json({ success: false, error: 'Failed to open the box' });
  }
});

// ── POST /items/double-xp/use ───────────────────────────────────────────
router.post('/items/double-xp/use', authenticateToken, isStudent, async (req, res) => {
  try {
    const studentId = req.user.userId;
    const { data: item } = await supabase.from('student_items').select('quantity').eq('student_id', studentId).eq('item', 'double_xp').maybeSingle();
    if (!item || item.quantity < 1) return res.status(400).json({ success: false, error: 'No double XP item' });
    const until = new Date(Date.now() + DOUBLE_XP_MINUTES * 60 * 1000);
    // Spend only if the quantity is still what we read (a second tap can't spend it twice).
    const { data: spent } = await supabase.from('student_items')
      .update({ quantity: item.quantity - 1 }).eq('student_id', studentId).eq('item', 'double_xp').eq('quantity', item.quantity).select('item');
    if (!spent?.length) return res.status(409).json({ success: false, error: 'Try again' });
    await supabase.from('users').update({ double_xp_until: until.toISOString() }).eq('id', studentId);
    res.json({ success: true, data: { double_xp_until: until.toISOString(), minutes: DOUBLE_XP_MINUTES } });
  } catch (e) {
    console.error('practice double-xp failed:', e);
    res.status(500).json({ success: false, error: 'Failed to use the item' });
  }
});

/**
 * Called by the existing skip-test flow (routes/skipTests.routes.js) when a student passes:
 * the skipped units become Familiar + jumped on the v4 map, the chapter's box unlocks if that
 * completes it, and a chapter jump pays the once-only +30.
 */
async function markUnitsJumped(studentId, unitIds, { scope, lessonId } = {}) {
  const now = new Date();
  const chapterIds = new Set();
  for (const unitId of unitIds || []) {
    const { data: unit } = await supabase
      .from('lesson_units').select('id, title, lesson_id, order_number, lessons(id, title, course_id, courses(id))').eq('id', unitId).maybeSingle();
    if (!unit?.lessons?.courses) continue;
    const ctx = { unit, chapter: unit.lessons, course: unit.lessons.courses };
    const p = M.applyJump(await loadProgress(studentId, unit.id), now);
    await saveProgress(studentId, ctx, p);
    chapterIds.add(unit.lesson_id);
  }
  let boxUnlocked = false;
  for (const chapterId of chapterIds) boxUnlocked = (await unlockChapterBoxIfDone(studentId, chapterId)) || boxUnlocked;
  let xp = 0;
  if (scope === 'chapter' && lessonId) {
    const { data: ch } = await supabase.from('lessons').select('course_id').eq('id', lessonId).maybeSingle();
    if (await awardXp(studentId, 30, 'jump_pass', ch?.course_id || null, { refId: lessonId, baseXp: 30, multiplier: 1 })) xp = 30;
  }
  return { xp, boxUnlocked };
}

module.exports = router;
module.exports.helpers = { markUnitsJumped };
