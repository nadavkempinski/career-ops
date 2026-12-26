#!/usr/bin/env node

/**
 * scan-linkedin.mjs — Apify LinkedIn Jobs Scraper integration
 *
 * Searches LinkedIn for GRC/InfoSec roles via Apify's LinkedIn Jobs Scraper actor.
 * Applies the same title filters and dedup logic as scan.mjs, then appends
 * new offers to data/pipeline.md and data/scan-history.tsv.
 *
 * Prerequisites:
 *   1. Create a free Apify account at https://apify.com
 *   2. Get your API token from https://console.apify.com/account/integrations
 *   3. Add APIFY_TOKEN=your_token_here to your .env file
 *
 * Usage:
 *   node scan-linkedin.mjs              # run all configured queries
 *   node scan-linkedin.mjs --dry-run   # preview without writing files
 *   node scan-linkedin.mjs --query "GRC Manager"  # run a single ad-hoc query
 */

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'fs';
import { loadYaml } from './lib/yaml-document.mjs';
import { config as loadEnv } from 'dotenv';

loadEnv();

// ── Config ───────────────────────────────────────────────────────────

const PORTALS_PATH = 'portals.yml';
const SCAN_HISTORY_PATH = 'data/scan-history.tsv';
const PIPELINE_PATH = 'data/pipeline.md';
const APPLICATIONS_PATH = 'data/applications.md';

const APIFY_BASE = 'https://api.apify.com/v2';

// Default actor — bebity/linkedin-jobs-scraper is well-maintained and reliable.
// Override in portals.yml: linkedin_search.apify_actor
const DEFAULT_ACTOR = 'bebity~linkedin-jobs-scraper';

// How long to wait for Apify runs to complete (ms). LinkedIn scrapes can be slow.
const RUN_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const POLL_INTERVAL_MS = 5_000;        // poll every 5s

mkdirSync('data', { recursive: true });

// ── Apify API helpers ────────────────────────────────────────────────

