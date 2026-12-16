const express = require('express');
const supabase = require('../config/supabase');
const { authenticateToken, isStudent } = require('../middleware/auth');
const { MAX_ITEMS, cleanItem, wins } = require('../utils/savedItems');

const router = express.Router();

/**
 * Notes, best mock exam scores and missed questions, kept on the student's
 * account so a new phone has them too. sql/087_streak_freeze_and_saved_items.sql.
 *
 *   GET  /api/saved                                   -> { items: [{ kind, key, data, at }] }
 *   POST /api/saved   { items: [{ kind, key, data, at }] } -> { saved }
 *
 * `at` is when the phone made the change (ms). A student only ever reads and
 * writes their own rows.
 */
const PAGE = 1000;

router.get('/', authenticateToken, isStudent, async (req, res) => {
  try {
    const rows = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from('student_saved_items').select('kind, item_key, data, changed_at')
        .eq('student_id', req.user.userId)
        .order('kind').order('item_key').range(from, from + PAGE - 1);
      if (error) throw error;
      rows.push(...(data || []));
      if (!data || data.length < PAGE) break;
    }
    res.json({ success: true, data: { items: rows.map(r => ({ kind: r.kind, key: r.item_key, data: r.data, at: Date.parse(r.changed_at) })) } });
  } catch (e) {
    console.error('saved items load failed:', e);
    res.status(500).json({ success: false, error: 'Failed to load saved items' });
  }
});

router.post('/', authenticateToken, isStudent, async (req, res) => {
  try {
    const studentId = req.user.userId;
    const list = Array.isArray(req.body?.items) ? req.body.items : null;
    if (!list || list.length > MAX_ITEMS) return res.status(400).json({ success: false, error: `Send up to ${MAX_ITEMS} items` });

    // One row per (kind, key): the winner if the phone sent the same one twice.
    const next = new Map();
    for (const raw of list) {
      const item = cleanItem(raw);
      if (!item) continue;
      const id = `${item.kind}:${item.key}`;
      if (wins(item, next.get(id))) next.set(id, item);
    }
    if (next.size === 0) return res.json({ success: true, data: { saved: 0 } });

    const { data: have, error: readErr } = await supabase
      .from('student_saved_items').select('kind, item_key, data, changed_at')
      .eq('student_id', studentId).in('item_key', [...new Set([...next.values()].map(i => i.key))]);
    if (readErr) throw readErr;
    const prev = new Map((have || []).map(r => [`${r.kind}:${r.item_key}`, { kind: r.kind, data: r.data, at: Date.parse(r.changed_at) }]));

    const rows = [...next].filter(([id, item]) => wins(item, prev.get(id))).map(([, i]) => ({
      student_id: studentId, kind: i.kind, item_key: i.key, data: i.data, changed_at: new Date(i.at).toISOString(),
    }));
    if (rows.length) {
      const { error } = await supabase.from('student_saved_items').upsert(rows, { onConflict: 'student_id,kind,item_key' });
      if (error) throw error;
    }
    res.json({ success: true, data: { saved: rows.length } });
  } catch (e) {
    console.error('saved items write failed:', e);
    res.status(500).json({ success: false, error: 'Failed to save' });
  }
});

module.exports = router;
