// Class map v4 rules, as pure functions (no database): combo XP, per-unit
// mastery, review scheduling, surprise-box contents and question selection.
// routes/practice.routes.js loads rows, calls these and writes the results back;
// scripts/mastery.test.js pins the rules.

const DAY_MS = 86400000;
const CAMBODIA_OFFSET_MS = 7 * 3600 * 1000; // UTC+7, no DST

// ── Days (Cambodia) ─────────────────────────────────────────────────────
/** YYYY-MM-DD of `date` on the Cambodia calendar. */
function khDayKey(date = new Date()) {
  return new Date(new Date(date).getTime() + CAMBODIA_OFFSET_MS).toISOString().slice(0, 10);
}
/** The UTC instant at which the Cambodia day containing `date` began. */
function khDayStart(date = new Date()) {
  const key = khDayKey(date);
  return new Date(new Date(`${key}T00:00:00Z`).getTime() - CAMBODIA_OFFSET_MS);
}
/** Monday 00:00 Cambodia time of the week containing `date`, as a UTC instant. */
function khWeekStart(date = new Date()) {
  const dayStart = khDayStart(date);
  const dow = (new Date(dayStart.getTime() + CAMBODIA_OFFSET_MS).getUTCDay() + 6) % 7; // Mon = 0
  return new Date(dayStart.getTime() - dow * DAY_MS);
}

// ── Combo XP ────────────────────────────────────────────────────────────
const BASE_ANSWER_XP = 2;
const DAILY_PRACTICE_XP_CAP = 300; // after this, practice + review give half XP
const SESSION_SIZE = 5;

/** x1, x2, x3, x3, x5 for the 1st..5th correct answer in a row. */
function comboMultiplier(inARow) {
  if (inARow <= 1) return 1;
  if (inARow === 2) return 2;
  if (inARow <= 4) return 3;
  return 5;
}

/**
 * Score one session. `flags` is one boolean per question, in order.
 *   kind 'practice' / 'review' earn combo XP; 'jump' / 'placement' earn none.
 *   halved:       the unit is already Mastered (practice only).
 *   dayXpBefore:  practice + review XP already earned today (Cambodia day).
 *   boost:        2 while a double-XP item is active, else 1 (applied after the halving).
 * A wrong answer earns 0 and resets the combo. Once the day's running total
 * reaches the cap, every further answer pays half.
 */
function scoreSession(flags, { kind = 'practice', halved = false, dayXpBefore = 0, boost = 1 } = {}) {
  const earns = kind === 'practice' || kind === 'review';
  let inARow = 0;
  let dayXp = dayXpBefore;
  const answers = [];
  for (const entry of flags) {
    const correct = typeof entry === 'object' && entry !== null ? !!entry.correct : !!entry;
    const hint = typeof entry === 'object' && entry !== null ? !!entry.hint : false;
    if (!correct) {
      inARow = 0;
      answers.push({ correct: false, hint, combo_after: 0, multiplier: 1, base_xp: 0, xp: 0 });
      continue;
    }
    // A hinted answer is worth the base 2 XP (x1) and restarts the combo after it.
    inARow = hint ? 0 : inARow + 1;
    const multiplier = hint ? 1 : comboMultiplier(inARow);
    const base = BASE_ANSWER_XP * multiplier;
    let xp = earns ? base : 0;
    if (earns && ((halved && kind === 'practice') || dayXp >= DAILY_PRACTICE_XP_CAP)) xp = Math.round(xp / 2);
    if (earns) xp *= boost;
    dayXp += xp;
    answers.push({ correct: true, hint, combo_after: inARow, multiplier, base_xp: earns ? base : 0, xp });
  }
  return { answers, xp: answers.reduce((s, a) => s + a.xp, 0), correct: answers.filter(a => a.correct).length, clean: answers.filter(a => a.correct && !a.hint).length };
}

// ── Mastery ─────────────────────────────────────────────────────────────
const STEP = { NOT_STARTED: 0, TRIED: 1, FAMILIAR: 2, PROFICIENT: 3, MASTERED: 4 };
const POINTS_BY_STEP = [0, 0, 50, 80, 100];
const STEP_NAMES = ['not_started', 'tried', 'familiar', 'proficient', 'mastered'];
const REVIEW_AFTER_DAYS = [3, 7, 21, 45]; // reviews are due this long after reaching Proficient
const MISSED_REVIEW_GRACE_DAYS = 14;
const GOOD_RATIO = 0.8; // 4 of 5