async function apifyFetch(path, opts = {}) {
  const token = process.env.APIFY_TOKEN;
  const sep = path.includes('?') ? '&' : '?';
  const url = `${APIFY_BASE}${path}${sep}token=${token}`;
  const res = await fetch(url, opts);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Apify API ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

async function startRun(actorId, input) {
  const result = await apifyFetch(`/acts/${actorId}/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return { runId: result.data.id, datasetId: result.data.defaultDatasetId };
}

async function pollUntilDone(actorId, runId) {
  const deadline = Date.now() + RUN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const result = await apifyFetch(`/acts/${actorId}/runs/${runId}`);
    const status = result.data.status;
    if (status === 'SUCCEEDED') return true;
    if (status === 'FAILED' || status === 'ABORTED' || status === 'TIMED-OUT') {
      throw new Error(`Run ${runId} ended with status: ${status}`);
    }
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
  }
  throw new Error(`Run ${runId} timed out after ${RUN_TIMEOUT_MS / 1000}s`);
}

async function fetchDatasetItems(datasetId) {
  const result = await apifyFetch(`/datasets/${datasetId}/items?limit=200&clean=true`);
  // Apify returns array directly for dataset items
  return Array.isArray(result) ? result : (result.data?.items || []);
}

// ── Normalize job fields ─────────────────────────────────────────────
// Different LinkedIn scraper actors use different field names.
// This covers the most common variants across bebity, curious_coder, and Apify's own actors.

function normalizeJob(item) {
  const title =
    item.title || item.jobTitle || item.position || item.name || '';

  const company =
    item.companyName || item.company || item.employer ||
    item.company_name || item.organizationName || '';

  const location =
    item.location || item.jobLocation || item.place || '';

  const url =
    item.jobUrl || item.url || item.link || item.applyUrl ||
    item.jobLink || item.externalUrl || '';

  return { title, company, location, url };
}

// ── Title filter (same logic as scan.mjs) ────────────────────────────

function buildTitleFilter(titleFilter) {
  const positive = (titleFilter?.positive || []).map(k => k.toLowerCase());
  const negative = (titleFilter?.negative || []).map(k => k.toLowerCase());

  return (title) => {
    const lower = title.toLowerCase();
    const hasPositive = positive.length === 0 || positive.some(k => lower.includes(k));
    const hasNegative = negative.some(k => lower.includes(k));
    return hasPositive && !hasNegative;
  };
}

// ── Dedup (mirrors scan.mjs logic) ───────────────────────────────────

function loadSeenUrls() {
  const seen = new Set();

  if (existsSync(SCAN_HISTORY_PATH)) {
    const lines = readFileSync(SCAN_HISTORY_PATH, 'utf-8').split('\n');
    for (const line of lines.slice(1)) {
      const url = line.split('\t')[0];
      if (url) seen.add(url);
    }
  }

  if (existsSync(PIPELINE_PATH)) {
    const text = readFileSync(PIPELINE_PATH, 'utf-8');
    for (const match of text.matchAll(/- \[[ x]\] (https?:\/\/\S+)/g)) {
      seen.add(match[1]);
    }
  }

  if (existsSync(APPLICATIONS_PATH)) {
    const text = readFileSync(APPLICATIONS_PATH, 'utf-8');
    for (const match of text.matchAll(/https?:\/\/[^\s|)]+/g)) {
      seen.add(match[0]);
    }
  }

  return seen;
}

function loadSeenCompanyRoles() {
  const seen = new Set();
  if (existsSync(APPLICATIONS_PATH)) {
    const text = readFileSync(APPLICATIONS_PATH, 'utf-8');
    for (const match of text.matchAll(/\|[^|]+\|[^|]+\|\s*([^|]+)\s*\|\s*([^|]+)\s*\|/g)) {
      const company = match[1].trim().toLowerCase();
      const role = match[2].trim().toLowerCase();
      if (company && role && company !== 'company') {
        seen.add(`${company}::${role}`);
      }
    }
  }
  return seen;
}

// ── Pipeline + history writers (same as scan.mjs) ────────────────────

function appendToPipeline(offers) {
  if (offers.length === 0) return;

  let text = readFileSync(PIPELINE_PATH, 'utf-8');
  const marker = '## Pendientes';
  const idx = text.indexOf(marker);

  if (idx === -1) {
    const procIdx = text.indexOf('## Procesadas');
    const insertAt = procIdx === -1 ? text.length : procIdx;
    const block = `\n${marker}\n\n` + offers.map(o =>
      `- [ ] ${o.url} | ${o.company} | ${o.title} [LinkedIn]`
    ).join('\n') + '\n\n';
    text = text.slice(0, insertAt) + block + text.slice(insertAt);
  } else {
    const afterMarker = idx + marker.length;
    const nextSection = text.indexOf('\n## ', afterMarker);
    const insertAt = nextSection === -1 ? text.length : nextSection;

    const block = '\n' + offers.map(o =>
      `- [ ] ${o.url} | ${o.company} | ${o.title} [LinkedIn]`
    ).join('\n') + '\n';
    text = text.slice(0, insertAt) + block + text.slice(insertAt);
  }

  writeFileSync(PIPELINE_PATH, text, 'utf-8');
}

function appendToScanHistory(offers, date) {
  if (!existsSync(SCAN_HISTORY_PATH)) {
    writeFileSync(SCAN_HISTORY_PATH, 'url\tfirst_seen\tportal\ttitle\tcompany\tstatus\n', 'utf-8');
  }

  const lines = offers.map(o =>
    `${o.url}\t${date}\tlinkedin-apify\t${o.title}\t${o.company}\tadded`
  ).join('\n') + '\n';

  appendFileSync(SCAN_HISTORY_PATH, lines, 'utf-8');
}

// ── Build Apify input per actor ───────────────────────────────────────
// The input format varies by actor. We normalise here so portals.yml
// can stay simple (just {query, location, datePosted}).
// Field names below match each actor's real input schema on Apify:
//   curious_coder/linkedin-jobs-scraper -> keywords (string), location, datePosted, limitPerSource
//   bebity/linkedin-jobs-scraper         -> titles[], locations[], rows, publishedAt

function buildActorInput(actorId, queryConfig, maxResults) {
  const { query, location = '', datePosted = 'pastWeek' } = queryConfig;

  // bebity~linkedin-jobs-scraper format
  if (actorId.startsWith('bebity')) {
    const publishedAt =
      { past24Hours: 'r86400', pastDay: 'r86400', 'past-day': 'r86400',
        pastWeek: 'r604800', 'past-week': 'r604800',
        pastMonth: 'r2592000', 'past-month': 'r2592000' }[datePosted] || 'r604800';
    return {
      titles: [query],
      locations: location ? [location] : [],
      rows: maxResults,
      publishedAt,
    };
  }

  // curious_coder~linkedin-jobs-scraper format
  if (actorId.includes('curious_coder')) {
    const d = {
      'past-week': 'pastWeek', pastWeek: 'pastWeek',
      'past-day': 'past24Hours', past24Hours: 'past24Hours',
      'past-month': 'pastMonth', pastMonth: 'pastMonth',
      anyTime: 'anyTime',
    }[datePosted] || 'pastWeek';
    return {
      keywords: query,
      location,
      datePosted: d,
      limitPerSource: maxResults,
    };
  }

  // Generic fallback — works with most actors
  return {
    searchQueries: [`${query}${location ? ' ' + location : ''}`],
    location,
    maxResults,
    datePosted,
  };
}

// ── Main ─────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const adhocQueryIdx = args.indexOf('--query');
  const adhocQuery = adhocQueryIdx !== -1 ? args[adhocQueryIdx + 1] : null;

  // 1. Check token
  const token = process.env.APIFY_TOKEN;
  if (!token || token === 'your_apify_token_here') {
    console.error([
      'Error: APIFY_TOKEN not set.',
      '',
      'To set up LinkedIn scanning:',
      '  1. Create a free account at https://apify.com',
      '  2. Get your token at https://console.apify.com/account/integrations',
      '  3. Add APIFY_TOKEN=your_token to your .env file',
      '',
      'Free Apify tier: ~$5 of compute credits/month (enough for ~100 job scans).',
    ].join('\n'));
    process.exit(1);
  }

  // 2. Read portals.yml
  if (!existsSync(PORTALS_PATH)) {
    console.error('Error: portals.yml not found.');
    process.exit(1);
  }

  const config = loadYaml(readFileSync(PORTALS_PATH, 'utf-8'));
  const linkedinConfig = config.linkedin_search || {};

  if (!adhocQuery && linkedinConfig.enabled === false) {
    console.log('LinkedIn scan is disabled in portals.yml (linkedin_search.enabled: false).');
    console.log('Set enabled: true to activate it.');
    process.exit(0);
  }

  // Apify's REST API only accepts "owner~actor" in URLs; a "owner/actor"
  // value in portals.yml 404s, so normalise it here.
  const actorId = (linkedinConfig.apify_actor || DEFAULT_ACTOR).replace('/', '~');
  const maxResults = linkedinConfig.max_results_per_query || 25;
  const titleFilter = buildTitleFilter(config.title_filter);

  // 3. Build query list
  let queries = linkedinConfig.queries || [];

  if (adhocQuery) {
    queries = [{ query: adhocQuery, location: '' }];
    console.log(`Running ad-hoc LinkedIn query: "${adhocQuery}"`);
  } else if (queries.length === 0) {
    console.error('No queries configured in portals.yml linkedin_search.queries.');
    process.exit(1);
  }

  console.log(`LinkedIn scan via Apify (${actorId})`);
  console.log(`Queries: ${queries.length} | Max results per query: ${maxResults}`);
  if (dryRun) console.log('(dry run — no files will be written)\n');

  // 4. Load dedup sets
  const seenUrls = loadSeenUrls();
  const seenCompanyRoles = loadSeenCompanyRoles();

  // 5. Start all Apify runs (parallel)
  const date = new Date().toISOString().slice(0, 10);
  const runs = [];

  console.log('\nStarting Apify runs...');
  for (const q of queries) {
    try {
      const input = buildActorInput(actorId, q, maxResults);
      const { runId, datasetId } = await startRun(actorId, input);
      const label = `${q.query}${q.location ? ` [${q.location}]` : ''}`;
      runs.push({ label, runId, datasetId, queryConfig: q });
      console.log(`  ✓ Started: ${label} (run: ${runId})`);
    } catch (err) {
      console.error(`  ✗ Failed to start: ${q.query} — ${err.message}`);
    }
  }

  if (runs.length === 0) {
    console.error('No runs started successfully.');
    process.exit(1);
  }

  // 6. Poll all runs to completion
  console.log('\nWaiting for runs to complete (this may take 1–3 minutes)...');
  const completed = [];

  await Promise.allSettled(runs.map(async (run) => {
    try {
      await pollUntilDone(actorId, run.runId);
      completed.push(run);
      console.log(`  ✓ Done: ${run.label}`);
    } catch (err) {
      console.error(`  ✗ Failed: ${run.label} — ${err.message}`);
    }
  }));

  // 7. Fetch and process results
  let totalFound = 0;
  let totalFiltered = 0;
  let totalDupes = 0;
  const newOffers = [];

  for (const run of completed) {
    let items;
    try {
      items = await fetchDatasetItems(run.datasetId);
    } catch (err) {
      console.error(`  ✗ Failed to fetch dataset ${run.datasetId}: ${err.message}`);
      continue;
    }

    for (const item of items) {
      totalFound++;
      const { title, company, location, url } = normalizeJob(item);

      if (!title || !url) continue;
      if (!url.startsWith('http')) continue;

      if (!titleFilter(title)) {
        totalFiltered++;
        continue;
      }

      if (seenUrls.has(url)) {
        totalDupes++;
        continue;
      }

      const key = `${company.toLowerCase()}::${title.toLowerCase()}`;
      if (seenCompanyRoles.has(key)) {
        totalDupes++;
        continue;
      }

      seenUrls.add(url);
      seenCompanyRoles.add(key);
      newOffers.push({ title, company, location, url, source: 'linkedin-apify' });
    }
  }

  // 8. Write results
  if (!dryRun && newOffers.length > 0) {
    appendToPipeline(newOffers);
    appendToScanHistory(newOffers, date);
  }

  // 9. Summary
  console.log(`\n${'━'.repeat(45)}`);
  console.log(`LinkedIn Scan (Apify) — ${date}`);
  console.log(`${'━'.repeat(45)}`);
  console.log(`Queries run:           ${runs.length}`);
  console.log(`Total jobs found:      ${totalFound}`);
  console.log(`Filtered by title:     ${totalFiltered} removed`);
  console.log(`Duplicates:            ${totalDupes} skipped`);
  console.log(`New offers added:      ${newOffers.length}`);

  if (newOffers.length > 0) {
    console.log('\nNew offers:');
    for (const o of newOffers) {
      console.log(`  + ${o.company} | ${o.title} | ${o.location || 'N/A'}`);
    }
    if (dryRun) {
      console.log('\n(dry run — run without --dry-run to save results)');
    } else {
      console.log(`\nResults saved to ${PIPELINE_PATH} and ${SCAN_HISTORY_PATH}`);
    }
  }

  console.log(`\n→ Run /career-ops pipeline to evaluate new offers.`);
}

main().catch(err => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
