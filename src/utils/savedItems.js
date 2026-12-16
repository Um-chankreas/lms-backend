// Rules for what a phone may save to the student's account (routes/saved.routes.js).

const KINDS = ['note', 'exam', 'mistake'];
const MAX_ITEMS = 200;          // per request
const MAX_DATA_CHARS = 20000;   // per item
const FUTURE_SLACK_MS = 5 * 60 * 1000;

/** One item from the phone, checked and tidied, or null when it can't be used. */
function cleanItem(raw, now = Date.now()) {
  const kind = raw?.kind;
  const key = typeof raw?.key === 'string' ? raw.key : '';
  const at = Number(raw?.at);
  if (!KINDS.includes(kind) || !key || key.length > 200) return null;
  if (!raw.data || typeof raw.data !== 'object' || Array.isArray(raw.data)) return null;
  if (!Number.isFinite(at) || at <= 0) return null;
  if (JSON.stringify(raw.data).length > MAX_DATA_CHARS) return null;
  // A phone with a wrong clock must not win against every later change.
  return { kind, key, data: raw.data, at: Math.min(at, now + FUTURE_SLACK_MS) };
}

/** Does `next` replace `prev`? The higher exam score wins; for the rest, the later change does. */
function wins(next, prev) {
  if (!prev) return true;
  if (next.kind === 'exam') return (Number(next.data.right) || 0) > (Number(prev.data.right) || 0);
  return next.at > prev.at;
}

module.exports = { KINDS, MAX_ITEMS, cleanItem, wins };
