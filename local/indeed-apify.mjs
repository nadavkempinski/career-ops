#!/usr/bin/env node
/**
 * local/indeed-apify.mjs — career-ops local parser for Indeed via Apify.
 *
 * Runs the Apify actor curious_coder/indeed-scraper and prints the jobs-json-v1
 * contract that providers/local-parser.mjs expects on stdout.
 *
 * Why a local parser: the actor returns its job link as a RELATIVE path
 * (`viewJobLink: "/viewjob?jk=<id>"`), and the apify provider plugin rejects
 * non-https URLs. This script prefixes the canonical https Indeed URL.
 *
 * Usage (from portals.yml parser.args):
 *   node local/indeed-apify.mjs --query "environmental scientist" \
 *        --location "San Diego, CA" --country us --radiusKm 25 \
 *        --postedWithinDays 14 --count 25
 *
 * Token: APIFY_TOKEN from the environment (scan.mjs loads {DATA_ROOT}/.env),
 * falling back to reading .env next to this project root.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ACTOR = 'curious_coder~indeed-scraper';
const BASE = 'https://api.apify.com/v2';
const TIMEOUT_MS = 240_000;

function flag(name, fallback = undefined) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? fallback : v;
}

function token() {
  if (process.env.APIFY_TOKEN) return process.env.APIFY_TOKEN.trim();
  try {
    const env = readFileSync(join(ROOT, '.env'), 'utf8');
    const line = env.split(/\r?\n/).find(l => /^\s*APIFY_TOKEN\s*=/.test(l));
    if (line) return line.split('=').slice(1).join('=').trim().replace(/^['"]|['"]$/g, '');
  } catch { /* no .env */ }
  return '';
}

function buildInput() {
  const input = {
    country: flag('country', 'us'),
  };
  const query = flag('query');
  const location = flag('location');
  if (query) input.query = query;
  if (location) input.location = location;
  const radius = Number(flag('radiusKm', '25'));
  if (Number.isFinite(radius)) input.radiusKm = radius;
  const days = flag('postedWithinDays');
  if (days) input.postedWithinDays = String(days);   // enum: "1" | "3" | "7" | "14"
  const count = Number(flag('count'));
  if (Number.isFinite(count) && count > 0) input.count = count;
  return input;
}

function salaryText(s) {
  if (!s || s.min == null && s.max == null) return '';
  const cur = s.currencyCode === 'USD' ? '$' : (s.currencyCode ? s.currencyCode + ' ' : '');
  const num = (n) => Math.round(Number(n) * (s.type === 'HOUR' ? 1 : 1)).toLocaleString('en-US');
  const unit = s.type === 'HOUR' ? '/hr' : s.type === 'MONTH' ? '/mo' : '/yr';
  if (s.min != null && s.max != null && s.min !== s.max) return `${cur}${num(s.min)}–${num(s.max)}${unit}`;
  return `${cur}${num(s.min ?? s.max)}${unit}`;
}

function toJob(it) {
  const id = it.id || (it.viewJobLink && new URLSearchParams(it.viewJobLink.split('?')[1] || '').get('jk')) || '';
  if (!id) return null;
  const company = it.companyDetails?.name || it.jobSourceName || '';
  const place = it.formattedLocation
    || [it.jobLocationCity, it.jobLocationState].filter(Boolean).join(', ')
    || it.location?.fullAddress || '';
  const job = {
    title: it.title || it.displayTitle || '',
    url: `https://www.indeed.com/viewjob?jk=${encodeURIComponent(id)}`,
    company,
    location: place,
  };
  const posted = Number(it.pubDate);
  if (Number.isFinite(posted) && posted > 0) job.postedAt = posted;   // epoch ms
  if (it.jobTypes?.length) job.employmentType = it.jobTypes.join(', ');
  const sal = salaryText(it.salary);
  if (sal) job.salary = sal;
  if (it.originalApplyUrl) job.employerUrl = it.originalApplyUrl;
  if (it.jobDescription && typeof it.jobDescription === 'string') {
    job.description = it.jobDescription.slice(0, 20000);
  }
  return job;
}

async function main() {
  const t = token();
  if (!t) {
    console.error('indeed-apify: APIFY_TOKEN not set (add it to .env)');
    process.exit(1);
  }
  const input = buildInput();
  const url = `${BASE}/acts/${ACTOR}/run-sync-get-dataset-items?token=${encodeURIComponent(t)}&timeoutSecs=240`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    console.error(`indeed-apify: Apify ${res.status} ${body.slice(0, 300)}`);
    process.exit(1);
  }
  const items = await res.json();
  if (!Array.isArray(items)) {
    console.error('indeed-apify: unexpected Apify response (not an array)');
    process.exit(1);
  }
  const jobs = items.map(toJob).filter(j => j && j.title && j.url);
  process.stdout.write(JSON.stringify(jobs));
}

main().catch((err) => {
  console.error(`indeed-apify: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
