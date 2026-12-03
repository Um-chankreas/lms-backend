const path = require('path');
const { v5: uuidv5 } = require('uuid');

/** Sample-essay folders in Khmer_G12_TaengSechkdei, keyed by their numeric prefix. */
const FOLDER_CATEGORY = {
  '02': 'explanatory',
  '03': 'discussion',
  '04': 'comparative',
  '05': 'narrative',
  '06': 'other',
  '07': 'knowledge',
};

// Fixed namespace so re-running the importer updates rows instead of duplicating them.
const NAMESPACE = '6f1d2c9e-8a54-4b0e-9d3a-52c7a1e0b7f4';

const META = {
  source: /^-\s*ប្រភព\s*\(Source\):\s*(.+)$/,
  site: /^-\s*គេហទំព័រ\s*\(Site\):\s*(.+)$/,
  published: /^-\s*កាលបរិច្ឆេទ\s*\(Published\):\s*(\d{4}-\d{2}-\d{2})/,
};

/** Splits one collected file into { title, source_url, source_site, published_on, body_md }. */
function parseEssay(text, fallbackTitle) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i++;
  let title = fallbackTitle;
  if (/^#\s+/.test(lines[i] || '')) { title = lines[i].replace(/^#\s+/, '').trim(); i++; }
  const out = { title, source_url: null, source_site: null, published_on: null };
  for (; i < lines.length; i++) {
    const l = lines[i].trim();
    if (l === '---') { i++; break; }
    let m;
    if ((m = l.match(META.source))) out.source_url = m[1].trim();
    else if ((m = l.match(META.site))) out.source_site = m[1].trim();
    else if ((m = l.match(META.published))) out.published_on = m[1];
  }
  out.body_md = lines.slice(i).join('\n').trim();
  return out;
}

const essayId = (category, fileName) => uuidv5(`${category}/${fileName.normalize('NFC')}`, NAMESPACE);

module.exports = { FOLDER_CATEGORY, parseEssay, essayId, baseName: (f) => path.basename(f, '.md') };