function emptyProgress() {
  return {
    lesson_done_at: null, mastery_step: 0, mastery_points: 0,
    good_sessions: 0, good_days: 0, good_day_keys: [],
    jumped: false, proficient_at: null, review_stage: 0, review_due_at: null, completed_at: null,
  };
}

const isGood = (correct, total) => total > 0 && correct / total >= GOOD_RATIO;
const plusDays = (d, n) => new Date(new Date(d).getTime() + n * DAY_MS);

function withStep(p, step) {
  return { ...p, mastery_step: step, mastery_points: POINTS_BY_STEP[step] };
}

/** One step down, never below Familiar. Returns the new progress, or the same if at the floor. */
function stepDown(p, now) {
  if (p.mastery_step <= STEP.FAMILIAR) return p;
  if (p.mastery_step === STEP.PROFICIENT) {
    // Back to Familiar: the road to Proficient starts again.
    return { ...withStep(p, STEP.FAMILIAR), good_sessions: 0, good_days: 0, good_day_keys: [], proficient_at: null, review_stage: 0, review_due_at: null };
  }
  // Mastered -> Proficient: reviews restart from the first interval.
  return { ...withStep(p, STEP.PROFICIENT), review_stage: 0, review_due_at: plusDays(now, REVIEW_AFTER_DAYS[0]).toISOString() };
}

function nextReviewDue(p, now) {
  const stage = p.review_stage;
  if (stage < REVIEW_AFTER_DAYS.length && p.proficient_at) return plusDays(p.proficient_at, REVIEW_AFTER_DAYS[stage]).toISOString();
  return plusDays(now, REVIEW_AFTER_DAYS[REVIEW_AFTER_DAYS.length - 1]).toISOString();
}

/**
 * Apply one finished practice / review session to a unit's progress.
 * Combos never matter here — only the number of right answers.
 * Returns { progress, changes } where changes lists what happened:
 * 'tried' | 'familiar' | 'proficient' | 'mastered' | 'dropped'.
 */
/** `clean` = correct answers given without a hint; only those count toward a good session. */
function applySession(prev, { kind, correct, clean = correct, total, now = new Date() }) {
  let p = { ...emptyProgress(), ...prev, good_day_keys: [...(prev?.good_day_keys || [])] };
  const changes = [];
  if (kind !== 'practice' && kind !== 'review') return { progress: p, changes };
  const good = isGood(clean, total);
  const wrong = total - correct;
  const today = khDayKey(now);

  // A review of a unit that isn't Proficient yet is just more practice.
  const asReview = kind === 'review' && p.mastery_step >= STEP.PROFICIENT;

  if (asReview) {
    if (wrong >= 2) {
      const down = stepDown(p, now);
      if (down !== p) { p = down; changes.push('dropped'); }
    } else if (good) {
      if (p.mastery_step === STEP.PROFICIENT && p.proficient_at && now >= plusDays(p.proficient_at, REVIEW_AFTER_DAYS[0])) {
        p = withStep(p, STEP.MASTERED);
        changes.push('mastered');
      }
      p.review_stage = Math.min(p.review_stage + 1, 99);
      p.review_due_at = nextReviewDue(p, now);
    }
    return { progress: p, changes };
  }

  if (p.mastery_step === STEP.NOT_STARTED) {
    p = withStep(p, STEP.TRIED);
    changes.push('tried');
  }
  if (good) {
    p.good_sessions += 1;
    if (!p.good_day_keys.includes(today)) p.good_day_keys.push(today);
    p.good_days = p.good_day_keys.length;
    if (p.mastery_step < STEP.FAMILIAR) {
      p = withStep(p, STEP.FAMILIAR);
      changes.push('familiar');
    } else if (p.mastery_step === STEP.FAMILIAR && p.good_sessions >= 3 && p.good_days >= 2) {
      p = withStep(p, STEP.PROFICIENT);
      p.proficient_at = now.toISOString();
      p.review_stage = 0;
      p.review_due_at = plusDays(now, REVIEW_AFTER_DAYS[0]).toISOString();
      changes.push('proficient');
    }
  }
  return { progress: p, changes };
}

