// Streak freezes (utils/streak.js), saved items (utils/savedItems.js, routes/saved.routes.js)
// and "no student names for visitors" (routes/courses.routes.js), with an in-memory database.
// Run: node scripts/savedAndStreak.test.js   (also part of `npm test`)
process.env.SUPABASE_URL = 'http://localhost';
process.env.SUPABASE_SERVICE_KEY = 'test';
process.env.JWT_SECRET = 'test';
const assert = require('node:assert/strict');
const path = require('node:path');

// ── a tiny stand-in for the database ────────────────────────────────────
const db = {};
const missing = new Set();
const PKS = { activity_days: ['student_id', 'day'], streak_freeze_days: ['student_id', 'day'], student_saved_items: ['student_id', 'kind', 'item_key'] };
function from(table) {
  const f = []; let op = 'select', body, single = false, range;
  const q = {
    select: () => q, order: () => q, limit: () => q,
    range: (a, b) => { range = [a, b]; return q; },
    eq: (k, v) => { f.push(r => r[k] === v); return q; },
    neq: (k, v) => { f.push(r => r[k] !== v); return q; },
    gte: (k, v) => { f.push(r => r[k] >= v); return q; },
    in: (k, v) => { f.push(r => v.includes(r[k])); return q; },
    maybeSingle: () => { single = true; return q; }, single: () => { single = true; return q; },
    update: (b) => { op = 'update'; body = b; return q; },
    insert: (b) => { op = 'insert'; body = b; return q; },
    upsert: (b) => { op = 'upsert'; body = b; return q; },
    then: (ok, bad) => Promise.resolve().then(() => {
      if (missing.has(table)) return { data: null, error: { message: 'no such table' } };
      const rows = (db[table] ||= []);
      if (op === 'insert' || op === 'upsert') {
        for (const r of [].concat(body)) {
          const at = (PKS[table] && rows.findIndex(x => PKS[table].every(k => x[k] === r[k]))) ?? -1;
          if (at >= 0) rows[at] = { ...rows[at], ...r }; else rows.push({ ...r });
        }
        return { data: body, error: null };
      }
      let hit = rows.filter(r => f.every(t => t(r)));
      if (op === 'update') hit.forEach(r => Object.assign(r, body));
      if (range) hit = hit.slice(range[0], range[1] + 1);
      return { data: single ? hit[0] ?? null : hit.map(r => ({ ...r })), error: null, count: hit.length };
    }).then(ok, bad),
  };
  return q;
}
const stub = (rel, exports) => { const id = require.resolve(path.join(__dirname, '../src', rel)); require.cache[id] = { id, filename: id, loaded: true, exports }; };
stub('config/supabase.js', { from, rpc: async () => ({ data: null, error: null }) });
stub('utils/xp.js', { awardXp: async () => true, levelInfo: () => ({}), XP_VALUES: {} });

const { computeStreak, daysToFreeze, getStreakSummary, recordActivity } = require('../src/utils/streak');
const { cleanItem, wins } = require('../src/utils/savedItems');

let passed = 0;
const test = async (name, fn) => { await fn(); passed += 1; console.log(`ok  ${name}`); };
const ago = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const T = ago(0);
const reset = (days, freezes) => {
  for (const k of Object.keys(db)) delete db[k];
  missing.clear();
  db.activity_days = days.map(n => ({ student_id: 's1', day: ago(n) }));
  db.student_items = [{ student_id: 's1', item: 'streak_freeze', quantity: freezes }];
};
const left = () => db.student_items[0].quantity;

