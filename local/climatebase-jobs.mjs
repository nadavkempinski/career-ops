#!/usr/bin/env node
/**
 * local/climatebase-jobs.mjs — career-ops local parser for Climatebase.
 *
 * climatebase.org itself sits behind a Cloudflare Turnstile challenge (403 for
 * any plain HTTP client), so the jobs directory page cannot be fetched. The
 * directory is powered by Climatebase's own public Algolia index, which the
 * site's browser bundle calls directly:
 *
 *   app id   : 8PSNFFQTXQ
 *   index    : Job_production
 *   search key: d2ebe27d3cc3d35fea04da7b1b0718a8  (public search-only key,
 *               shipped in webpack chunk 87844 of the /jobs bundle)
 *
 * That index is a public, no-auth JSON API returning the full posting record
 * (title, employer, locations + _geoloc, description, salary, activation date,
 * experience level, job type). Two passes per keyword mirror what the site
 * itself does on /jobs:
 *
 *   1. geo pass    — insideBoundingBox around San Diego (the site uses a
 *                    bounding box for a metro/state filter)
 *   2. remote pass — facetFilters remote_preferences:Remote + countries:United States
 *                    (the legacy `remote:true` attribute is stale — last
 *                    populated 2024 — so filter on remote_preferences instead)
 *   3. JD-remote pass — US postings tagged Hybrid or In-person whose posting
 *                    TEXT says the role can be remote ("fully remote",
 *                    "remote or hybrid", "work from home", "remote position",
 *                    …). Climatebase's `remote_preferences` tag only reflects
 *                    what the employer picked at posting time, and many
 *                    hybrid-tagged postings explicitly allow remote. Query is
 *                    `<keyword> remote` (Algolia requires every query word to
 *                    match the record, so this pre-filters to postings that
 *                    mention remote anywhere), then the JD is screened for
 *                    remote-work phrasing and rejected when that phrasing sits
 *                    next to a negation ("not a remote position", "no remote",
 *                    "Onsite 80% / Remote 20%"). Matched jobs are emitted with
 *                    location "Remote (per JD)" and remoteEvidence = the phrase.
 *
 * All passes require active:true + employer_has_approval:true (the site's own
 * default list filter) and activation_date_i > now - --days (day-granularity
 * epoch seconds).
 *
 * Usage (from portals.yml parser.args):
 *   node local/climatebase-jobs.mjs --keyword environmental --keyword "data analyst" \
 *        --days 30 [--bbox "33.55,-117.65,33.05,-116.55"] [--max-pages 4] \
 *        [--no-remote] [--no-jd-remote]
 *
 * Prints a jobs-json-v1 array on stdout.
 */

const APP_ID = '8PSNFFQTXQ';
const API_KEY = 'd2ebe27d3cc3d35fea04da7b1b0718a8';
const INDEX = 'Job_production';
const SEARCH_URL = `https://${APP_ID}-dsn.algolia.net/1/indexes/${INDEX}/query`;

// San Diego County + a commute-reasonable margin: [NE lat, NE lng, SW lat, SW lng]
// (Oceanside/Carlsbad 33.2–33.4 N, Escondido 33.1, Alpine 32.8, Imperial Beach 32.58).
// Los Angeles (34.05) and the Inland Empire (34.0+) sit outside it.
const DEFAULT_BBOX = '33.55,-117.65,33.05,-116.55';
const DEFAULT_DAYS = 30;
const DEFAULT_MAX_PAGES = 4;
const HITS_PER_PAGE = 100;

const ACTIVE = ['active:true', 'employer_has_approval:true'];
const ATTRS = [
  'id', 'title', 'name_of_employer', 'locations', 'job_types', 'remote_preferences',
  'salary_from', 'salary_to', 'salary_period', 'activation_date', 'activation_date_i',
  'sectors', 'experience_levels', 'employer_id', 'logo', 'description', 'how_to_apply',
];

