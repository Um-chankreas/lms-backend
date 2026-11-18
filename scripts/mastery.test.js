// Pins the class-map v4 rules (utils/mastery.js and the level curve in utils/xp.js).
// Run: node scripts/mastery.test.js   (also part of `npm test`)
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'test';

const assert = require('node:assert/strict');
const M = require('../src/utils/mastery');
const { levelInfo, totalXpForLevel } = require('../src/utils/xp');

let passed = 0;
const test = (name, fn) => { fn(); passed += 1; console.log(`ok  ${name}`); };
const day = (n) => new Date(Date.UTC(2026, 0, 1 + n, 5, 0, 0)); // n-th day, noon in Cambodia

// ── combo XP ────────────────────────────────────────────────────────────
test('combo multipliers: x1, x2, x3, x3, x5', () => {
  assert.deepEqual([1, 2, 3, 4, 5].map(M.comboMultiplier), [1, 2, 3, 3, 5]);
});
test('a perfect session earns 2+4+6+6+10 = 28 XP', () => {
  const s = M.scoreSession([true, true, true, true, true]);
  assert.deepEqual(s.answers.map(a => a.xp), [2, 4, 6, 6, 10]);
  assert.equal(s.xp, 28);
});
test('a wrong answer earns 0 and resets the combo', () => {
  const s = M.scoreSession([true, true, false, true, true]);
  assert.deepEqual(s.answers.map(a => a.xp), [2, 4, 0, 2, 4]);
  assert.deepEqual(s.answers.map(a => a.combo_after), [1, 2, 0, 1, 2]);
});
test('all wrong earns nothing', () => assert.equal(M.scoreSession([false, false, false, false, false]).xp, 0));
test('jump and placement sessions earn no combo XP', () => {
  assert.equal(M.scoreSession([true, true, true, true, true], { kind: 'jump' }).xp, 0);
  assert.equal(M.scoreSession([true, true, true, true, true], { kind: 'placement' }).xp, 0);
});
test('practice in a Mastered unit pays half, review does not', () => {
  assert.equal(M.scoreSession([true, true, true, true, true], { halved: true }).xp, 14);
  assert.equal(M.scoreSession([true, true, true, true, true], { kind: 'review', halved: true }).xp, 28);
});
test('past 300 XP today every answer pays half', () => {
  assert.equal(M.scoreSession([true, true, true, true, true], { dayXpBefore: 300 }).xp, 14);
  // crossing the line mid-session: 296 + 2 + 4 = 302, so the rest is halved
  const s = M.scoreSession([true, true, true, true, true], { dayXpBefore: 296 });
  assert.deepEqual(s.answers.map(a => a.xp), [2, 4, 3, 3, 5]);
});
test('double XP doubles after the halving', () => {
  assert.equal(M.scoreSession([true, true, true, true, true], { boost: 2 }).xp, 56);
});

// ── mastery ─────────────────────────────────────────────────────────────
const practice = (p, correct, now) => M.applySession(p, { kind: 'practice', correct, total: 5, now });
const review = (p, correct, now) => M.applySession(p, { kind: 'review', correct, total: 5, now });

test('any practice session = Tried (0 points)', () => {
  const r = practice(M.emptyProgress(), 1, day(0));
  assert.equal(r.progress.mastery_step, M.STEP.TRIED);
  assert.equal(r.progress.mastery_points, 0);
});
test('one session with 4 or 5 correct = Familiar (50)', () => {
  const r = practice(M.emptyProgress(), 4, day(0));
  assert.equal(r.progress.mastery_step, M.STEP.FAMILIAR);
  assert.equal(r.progress.mastery_points, 50);
  assert.deepEqual(r.changes, ['tried', 'familiar']);
});
test('3 correct is not a good session', () => {
  const r = practice(M.emptyProgress(), 3, day(0));
  assert.equal(r.progress.mastery_step, M.STEP.TRIED);
  assert.equal(r.progress.good_sessions, 0);
});
test('Proficient needs three good sessions on at least two days', () => {
  let p = M.emptyProgress();
  p = practice(p, 5, day(0)).progress;
  p = practice(p, 5, day(0)).progress;
  p = practice(p, 5, day(0)).progress; // 3 sessions, all one day
  assert.equal(p.mastery_step, M.STEP.FAMILIAR);
  const r = practice(p, 4, day(1)); // a second day
  assert.equal(r.progress.mastery_step, M.STEP.PROFICIENT);
  assert.equal(r.progress.mastery_points, 80);
  assert.equal(r.progress.good_days, 2);
  assert.ok(r.progress.review_due_at);
});
test('the same day twice is still one day', () => {
  let p = M.emptyProgress();
  for (const d of [0, 1, 0]) p = practice(p, 5, day(d)).progress;
  assert.equal(p.good_days, 2);
  assert.equal(p.mastery_step, M.STEP.PROFICIENT);
});
test('combos never change mastery (same correct count, any order)', () => {
  const a = M.applySession(M.emptyProgress(), { kind: 'practice', correct: 4, total: 5, now: day(0) });
  assert.equal(a.progress.mastery_points, 50);
});

