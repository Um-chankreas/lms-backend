const express = require('express');
const supabase = require('../config/supabase');
const { authenticateToken } = require('../middleware/auth');

const router = express.Router();

/**
 * Library > Essays (sql/083_library_essays.sql). Read-only; content is loaded by
 * scripts/import-essays.js.
 *
 *   GET /api/essays/categories          [{ category, count }]
 *   GET /api/essays?category=&q=&limit=&offset=   list (no body)
 *   GET /api/essays/:id                 one essay with body_md
 */

const CATEGORIES = ['explanatory', 'discussion', 'comparative', 'narrative', 'other', 'knowledge'];

router.get('/categories', authenticateToken, async (req, res) => {
  try {
    const counts = await Promise.all(CATEGORIES.map(async (category) => {
      const { count, error } = await supabase
        .from('library_essays').select('id', { count: 'exact', head: true }).eq('category', category);
      if (error) throw error;
      return { category, count: count || 0 };
    }));
    res.json({ success: true, data: { categories: counts.filter(c => c.count > 0) } });
  } catch (err) {
    console.error('essays categories error:', err);
    res.status(500).json({ success: false, message: 'Failed to load essay categories' });
  }
});

router.get('/', authenticateToken, async (req, res) => {
  try {
    const category = String(req.query.category || '').trim();
    const q = String(req.query.q || '').trim();
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

    let query = supabase
      .from('library_essays')
      .select('id, category, title, source_site, published_on', { count: 'exact' })
      .order('sort_order', { ascending: true })
      .range(offset, offset + limit - 1);
    if (category) {
      if (!CATEGORIES.includes(category)) return res.status(400).json({ success: false, message: 'Unknown category' });
      query = query.eq('category', category);
    }
    if (q) query = query.ilike('title', `%${q.replace(/[%,()]/g, ' ')}%`);

    const { data, error, count } = await query;
    if (error) throw error;
    res.json({ success: true, data: { essays: data || [], total: count || 0 } });
  } catch (err) {
    console.error('essays list error:', err);
    res.status(500).json({ success: false, message: 'Failed to load essays' });
  }
});

router.get('/:id', authenticateToken, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('library_essays')
      .select('id, category, title, body_md, source_url, source_site, published_on')
      .eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, message: 'Essay not found' });
    res.json({ success: true, data: { essay: data } });
  } catch (err) {
    console.error('essay detail error:', err);
    res.status(500).json({ success: false, message: 'Failed to load essay' });
  }
});

module.exports = router;
