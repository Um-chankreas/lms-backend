// Imports sample essays (folders 02–06 of Khmer_G12_TaengSechkdei) into library_essays.
//   node scripts/import-essays.js <path/to/Khmer_G12_TaengSechkdei>            import / update
//   node scripts/import-essays.js <path> --dry-run                             parse only, print counts
// Idempotent: ids are derived from category + file name, so re-running updates in place.
require('../src/config/loadEnv');
const fs = require('fs');
const path = require('path');
const { FOLDER_CATEGORY, parseEssay, essayId, baseName } = require('../src/utils/essayImport');

async function main() {
  const root = process.argv[2];
  const dry = process.argv.includes('--dry-run');
  if (!root || !fs.existsSync(root)) { console.error('Usage: node scripts/import-essays.js <folder> [--dry-run]'); process.exit(1); }

  const rows = [];
  let skipped = 0;
  for (const dir of fs.readdirSync(root).sort()) {
    const category = FOLDER_CATEGORY[dir.slice(0, 2)];
    if (!category || !fs.statSync(path.join(root, dir)).isDirectory()) continue;
    for (const file of fs.readdirSync(path.join(root, dir)).filter(f => f.endsWith('.md')).sort()) {
      const e = parseEssay(fs.readFileSync(path.join(root, dir, file), 'utf8'), baseName(file).replace(/^\d+_/, '').replace(/_/g, ' '));
      if (e.body_md.length < 80) { skipped++; continue; }
      rows.push({ id: essayId(category, file), category, ...e, sort_order: parseInt(file, 10) || 0 });
    }
  }
  const counts = rows.reduce((a, r) => ((a[r.category] = (a[r.category] || 0) + 1), a), {});
  console.log('parsed', rows.length, counts, 'skipped (too short):', skipped);
  if (dry) return;

  const supabase = require('../src/config/supabase');
  for (let i = 0; i < rows.length; i += 50) {
    const { error } = await supabase.from('library_essays').upsert(rows.slice(i, i + 50), { onConflict: 'id' });
    if (error) throw error;
    process.stdout.write('.');
  }
  console.log('\nimported', rows.length);
}
main().catch(e => { console.error(e); process.exit(1); });