function flagAll(name) {
  const out = [];
  const p = `--${name}`;
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] !== p) continue;
    const v = process.argv[i + 1];
    if (v !== undefined && !v.startsWith('--')) out.push(v);
  }
  return out;
}

function flag(name, fallback) {
  const vals = flagAll(name);
  return vals.length ? vals[vals.length - 1] : fallback;
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function htmlToText(html) {
  if (!html || typeof html !== 'string') return '';
  const withBreaks = html
    .replace(/<\s*(br|hr)\s*\/?\s*>/gi, '\n')
    .replace(/<\s*\/\s*(p|div|li|tr|h[1-6]|ul|ol|section)\s*>/gi, '\n')
    .replace(/<\s*li[^>]*>/gi, '\n- ')
    .replace(/<[^>]+>/g, '');
  return decodeEntities(withBreaks)
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function slugify(title) {
  return String(title || '').toLowerCase().replace(/[^a-z0-9]/g, '-');
}

const EMP_TYPE = {
  'Full time role': 'full_time',
  'Part time role': 'part_time',
  'Contract position': 'contract',
  'Internship': 'internship',
};

function workplaceOf(prefs) {
  const p = Array.isArray(prefs) ? prefs : [];
  if (p.includes('Remote')) return 'remote';
  if (p.includes('Hybrid')) return 'hybrid';
  if (p.includes('In-person')) return 'onsite';
  return undefined;
}

function salaryText(raw) {
  const from = raw.salary_from == null || raw.salary_from === '' ? null : Number(raw.salary_from);
  const to = raw.salary_to == null || raw.salary_to === '' ? null : Number(raw.salary_to);
  if ((from == null || !Number.isFinite(from)) && (to == null || !Number.isFinite(to))) return '';
  const fmt = (n) => '$' + Math.round(n).toLocaleString('en-US');
  const amount = from != null && to != null && from !== to ? `${fmt(from)} – ${fmt(to)}`
    : fmt(from ?? to);
  return raw.salary_period ? `${amount} / ${raw.salary_period}` : amount;
}

// --- JD remote-work evidence ------------------------------------------------
// The employer-chosen `remote_preferences` tag is often Hybrid while the JD
// itself says the role can be done remotely. These patterns match ARRANGEMENT
// phrasing only, so "remote sensing", "remote sites", "remote monitoring" and
// "remote communities" don't count.
const REMOTE_POS = /\b(fully remote|fully-remote|100% remote|100 percent remote|remote position|remote role|remote work arrangement|remote work environment|remote work|work remotely|work from home|work-from-home|remote-friendly|remote friendly|remote\/hybrid|hybrid\/remote|remote or hybrid|hybrid or remote|hybrid or fully remote|open to remote|remote candidates?|remote opportunity|remote employment|remote-first|remote first|remote eligible|remote-eligible|eligible for remote|remote options?|remote flexibility|remote arrangements?|remote within|remote employees?|remote team member|work from anywhere|may work remotely|can work remotely|ability to work remotely|telecommut\w*)/i;

// Negation / partial-remote markers inside the evidence window. The
// "Onsite 80% / Remote 20%" shape is a Hitachi-style field that states a small
// remote allowance, not a remote-eligible posting.
const REMOTE_NEG = /\b(not|no|cannot|can't|can not|unable|won'?t|will not|ineligible|not eligible|not available|not offering|not considered|not permitted|not allowed|unlikely|limited to local|must reside|must live within|within \d+ miles|ability to (?:work|be) remotely)\b|\bonsite\s*\d+\s*%|remote\s*\d+\s*%|hybrid\s*[–—-]\s*onsite/i;

/**
 * Returns the remote-work phrase the posting text supports, or null.
 * @param {string} text plain-text (HTML-stripped) posting body
 */
function remoteJdEvidence(text) {
  if (!text || typeof text !== 'string') return null;
  const m = REMOTE_POS.exec(text);
  if (!m) return null;
  const ctx = text.slice(Math.max(0, m.index - 150), m.index + m[0].length + 180);
  if (REMOTE_NEG.test(ctx)) return null;
  return m[0];
}

function toJob(hit, opts = {}) {
  const id = hit && hit.id != null ? String(hit.id) : '';
  const title = typeof hit.title === 'string' ? hit.title.trim() : '';
  if (!id || !title) return null;
  const places = Array.isArray(hit.locations)
    ? hit.locations.filter((l) => typeof l === 'string' && l.trim()).map((l) => l.trim())
    : [];
  const remote = Array.isArray(hit.remote_preferences) && hit.remote_preferences.includes('Remote');
  const jdRemote = remote ? null : (opts.jdRemote || null);

  const job = {
    title,
    url: `https://climatebase.org/job/${encodeURIComponent(id)}/${encodeURIComponent(slugify(title))}?source=jobs_directory_algolia`,
    company: typeof hit.name_of_employer === 'string' ? hit.name_of_employer.trim() : '',
    // scan.mjs's location gate blocks other states by city name, so a Remote
    // posting is reported as "Remote" rather than "<city>, ST, US" (its listed
    // city is the employer's HQ, not where the role is done).
    location: remote ? 'Remote' : jdRemote ? 'Remote (per JD)' : places.join(' / '),
    externalId: id,
    listingIdentity: { ats_provider: 'climatebase', board_slug: 'climatebase', posting_id: id },
  };
  if (places.length) job.locations = places;
  if (jdRemote) {
    job.remoteEvidence = jdRemote;
    if (Array.isArray(hit.remote_preferences) && hit.remote_preferences.length) {
      job.remotePreferences = hit.remote_preferences;
    }
  }

  const actMs = Number(hit.activation_date_i) > 0 ? Number(hit.activation_date_i) * 1000
    : (hit.activation_date ? Date.parse(hit.activation_date) : NaN);
  if (Number.isFinite(actMs) && actMs > 0) job.postedAt = actMs;

  const emp = Array.isArray(hit.job_types) ? hit.job_types.map((t) => EMP_TYPE[t]).find(Boolean) : undefined;
  if (emp) job.employmentType = emp;
  const wp = workplaceOf(hit.remote_preferences);
  if (wp) job.workplaceType = jdRemote ? 'remote' : wp;

  const sal = salaryText(hit);
  if (sal) job.salary = sal;

  const desc = htmlToText(hit.description);
  if (desc) job.description = desc;

  return job;
}

async function query(body) {
  const res = await fetch(SEARCH_URL, {
    method: 'POST',
    headers: {
      'x-algolia-application-id': APP_ID,
      'x-algolia-api-key': API_KEY,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Climatebase/Algolia HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  const json = await res.json();
  if (!json || !Array.isArray(json.hits)) {
    const got = json && typeof json === 'object' ? Object.keys(json).join(', ') : typeof json;
    throw new Error(`climatebase: unexpected Algolia response — expected hits[], got: [${got}]`);
  }
  return json;
}

async function runPass(label, keywords, passFilters, { since, bbox, maxPages, querySuffix = '', screen = null }) {
  const jobs = [];
  const warnings = [];
  for (const kw of keywords) {
    for (let page = 0; page < maxPages; page++) {
      const body = {
        query: querySuffix ? `${kw} ${querySuffix}` : kw,
        hitsPerPage: HITS_PER_PAGE,
        page,
        facetFilters: passFilters,
        numericFilters: [`activation_date_i > ${since}`],
        attributesToRetrieve: ATTRS,
        attributesToHighlight: [],
        analytics: false,
      };
      if (bbox) body.insideBoundingBox = bbox;
      let json;
      try {
        json = await query(body);
      } catch (err) {
        warnings.push(`${label} "${kw}" page ${page + 1}: ${err instanceof Error ? err.message : String(err)}`);
        break;
      }
      for (const hit of json.hits) {
        const opts = {};
        if (screen) {
          const desc = htmlToText(hit.description);
          const evidence = screen(desc);
          if (!evidence) continue;
          opts.jdRemote = evidence;
        }
        const job = toJob(hit, opts);
        if (job) jobs.push(job);
      }
      const nbPages = Number(json.nbPages) || 0;
      if (json.hits.length < HITS_PER_PAGE || page + 1 >= nbPages) break;
    }
  }
  return { jobs, warnings };
}

async function main() {
  const keywords = flagAll('keyword').filter(Boolean);
  if (!keywords.length) {
    console.error('climatebase-jobs: at least one --keyword is required');
    process.exit(1);
  }
  const days = Number(flag('days', String(DEFAULT_DAYS)));
  const maxPages = Math.max(1, Math.min(Number(flag('max-pages', String(DEFAULT_MAX_PAGES))) || DEFAULT_MAX_PAGES, 10));
  const bboxRaw = flag('bbox', DEFAULT_BBOX);
  const includeRemote = !hasFlag('no-remote');
  const includeJdRemote = !hasFlag('no-jd-remote');
  const since = Math.floor(Date.now() / 1000) - (Number.isFinite(days) && days > 0 ? days : DEFAULT_DAYS) * 86400;

  let bbox = null;
  if (bboxRaw && bboxRaw !== 'none') {
    const parts = bboxRaw.split(',').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
      console.error(`climatebase-jobs: bad --bbox "${bboxRaw}" (want "NElat,NElng,SWlat,SWlng")`);
      process.exit(1);
    }
    // Algolia wants [[latNE, lngNE, latSW, lngSW]]
    bbox = [[parts[0], parts[1], parts[2], parts[3]]];
  }

  const all = [];
  const warnings = [];
  let passes = 0, failed = 0;

  if (bbox) {
    passes++;
    const r = await runPass('geo', keywords, [ACTIVE], { since, bbox, maxPages });
    all.push(...r.jobs);
    warnings.push(...r.warnings);
    if (keywords.every((kw) => r.warnings.some((w) => w.includes(`geo "${kw}" page 1`)))) failed++;
  }
  if (includeRemote) {
    passes++;
    const r = await runPass('remote', keywords,
      [ACTIVE, ['countries:United States'], ['remote_preferences:Remote']],
      { since, bbox: null, maxPages });
    all.push(...r.jobs);
    warnings.push(...r.warnings);
    if (keywords.every((kw) => r.warnings.some((w) => w.includes(`remote "${kw}" page 1`)))) failed++;
  }
  if (includeJdRemote) {
    passes++;
    // US postings tagged Hybrid/In-person whose posting text allows remote.
    // `query: "<kw> remote"` requires both words to match the record (Algolia
    // default: every query word must match), which keeps this pass cheap;
    // remoteJdEvidence() then confirms the JD really offers remote work.
    const r = await runPass('jd-remote', keywords,
      [ACTIVE, ['countries:United States'], ['remote_preferences:Hybrid', 'remote_preferences:In-person']],
      { since, bbox: null, maxPages, querySuffix: 'remote', screen: remoteJdEvidence });
    all.push(...r.jobs);
    warnings.push(...r.warnings);
    if (keywords.every((kw) => r.warnings.some((w) => w.includes(`jd-remote "${kw}" page 1`)))) failed++;
  }

  if (warnings.length) console.error('climatebase-jobs: ' + warnings.slice(0, 5).join(' | '));
  if (passes > 0 && failed >= passes) {
    console.error('climatebase-jobs: every pass failed');
    process.exit(1);
  }

  // de-dupe by Climatebase job id (a job can surface in both passes / keywords)
  const seen = new Set();
  const out = all.filter((j) => (seen.has(j.externalId) ? false : (seen.add(j.externalId), true)));
  process.stdout.write(JSON.stringify(out));
}

main().catch((err) => {
  console.error(`climatebase-jobs: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
