#!/usr/bin/env node
/**
 * local/usajobs-jobs.mjs — career-ops local parser for USAJOBS (official API).
 *
 * Usage from portals.yml parser.args:
 *   node local/usajobs-jobs.mjs --keyword "environmental scientist" \
 *        --location "San Diego, CA" --pages 2 --perpage 50
 *
 * Auth: USAJOBS_API_KEY in .env (free key from developer.usajobs.gov).
 * https://developer.usajobs.gov/API-Reference/GET-api-Search
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function flag(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? fallback : v;
}

function envValue(name) {
  if (process.env[name]) return process.env[name].trim();
  try {
    const env = readFileSync(join(ROOT, '.env'), 'utf8');
    const line = env.split(/\r?\n/).find(l => new RegExp(`^\\s*${name}\\s*=`).test(l));
    if (line) return line.split('=').slice(1).join('=').trim().replace(/^['"]|['"]$/g, '');
  } catch { /* no .env */ }
  return '';
}

const API = 'https://data.usajobs.gov/api/search';
const key = envValue('USAJOBS_API_KEY');
const email = envValue('USAJOBS_EMAIL') || 'user@example.com';
if (!key) { console.error('usajobs-jobs: USAJOBS_API_KEY not set (add it to .env)'); process.exit(1); }

const keyword = flag('keyword', 'environmental scientist');
const location = flag('location', 'San Diego, CA');
const pages = Math.max(1, Number(flag('pages', '2')) || 1);
const perpage = Math.max(1, Math.min(500, Number(flag('perpage', '50')) || 50));

function salaryOf(rem) {
  const r = Array.isArray(rem) ? rem[0] : rem;
  if (!r) return '';
  const min = Number(r.MinimumRange ?? r.MinimumRangeFreeText);
  const max = Number(r.MaximumRange ?? r.MaximumRangeFreeText);
  if (!Number.isFinite(min) && Number.isFinite(max) === false) return '';
  const cur = r.MinimumRange != null ? '$' : '';
  if (Number.isFinite(min) && Number.isFinite(max) && min !== max) return `${cur}${min.toLocaleString('en-US')}–${max.toLocaleString('en-US')}`;
  return `${cur}${(Number.isFinite(min) ? min : max).toLocaleString('en-US')}`;
}

// USAJOBS returns "Multiple Locations" for a posting open in many places, with
// the real list in PositionLocation[]. Join the names so the scanner's
// location filter can see whether San Diego is one of the options.
function locationText(d) {
  const names = (Array.isArray(d.PositionLocation) ? d.PositionLocation : [])
    .map(l => (l && (l.LocationName || l.CityName)) || '')
    .filter(Boolean);
  if (names.length === 0) return d.PositionLocationDisplay || '';
  const uniq = [...new Set(names)];
  return uniq.slice(0, 12).join('; ') + (uniq.length > 12 ? `; +${uniq.length - 12} more` : '');
}

async function fetchPage(page) {
  const u = new URL(API);
  u.searchParams.set('Keyword', keyword);
  u.searchParams.set('LocationName', location);
  u.searchParams.set('ResultsPerPage', String(perpage));
  u.searchParams.set('Page', String(page));
  const res = await fetch(u, {
    headers: {
      Host: 'data.usajobs.gov',
      'User-Agent': email,
      'Authorization-Key': key,
    },
  });
  if (!res.ok) throw new Error(`USAJOBS HTTP ${res.status}`);
  return res.json();
}

const jobs = [];
const seen = new Set();
for (let page = 1; page <= pages; page++) {
  const data = await fetchPage(page);
  const items = data?.SearchResult?.SearchResultItems ?? [];
  for (const it of items) {
    const d = it.MatchedObjectDescriptor;
    if (!d) continue;
    const url = String(d.PositionURI || '').replace(':443/', '/');
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const job = {
      title: d.PositionTitle || '',
      url,
      company: d.OrganizationName || d.DepartmentName || 'Federal Government',
      location: locationText(d),
    };
    if (d.PublicationStartDate) job.postedAt = d.PublicationStartDate;
    if (d.ApplicationCloseDate) job.closesAt = d.ApplicationCloseDate;
    const sal = salaryOf(d.PositionRemuneration);
    if (sal) job.salary = sal;
    if (d.QualificationSummary) job.description = String(d.QualificationSummary).slice(0, 6000);
    if (!job.title || !/^https:/i.test(job.url)) continue;
    jobs.push(job);
  }
  if (items.length < perpage) break;
}
process.stdout.write(JSON.stringify(jobs));