const proficient = () => {
  let p = M.emptyProgress();
  for (const d of [0, 0, 1]) p = practice(p, 5, day(d)).progress;
  return p; // proficient_at = day 1
};
test('Mastered: a good review at least 3 days after Proficient', () => {
  const p = proficient();
  assert.equal(review(p, 5, day(3)).progress.mastery_step, M.STEP.PROFICIENT); // only 2 days later
  const r = review(p, 4, day(4));
  assert.equal(r.progress.mastery_step, M.STEP.MASTERED);
  assert.equal(r.progress.mastery_points, 100);
  assert.deepEqual(r.changes, ['mastered']);
});
test('2+ wrong in a review = down one step; never below Familiar', () => {
  let p = review(proficient(), 5, day(4)).progress; // Mastered
  p = review(p, 3, day(10)).progress;
  assert.equal(p.mastery_step, M.STEP.PROFICIENT);
  p = review(p, 2, day(11)).progress;
  assert.equal(p.mastery_step, M.STEP.FAMILIAR);
  p = review(p, 0, day(12)).progress; // a review of a Familiar unit is plain practice
  assert.equal(p.mastery_step, M.STEP.FAMILIAR);
  assert.equal(p.mastery_points, 50);
});
test('1 wrong in a review is fine', () => {
  const p = review(proficient(), 4, day(2)).progress;
  assert.equal(p.mastery_step, M.STEP.PROFICIENT);
});
test('a review left 14 days past its due date costs one step', () => {
  const p = proficient(); // due day 1 + 3 = day 4
  assert.equal(M.applyDecay(p, day(17)).changed, false); // exactly 14 days late: still fine
  const r = M.applyDecay(p, day(19));
  assert.equal(r.changed, true);
  assert.equal(r.progress.mastery_step, M.STEP.FAMILIAR);
  assert.equal(M.applyDecay(r.progress, day(60)).changed, false); // floor
});
test('Mastered decays to Proficient, not further, and the schedule restarts', () => {
  const m = review(proficient(), 5, day(4)).progress;
  const r = M.applyDecay(m, day(40));
  assert.equal(r.progress.mastery_step, M.STEP.PROFICIENT);
  assert.equal(M.applyDecay(r.progress, day(41)).changed, false);
});
test('a Jump marks Familiar + jumped, and does not credit the lesson', () => {
  const p = M.applyJump(M.emptyProgress(), day(0));
  assert.equal(p.mastery_step, M.STEP.FAMILIAR);
  assert.equal(p.jumped, true);
  assert.equal(p.lesson_done_at, null);
  assert.equal(M.isUnitComplete(p), true);
});
test('a unit is complete only with a lesson (or jump) AND Familiar', () => {
  assert.equal(M.isUnitComplete({ lesson_done_at: 'x', mastery_step: 1 }), false);
  assert.equal(M.isUnitComplete({ lesson_done_at: null, mastery_step: 2, jumped: false }), false);
  assert.equal(M.isUnitComplete({ lesson_done_at: 'x', mastery_step: 2 }), true);
});
test('chapter mastery % = sum of unit points / (100 x units)', () => {
  assert.equal(M.masteryPercent([{ mastery_points: 100 }, { mastery_points: 50 }, { mastery_points: 0 }, { mastery_points: 0 }]), 38);
  assert.equal(M.masteryPercent([]), 0);
});

// ── surprise box ────────────────────────────────────────────────────────
test('box odds sum to 100 and the draw follows them', () => {
  assert.equal(M.BOX_XP_ODDS.reduce((s, [, w]) => s + w, 0), 100);
  assert.equal(M.BOX_ITEM_ODDS.reduce((s, [, w]) => s + w, 0), 100);
  assert.equal(M.weightedPick(M.BOX_XP_ODDS, () => 0), 20);
  assert.equal(M.weightedPick(M.BOX_XP_ODDS, () => 0.41), 40);
  assert.equal(M.weightedPick(M.BOX_XP_ODDS, () => 0.99), 100);
  assert.equal(M.weightedPick(M.BOX_ITEM_ODDS, () => 0.99), 'frame');
  const c = M.pickBoxContents();
  assert.ok([20, 40, 60, 100].includes(c.xp) && ['streak_freeze', 'double_xp', 'sticker', 'frame'].includes(c.item));
});