(async () => {
  await test('one missed day is covered by one freeze', () => {
    assert.deepEqual(daysToFreeze(new Set([ago(2), ago(3)]), T, 1), [ago(1)]);
  });
  await test('nothing missed, no freezes, or too many missed days: nothing is spent', () => {
    assert.deepEqual(daysToFreeze(new Set([ago(1), ago(2)]), T, 3), []);
    assert.deepEqual(daysToFreeze(new Set([ago(2), ago(3)]), T, 0), []);
    assert.deepEqual(daysToFreeze(new Set([ago(4), ago(5)]), T, 2), []);
  });
  await test('a one-day streak and a brand new student spend nothing', () => {
    assert.deepEqual(daysToFreeze(new Set([ago(2)]), T, 5), []);
    assert.deepEqual(daysToFreeze(new Set(), T, 5), []);
  });
  await test('coming back after a missed day keeps the streak and spends one freeze, once', async () => {
    reset([2, 3, 4], 2);
    const a = await getStreakSummary('s1');
    assert.equal(a.current, 4); assert.equal(a.freezes, 1); assert.deepEqual(a.frozen_days, [ago(1)]);
    const b = await recordActivity('s1');
    assert.equal(b.current, 5); assert.equal(left(), 1);
  });
  await test('two requests at the same moment spend one freeze, and both show the saved streak', async () => {
    reset([2, 3], 2);
    const [a, b] = await Promise.all([getStreakSummary('s1'), getStreakSummary('s1')]);
    assert.equal(left(), 1); assert.equal(db.streak_freeze_days.length, 1);
    assert.equal(a.current, 3); assert.equal(b.current, 3);
  });
  await test('a saved day is not written as a studied day', async () => {
    reset([2, 3], 1);
    await getStreakSummary('s1');
    assert.equal(db.activity_days.some(r => r.day === ago(1)), false);
  });
  await test('before sql/087 is run the streak works as it did, and no freeze is taken', async () => {
    reset([2, 3], 1); missing.add('streak_freeze_days');
    const a = await getStreakSummary('s1');
    assert.equal(a.current, 0); assert.equal(a.freeze_ready, false); assert.equal(left(), 1);
    assert.equal(computeStreak(new Set([T, ago(1)]), T), 2);
  });

  await test('bad items are refused; a clock in the future is pulled back', () => {
    const now = 1e12;
    assert.equal(cleanItem({ kind: 'other', key: 'a', data: {}, at: 1 }), null);
    assert.equal(cleanItem({ kind: 'note', key: '', data: {}, at: 1 }), null);
    assert.equal(cleanItem({ kind: 'note', key: 'a', data: [], at: 1 }), null);
    assert.equal(cleanItem({ kind: 'note', key: 'a', data: { text: 'x'.repeat(30000) }, at: 1 }), null);
    assert.ok(cleanItem({ kind: 'note', key: 'a', data: { text: 'x' }, at: now * 2 }, now).at <= now + 300000);
  });
  await test('later note wins; higher exam score wins even when older', () => {
    assert.equal(wins({ kind: 'note', data: {}, at: 1 }, { kind: 'note', data: {}, at: 2 }), false);
    assert.equal(wins({ kind: 'exam', data: { right: 9 }, at: 1 }, { kind: 'exam', data: { right: 5 }, at: 2 }), true);
  });

  // ── over HTTP ─────────────────────────────────────────────────────────
  let user = null;
  stub('middleware/auth.js', {
    authenticateToken: (req, res, next) => { if (!user) return res.status(401).json({}); req.user = user; next(); },
    optionalAuth: (req, res, next) => { req.user = user; next(); },
    isStudent: (req, res, next) => (req.user?.role === 'student' ? next() : res.status(403).json({})),
    isTeacher: (req, res, next) => next(), isAdmin: (req, res, next) => next(), hasRole: () => (req, res, next) => next(),
  });
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/saved', require('../src/routes/saved.routes'));
  app.use('/api/courses', require('../src/routes/courses.routes'));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const call = async (p, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined);
    return { status: r.status, ...(await r.json()) };
  };

  await test('saved items need a sign-in, and each student sees only their own', async () => {
    reset([], 0); user = null;
    assert.equal((await call('/api/saved')).status, 401);
    user = { userId: 's1', role: 'student' };
    assert.equal((await call('/api/saved', { items: [{ kind: 'note', key: 'u1', data: { text: 'hi' }, at: 1000 }] })).data.saved, 1);
    assert.equal((await call('/api/saved', { items: [{ kind: 'note', key: 'u1', data: { text: 'old' }, at: 500 }] })).data.saved, 0);
    assert.deepEqual((await call('/api/saved')).data.items, [{ kind: 'note', key: 'u1', data: { text: 'hi' }, at: 1000 }]);
    user = { userId: 's2', role: 'student' };
    assert.deepEqual((await call('/api/saved')).data.items, []);
  });
  await test('visitors and students get the student count but no names or photos; staff still do', async () => {
    db.courses = [{ id: 'c1', title: 'Math', is_free: true, is_published: true, teacher_id: 't1', course_enrollments: [{ count: 7 }], lessons: [{ count: 3 }], students: [{ users: { id: 's1', name: 'Real Name', avatar_url: 'x.jpg' } }] }];
    for (const u of [null, { userId: 's1', role: 'student' }]) {
      user = u;
      const c = (await call('/api/courses')).data.courses[0];
      assert.deepEqual(c.students, []); assert.equal(c.student_count, 7);
    }
    user = { userId: 'a1', role: 'admin' };
    assert.equal((await call('/api/courses')).data.courses[0].students[0].name, 'Real Name');
  });
  await test('the course page hides student names and the teacher email from visitors', async () => {
    db.users = [{ id: 't1', name: 'Teacher', email: 'teacher@example.com' }];
    db.course_enrollments = [{ course_id: 'c1', users: { id: 's1', name: 'Real Name' } }];
    user = null;
    const c = (await call('/api/courses/c1')).data.course;
    assert.deepEqual(c.students, []); assert.equal(c.teacher.name, 'Teacher'); assert.equal(c.teacher.email, undefined);
    user = { userId: 'a1', role: 'admin' };
    const d = (await call('/api/courses/c1')).data.course;
    assert.equal(d.students[0].name, 'Real Name'); assert.equal(d.teacher.email, 'teacher@example.com');
  });
  server.close();
  console.log(`\n${passed} passed`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