/**
 * A review left undone for 14 days after it was due costs one step (never below
 * Familiar). Run lazily whenever progress is read. Returns { progress, changed }.
 */
function applyDecay(prev, now = new Date()) {
  const p = prev;
  if (p.mastery_step < STEP.PROFICIENT || !p.review_due_at) return { progress: p, changed: false };
  if (now.getTime() <= plusDays(p.review_due_at, MISSED_REVIEW_GRACE_DAYS).getTime()) return { progress: p, changed: false };
  const down = stepDown(p, now);
  if (down === p) return { progress: p, changed: false };
  // stepDown restarts the schedule from `now`, so a long absence costs one step, not several.
  return { progress: down, changed: true };
}

/** A passed Jump Here (or placement) marks the unit Familiar + jumped; the lesson is NOT credited. */
function applyJump(prev, now = new Date()) {
  let p = { ...emptyProgress(), ...prev };
  if (p.mastery_step < STEP.FAMILIAR) p = withStep(p, STEP.FAMILIAR);
  return { ...p, jumped: true, completed_at: p.completed_at || now.toISOString() };
}

/** Unit is complete once its lesson is done (or it was jumped) and it reached Familiar. */
function isUnitComplete(p) {
  return !!(p && (p.lesson_done_at || p.jumped) && p.mastery_step >= STEP.FAMILIAR);
}

/** Chapter / subject mastery % = sum of unit points ÷ (100 × units), 0..100. */
function masteryPercent(units) {
  if (!units.length) return 0;
  const sum = units.reduce((s, u) => s + (u?.mastery_points || 0), 0);
  return Math.round(sum / (100 * units.length) * 100);
}

// ── Surprise box ────────────────────────────────────────────────────────
const BOX_XP_ODDS = [[20, 40], [40, 30], [60, 20], [100, 10]];
const BOX_ITEM_ODDS = [['streak_freeze', 30], ['double_xp', 25], ['sticker', 35], ['frame', 10]];

function weightedPick(table, rng = Math.random) {
  const total = table.reduce((s, [, w]) => s + w, 0);
  let r = rng() * total;
  for (const [value, w] of table) {
    if (r < w) return value;
    r -= w;
  }
  return table[table.length - 1][0];
}

/** What a chapter's box holds: some XP plus one item. Drawn once, when it unlocks. */
function pickBoxContents(rng = Math.random) {
  return { xp: weightedPick(BOX_XP_ODDS, rng), item: weightedPick(BOX_ITEM_ODDS, rng) };
}

// ── Questions ───────────────────────────────────────────────────────────
function shuffle(arr, rng = Math.random) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Choose `n` questions from a unit's bank: ones not seen in the last 7 days
 * first; if the bank is too small for that, top up with the least recently
 * seen. `lastSeen` maps question id -> ms timestamp of the latest answer.
 */
function pickQuestions(bank, lastSeen, n = SESSION_SIZE, { now = Date.now(), rng = Math.random } = {}) {
  const cutoff = now - 7 * DAY_MS;
  const fresh = shuffle(bank.filter(q => !lastSeen.has(q.id) || lastSeen.get(q.id) < cutoff), rng);
  if (fresh.length >= n) return fresh.slice(0, n);
  const stale = bank
    .filter(q => lastSeen.has(q.id) && lastSeen.get(q.id) >= cutoff)
    .sort((a, b) => lastSeen.get(a.id) - lastSeen.get(b.id));
  return [...fresh, ...stale].slice(0, n);
}

module.exports = {
  khDayKey, khDayStart, khWeekStart,
  BASE_ANSWER_XP, DAILY_PRACTICE_XP_CAP, SESSION_SIZE, comboMultiplier, scoreSession,
  STEP, STEP_NAMES, POINTS_BY_STEP, REVIEW_AFTER_DAYS, MISSED_REVIEW_GRACE_DAYS,
  emptyProgress, applySession, applyDecay, applyJump, isUnitComplete, masteryPercent,
  BOX_XP_ODDS, BOX_ITEM_ODDS, weightedPick, pickBoxContents, pickQuestions,
};
