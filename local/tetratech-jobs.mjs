#!/usr/bin/env node
/**
 * local/tetratech-jobs.mjs — career-ops local parser for Tetra Tech's
 * SelectMinds/Tux referral careers board.
 *
 * The board accepts plain GET query params:
 *   https://tetratech.referrals.selectminds.com/jobs/search?keywords=<kw>&location=<place>
 * and renders 10 job cards per page (the saved-search path
 * /jobs/search/<id> is session-based and JS-paginated).
 *
 * Usage from portals.yml parser.args:
 *   node local/tetratech-jobs.mjs --keywords environmental --location "San Diego, CA"
 *
 * Prints a jobs-json-v1 array on stdout.
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36';
const BASE = 'https://tetratech.referrals.selectminds.com';

function flag(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? fallback : v;
}

function clean(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}

const keywords = flag('keywords', 'environmental');
const location = flag('location', '');
const u = new URL(`${BASE}/jobs/search`);
u.searchParams.set('keywords', keywords);
if (location) u.searchParams.set('location', location);

const res = await fetch(u, { headers: { 'user-agent': UA } });
if (!res.ok) { console.error(`tetratech-jobs: HTTP ${res.status}`); process.exit(1); }
const html = await res.text();

const jobs = [];
const seen = new Set();
// Each card: <div id="job_list_<id>" class="job_list_row ..."> ... </div> (until next card / listing end)
const cardRe = /<div id="job_list_(\d+)"[^>]*class="[^"]*job_list_row[^"]*"[\s\S]*?(?=<div id="job_list_\d+"|<\/div>\s*<div id="jPaginationHldr"|<!-- job_results_list END -->)/g;
let m;
while ((m = cardRe.exec(html))) {
  const id = m[1];
  const card = m[0];
  const link = card.match(/href="([^"]*\/jobs\/[a-z0-9-]+-\d+)"[^>]*class="[^"]*job_link[^"]*"[^>]*>([\s\S]*?)<\/a>/i)
    || card.match(/href="([^"]*\/jobs\/[a-z0-9-]+-\d+)"[^>]*>([\s\S]*?)<\/a>/i);
  if (!link) continue;
  const url = link[1].startsWith('http') ? link[1] : BASE + link[1];
  if (seen.has(url)) continue;
  seen.add(url);
  const title = clean(link[2]);
  const loc = card.match(/class="location"[^>]*>([\s\S]*?)<\/span>/i);
  const cat = card.match(/class="category"[^>]*>([\s\S]*?)<\/span>/i);
  const desc = card.match(/class="jlr_description"[^>]*>([\s\S]*?)<\/p>/i);
  if (!title) continue;
  const job = {
    title,
    url,
    company: 'Tetra Tech',
    location: loc ? clean(loc[1]) : '',
  };
  if (cat) job.department = clean(cat[1]);
  if (desc) job.description = clean(desc[1]).slice(0, 2000);
  jobs.push(job);
}
process.stdout.write(JSON.stringify(jobs));
