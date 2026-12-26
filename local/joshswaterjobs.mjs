#!/usr/bin/env node
/**
 * local/joshswaterjobs.mjs — career-ops local parser for Josh's Water Jobs.
 * Fetches https://www.joshswaterjobs.com/opportunities and parses each
 * <a href="/opportunities/<id>"> card (title, org, location).
 * Prints a jobs-json-v1 array on stdout.
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36';
const BASE = 'https://www.joshswaterjobs.com';

function clean(s) {
  return String(s || '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}

const res = await fetch(`${BASE}/opportunities`, { headers: { 'user-agent': UA } });
if (!res.ok) { console.error(`joshswaterjobs: HTTP ${res.status}`); process.exit(1); }
const html = await res.text();

const jobs = [];
const re = /<a[^>]*href="(\/opportunities\/\d+)"[^>]*>([\s\S]*?)<\/a>/g;
let m;
const seen = new Set();
while ((m = re.exec(html))) {
  const href = m[1];
  if (seen.has(href)) continue;
  seen.add(href);
  const inner = m[2];
  // <p class="text-base font-medium ...">Title</p>
  // <p class="mt-0.5 text-sm font-semibold text-body">Company</p>
  // <p class="text-sm text-body">Location</p>
  const paras = [...inner.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)].map(x => clean(x[1])).filter(Boolean);
  const title = paras.find(p => p.length > 3 && !/^(featured|new|local recruitment|global recruitment|full-time|part-time|contract)/i.test(p)) || paras[0] || '';
  if (!title) continue;
  const ti = paras.indexOf(title);
  const company = paras[ti + 1] || '';
  const location = paras[ti + 2] || '';
  jobs.push({ title, url: BASE + href, company, location });
}

// de-dupe by job URL
const out = jobs.filter((j, i, arr) => arr.findIndex(x => x.url === j.url) === i);
process.stdout.write(JSON.stringify(out));