// ── questions ───────────────────────────────────────────────────────────
test('questions: unseen first, then the least recently seen', () => {
  const bank = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(id => ({ id }));
  const now = Date.UTC(2026, 0, 20);
  const lastSeen = new Map([['a', now - 1 * 86400000], ['b', now - 2 * 86400000], ['c', now - 3 * 86400000], ['d', now - 4 * 86400000], ['e', now - 30 * 86400000]]);
  const ids = M.pickQuestions(bank, lastSeen, 5, { now }).map(q => q.id);
  assert.equal(ids.length, 5);
  assert.ok(ids.includes('e') && ids.includes('f') && ids.includes('g')); // not seen in 7 days
  assert.deepEqual(ids.slice(3), ['d', 'c']); // topped up with the oldest of the recent ones
  assert.equal(M.pickQuestions(bank.slice(0, 3), new Map(), 5, { now }).length, 3);
});

// ── days ────────────────────────────────────────────────────────────────
test('Cambodia day and week boundaries', () => {
  assert.equal(M.khDayKey(new Date('2026-01-01T16:59:00Z')), '2026-01-01');
  assert.equal(M.khDayKey(new Date('2026-01-01T17:00:00Z')), '2026-01-02'); // 00:00 UTC+7
  assert.equal(M.khWeekStart(new Date('2026-01-07T10:00:00Z')).toISOString(), '2026-01-04T17:00:00.000Z'); // Mon 5 Jan 00:00 UTC+7
});

// ── levels ──────────────────────────────────────────────────────────────
test('level curve: 60 + 20 (L - 1) per level', () => {
  assert.deepEqual([1, 2, 3, 4, 5].map(totalXpForLevel), [0, 60, 140, 240, 360]);
  assert.equal(levelInfo(0).level, 1);
  assert.equal(levelInfo(59).level, 1);
  assert.equal(levelInfo(60).level, 2);
  assert.equal(levelInfo(499).level, 5);
  assert.equal(levelInfo(500).level, 6);
});
test('flower stages start at levels 1, 5, 10, 20, 30, 40', () => {
  const at = (xp) => levelInfo(xp).stage;
  assert.equal(at(totalXpForLevel(4)), 'seed');
  assert.equal(at(totalXpForLevel(5)), 'sprout');
  assert.equal(at(totalXpForLevel(10)), 'young_plant');
  assert.equal(at(totalXpForLevel(20)), 'bud');
  assert.equal(at(totalXpForLevel(30)), 'bloom');
  assert.equal(at(totalXpForLevel(40)), 'golden');
  assert.equal(totalXpForLevel(10), 1260);
  assert.equal(totalXpForLevel(40), 17160);
});
test('levels stop at 50', () => {
  assert.equal(levelInfo(10 ** 9).level, 50);
  assert.equal(levelInfo(10 ** 9).xp_to_next_level, 0);
});
test('the new curve never gives a lower level than the old one (80 + 40 per level)', () => {
  const oldTotal = (n) => 20 * (n - 1) * (n + 2);
  const oldLevel = (xp) => { let l = 1; while (xp >= oldTotal(l + 1)) l += 1; return l; };
  for (let xp = 0; xp < 20000; xp += 7) assert.ok(Math.min(levelInfo(xp).level, 50) >= Math.min(oldLevel(xp), 50), `xp ${xp}`);
});

test('a hinted answer earns 2 XP (x1) and restarts the combo', () => {
  const r = M.scoreSession([{ correct: true }, { correct: true, hint: true }, { correct: true }, { correct: true }, { correct: true }]);
  assert.deepEqual(r.answers.map(a => a.xp), [2, 2, 2, 4, 6]);
  assert.equal(r.correct, 5);
  assert.equal(r.clean, 4);
});
test('a hint stops a 4/5 session from being good (5 correct, 2 hints = 3 clean)', () => {
  const p = M.applySession(M.emptyProgress(), { kind: 'practice', correct: 5, clean: 3, total: 5 }).progress;
  assert.equal(p.mastery_step, M.STEP.TRIED);
  const q = M.applySession(M.emptyProgress(), { kind: 'practice', correct: 5, clean: 4, total: 5 }).progress;
  assert.equal(q.mastery_step, M.STEP.FAMILIAR);
});

console.log(`\n${passed} passed`);
