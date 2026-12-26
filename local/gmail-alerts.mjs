#!/usr/bin/env node
/**
 * local/gmail-alerts.mjs — read-only Gmail label intake + local archive for job-alert email.
 *
 * Reads ONE Gmail label (default "Job Search") through the Gmail API with the
 * `gmail.readonly` scope, and for every message not seen before:
 *
 *   1. archives it under data/job-alerts/archive/<YYYY-MM-DD>/ as
 *        <id>_<slug>.eml  — the raw original message (fidelity copy)
 *        <id>_<slug>.txt  — headers (From/To/Subject/Date) + readable body
 *   2. extracts job links: LinkedIn alert links (lib/linkedin-import.mjs, same
 *      parser as `linkedin-import.mjs`), Indeed jk links, Climatebase job links
 *   3. appends the new ones to data/pipeline.md (appendToPipeline, canonical
 *      dedupe + lock) and data/scan-history.tsv (source: gmail-alert)
 *   4. fills LinkedIn placeholder rows ("LinkedIn | Job alert") from LinkedIn's
 *      public guest endpoint (title / company / location)
 *   5. writes data/job-alerts/last-run.json — the per-email report the daily
 *      cron job reads: sender, subject, date, archive paths, jobs with scores
 *      filled in by the agent afterwards.
 *
 * SECURITY: the only Gmail calls made are GET messages.list / messages.get on
 * users/me plus the OAuth token refresh. No labels/messages are modified, and
 * the label is a hard CLI/env setting (JOB_ALERT_LABEL, default "Job Search").
 *
 * Usage:
 *   node local/gmail-alerts.mjs                # ingest new mail from the label
 *   node local/gmail-alerts.mjs --dry-run      # show what would happen, write nothing
 *   node local/gmail-alerts.mjs --json         # machine summary on stdout
 *   node local/gmail-alerts.mjs --days 30      # lookback window (default 14)
 *   node local/gmail-alerts.mjs --label "Job Search"
 *   node local/gmail-alerts.mjs --file x.eml   # parse a local email file, no Gmail call
 *   node local/gmail-alerts.mjs --no-enrich    # skip the LinkedIn guest lookup
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCareerOpsRoot, resolvePipelinePath, resolveTrackerPath } from '../path-resolver.mjs';
import { planLinkedInImport, linkedInOffers } from '../lib/linkedin-import.mjs';
import { appendToPipeline, appendToScanHistory } from '../scan.mjs';
import { withPipelineLock } from '../pipeline-lock.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DATA_ROOT = getCareerOpsRoot();
const ALERTS_DIR = join(DATA_ROOT, 'data', 'job-alerts');
const ARCHIVE_DIR = join(ALERTS_DIR, 'archive');
const STATE_PATH = join(ALERTS_DIR, 'gmail-state.json');
const LAST_RUN_PATH = join(ALERTS_DIR, 'last-run.json');
const PIPELINE_PATH = resolvePipelinePath(DATA_ROOT);
const TRACKER_PATH = resolveTrackerPath(DATA_ROOT);

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const DEFAULT_LABEL = 'Job Search';
const DEFAULT_DAYS = 14;

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const opt = (f, d) => { const i = args.indexOf(f); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const HELP = `Read-only Gmail job-alert intake + local archive.

  node local/gmail-alerts.mjs [--dry-run] [--json] [--days N] [--label NAME]
                              [--imap | --oauth] [--file path.eml] [--no-enrich]

Transport is auto-selected: IMAP (app password on a dedicated mailbox) when
GMAIL_IMAP_USER + GMAIL_IMAP_APP_PASSWORD are set, otherwise the Gmail API
(OAuth, gmail.readonly). Use --imap / --oauth to force one.

Environment (.env): GMAIL_IMAP_USER, GMAIL_IMAP_APP_PASSWORD   (IMAP path)
                    GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN (OAuth path)
                    JOB_ALERT_LABEL (optional, default "Job Search")
`;
if (has('--help') || has('-h')) { console.log(HELP); process.exit(0); }

// ── .env ────────────────────────────────────────────────────────────────────
function loadEnv() {
  const p = join(ROOT, '.env');
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(m[1] in process.env)) process.env[m[1]] = v;
  }
}
loadEnv();

const LABEL = opt('--label', process.env.JOB_ALERT_LABEL || DEFAULT_LABEL);
const DAYS = Math.max(1, Number(opt('--days', DEFAULT_DAYS)) || DEFAULT_DAYS);
const DRY_RUN = has('--dry-run');
const JSON_OUT = has('--json');
const FILE = opt('--file', null);
const ENRICH = !has('--no-enrich');
const IMAP_CREDS = Boolean(process.env.GMAIL_IMAP_USER && process.env.GMAIL_IMAP_APP_PASSWORD);
const USE_IMAP = has('--imap') || (!has('--oauth') && IMAP_CREDS);

// ── helpers ─────────────────────────────────────────────────────────────────
const slug = (s, n = 40) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, n) || 'mail';
const b64url = (s) => Buffer.from(s, 'base64url').toString('utf8');
const decodeEntities = (s) => s
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'")
  .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)));

function htmlToText(html) {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, text) => {
        const label = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        return `${label}\n${href}`;
      })
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h[1-6]|table)>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  ).replace(/[ \t]+/g, ' ').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Pull text/plain and text/html out of a Gmail message payload. */
function collectBodies(payload, acc = { plain: [], html: [] }) {
  if (!payload) return acc;
  const mime = String(payload.mimeType || '').toLowerCase();
  const data = payload.body?.data;
  if (data && mime === 'text/plain') acc.plain.push(b64url(data));
  if (data && mime === 'text/html') acc.html.push(b64url(data));
  for (const p of payload.parts || []) collectBodies(p, acc);
  return acc;
}

function headerMap(headers = []) {
  const out = {};
  for (const h of headers) if (h?.name) out[h.name.toLowerCase()] = h.value || '';
  return out;
}

function parseAddress(from = '') {
  const m = from.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (m) return { name: m[1].trim() || m[2].trim(), email: m[2].trim() };
  return { name: from.trim(), email: from.trim() };
}

function parseIndeedLinks(text) {
  const ids = new Map();
  for (const m of text.matchAll(/jk=([0-9a-f]{16})\b/gi)) ids.set(m[1].toLowerCase(), m[1].toLowerCase());
  return [...ids.keys()].map((jk) => ({ url: `https://www.indeed.com/viewjob?jk=${jk}`, jk }));
}

function parseClimatebaseLinks(text) {
  const out = new Map();
  for (const m of text.matchAll(/https?:\/\/(?:www\.)?climatebase\.org\/job\/(\d+)\/[^\s"'<>)\]]*/gi)) {
    out.set(m[1], m[0].replace(/&amp;/g, '&').replace(/[.,;]+$/, '').split('?')[0]);
  }
  return [...out.values()].map((url) => ({ url }));
}

const ASSET_EXT = /\.(jpe?g|png|gif|svg|webp|ico|css|js|woff2?|ttf|mp4|pdf)(\?|#|$)/i;
const TRACKER_HOST = /(facebook|twitter|instagram|youtube|google|gstatic|doubleclick|mailchimp|sendgrid|hubspot|unsubscribe|list-manage|click|track|linkedin\.com\/jobs|indeed\.com|climatebase\.org)/i;

// BrenConnect (Salesforce community) post emails: the post itself is login-walled,
// but the job link inside the post text is external and public.
const BC_HOST = /(^|\.)brenconnect\.bren\.ucsb\.edu$|(^|\.)bren\.ucsb\.edu$/i;
const BC_NOISE = /(unsubscribe|list-manage|mailchimp|sendgrid|salesforce|exacttarget|marketingcloud|twitter\.com|facebook\.com|instagram\.com|youtube\.com|linkedin\.com\/(company|school|in\/|feed|jobs\/collections)|play\.google|apps\.apple)/i;

function parseBrenConnectLinks(text) {
  const out = new Map();
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>()\]]+/gi)) {
    const u = m[0].replace(/&amp;/g, '&').replace(/[.,;:]+$/, '').split('#')[0];
    let host;
    try { host = new URL(u).hostname.toLowerCase(); } catch { continue; }
    if (BC_HOST.test(host)) continue;
    if (ASSET_EXT.test(u) || BC_NOISE.test(u)) continue;
    out.set(u, true);
  }
  return [...out.keys()].slice(0, 25);
}

/** Fetch <title> / og:title / og:site_name of an external job page (title+company for the pipeline row). */
async function pageHeader(url) {
  try {
    const res = await fetch(url, {
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
      signal: AbortSignal.timeout(12000),
      redirect: 'follow',
    });
    if (!res.ok) return null;
    const h = (await res.text()).slice(0, 80000);
    const pick = (re) => { const m = re.exec(h); return m ? decodeEntities(m[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() : ''; };
    const title = pick(/<meta[^>]+(?:property|name)=["'](?:og:title|twitter:title)["'][^>]+content=["']([^"']+)["']/i)
      || pick(/<title[^>]*>([\s\S]*?)<\/title>/i);
    let company = pick(/<meta[^>]+(?:property|name)=["'](?:og:site_name|application-name)["'][^>]+content=["']([^"']+)["']/i);
    if (!company) { try { company = new URL(res.url || url).hostname.replace(/^www\./i, ''); } catch { /* keep empty */ } }
    return (title || company) ? { title: title.slice(0, 120), company: company.slice(0, 80), location: '' } : null;
  } catch {
    return null;
  }
}

// Normalized company/title for near-duplicate detection (same role, different URL).
const normField = (s) => String(s || '').toLowerCase()
  .replace(/\(.*?\)/g, ' ')
  .replace(/\b(inc|llc|ltd|corp|corporation|co|the|and|remote|hybrid|entry|level)\b\.?/g, ' ')
  .replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();

function existingTitleKeys(text) {
  const keys = new Set();
  for (const line of text.split('\n')) {
    const m = /^- \[[ x]\] (.*)$/.exec(line);
    if (!m) continue;
    const c = m[1].split(' | ');
    const processed = c[0].startsWith('#');
    const company = processed ? c[2] : c[1];
    const role = processed ? c[3] : c[2];
    if (!company || !role) continue;
    if (/^(linkedin|job alert)$/i.test(String(company).trim())) continue;
    const k = `${normField(company)}|${normField(role)}`;
    if (k !== '|') keys.add(k);
  }
  return keys;
}

function otherLinks(text, captured) {
  const out = new Set();
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>)\]]+/gi)) {
    const url = m[0].replace(/&amp;/g, '&').replace(/[.,;:]+$/, '');
    if (captured.has(url)) continue;
    if (ASSET_EXT.test(url) || TRACKER_HOST.test(url)) continue;
    if (/(job|career|position|vacanc|hiring|opening|requisition|\breq\b)/i.test(url)) out.add(url);
  }
  return [...out].slice(0, 10);
}

function seenText() {
  const read = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
  return `${read(PIPELINE_PATH)}\n${read(TRACKER_PATH)}`;
}

// ── LinkedIn public guest endpoint (title / company / location) ─────────────
async function guestHeader(id) {
  try {
    const res = await fetch(`https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${id}`, {
      headers: { 'user-agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const h = await res.text();
    const clean = (s) => (s ? decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() : '');
    const title = clean((h.match(/<h[12][^>]*top-card-layout__title[^>]*>([\s\S]*?)<\/h[12]>/i) || h.match(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/i) || [])[1]);
    const company = clean((h.match(/topcard__org-name-link[^>]*>([\s\S]*?)<\/a>/i) || [])[1]);
    const location = clean((h.match(/topcard__flavor--bullet[^>]*>([\s\S]*?)<\/span>/i) || [])[1]);
    if (!title && !company) return null;
    return { title, company, location };
  } catch {
    return null;
  }
}

// ── Gmail API (read-only) ───────────────────────────────────────────────────
async function getAccessToken() {
  const clientId = process.env.GMAIL_CLIENT_ID;
  const clientSecret = process.env.GMAIL_CLIENT_SECRET;
  const refreshToken = process.env.GMAIL_REFRESH_TOKEN;
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error('Missing GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET / GMAIL_REFRESH_TOKEN in .env');
  }
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Gmail token refresh failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  if (!data.access_token) throw new Error('Gmail token refresh returned no access_token');
  return data.access_token;
}

async function gfetch(token, path, params) {
  const u = new URL(GMAIL_API + path);
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null) u.searchParams.set(k, v);
  const res = await fetch(u, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`Gmail API ${res.status} ${path}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

async function listMessageIds(token, query) {
  const ids = [];
  let pageToken;
  do {
    const data = await gfetch(token, '/messages', { q: query, maxResults: 100, pageToken });
    for (const m of data.messages || []) ids.push(m.id);
    pageToken = data.nextPageToken;
  } while (pageToken);
  return ids;
}

// ── state ───────────────────────────────────────────────────────────────────
function loadState() {
  try { return JSON.parse(readFileSync(STATE_PATH, 'utf8')); } catch { return { processed: {} }; }
}
function saveState(state) {
  mkdirSync(ALERTS_DIR, { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

// ── per-message processing ──────────────────────────────────────────────────
function archiveMessage({ id, dateStr, subject, rawMime, readable }) {
  const dir = join(ARCHIVE_DIR, dateStr);
  mkdirSync(dir, { recursive: true });
  const base = `${id}_${slug(subject)}`;
  const emlPath = join(dir, `${base}.eml`);
  const txtPath = join(dir, `${base}.txt`);
  if (rawMime !== null) writeFileSync(emlPath, Buffer.from(rawMime, 'base64url'));
  writeFileSync(txtPath, readable);
  return {
    eml: rawMime !== null ? emlPath : null,
    text: txtPath,
  };
}

/** Normalized mail: { id, fromHeader, subject, dateHeader, bodyText, ts, rawMime } */
function mailFromGmail(msg, rawMime) {
  const headers = headerMap(msg.payload?.headers);
  const bodies = collectBodies(msg.payload);
  const bodyText = bodies.plain.length ? bodies.plain.join('\n') : htmlToText(bodies.html.join('\n'));
  const ts = msg.internalDate ? Number(msg.internalDate) : Date.parse(headers.date || '') || Date.now();
  return { id: msg.id, fromHeader: headers.from || '', subject: headers.subject || '', dateHeader: headers.date || '', bodyText, ts, rawMime };
}

function mailFromImap(entry) {
  const bodyText = entry.text && entry.text.trim() ? entry.text : htmlToText(entry.html || '');
  return {
    id: entry.id,
    fromHeader: entry.from || '',
    subject: entry.subject || '',
    dateHeader: entry.date || '',
    bodyText,
    ts: Date.parse(entry.date || '') || Date.now(),
    rawMime: entry.raw_b64 || null,
  };
}

function analyzeMail(mail, seen, dryRun) {
  // A thread forwarded by the main-account Apps Script carries the original
  // sender in an "Original-From:" line; prefer it for the report ("who sent it").
  const orig = (mail.bodyText || '').match(/^Original-From:\s*(.+)$/im);
  const from = parseAddress(orig ? orig[1].trim() : (mail.fromHeader || ''));
  const subject = mail.subject || '(no subject)';
  const dateStr = new Date(mail.ts).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });

  const text = `From: ${mail.fromHeader || ''}\nSubject: ${subject}\nDate: ${mail.dateHeader || ''}\n\n${mail.bodyText}`;
  // /comm/jobs/view/<slug>-<id> is rejected by the importer — normalize to the numeric form.
  const normText = text.replace(/\/comm\/jobs\/view\/[a-z0-9-]+-(\d{7,})/gi, '/comm/jobs/view/$1');

  // When the mail was forwarded by a personal account the From is the forwarder;
  // guess the real source from the content so the report can say who sent it.
  let source = '';
  if (/linkedin\.com\/(?:comm\/)?jobs\//i.test(normText)) source = 'LinkedIn job alerts';
  else if (/cts\.indeed\.com|indeed\.com\/(?:rc\/clk|viewjob|q-)/i.test(normText)) source = 'Indeed job alerts';
  else if (/climatebase\.org\/job\//i.test(normText)) source = 'Climatebase';
  else if (/brenconnect\.bren\.ucsb\.edu/i.test(normText)) source = 'BrenConnect digest';

  // LinkedIn (same parser as linkedin-import.mjs)
  const lk = planLinkedInImport(normText, seen, { dryRun });
  const lkOffers = linkedInOffers(lk.added, normText).map((o) => ({ ...o, source: 'gmail-alert' }));
  // LinkedIn alert bodies carry the company logo as `[image: Company]` right above the link.
  for (const o of lkOffers) {
    const img = /^\[image:\s*(.*?)\]\s*$/i.exec(o.title || '');
    if (img) { if (!o.company || o.company === 'LinkedIn') o.company = img[1]; o.title = ''; }
    if (/^\[image:/i.test(o.company || '')) o.company = 'LinkedIn';
  }
  // Indeed + Climatebase
  const indeed = parseIndeedLinks(normText).filter((j) => !seen.includes(j.jk));
  const climate = parseClimatebaseLinks(normText).filter((c) => !seen.includes(c.url));
  // BrenConnect (UCSB Bren Salesforce community) post/digest emails: external job links
  const bren = source === 'BrenConnect digest' || /brenconnect\.bren\.ucsb\.edu/i.test(normText)
    ? parseBrenConnectLinks(normText).filter((u) => !seen.includes(u)
      && !lk.added.some((j) => j.url === u) && !lk.already.some((j) => j.url === u)
      && !indeed.some((j) => j.url === u) && !climate.some((c) => c.url === u))
    : [];
  const offers = [
    ...lkOffers,
    ...indeed.map((j) => ({ url: j.url, company: '', title: '', location: '', source: 'gmail-alert' })),
    ...climate.map((c) => ({ url: c.url, company: '', title: '', location: '', source: 'gmail-alert' })),
    ...bren.map((u) => ({ url: u, company: '', title: '', location: '', source: 'gmail-alert', viaBrenConnect: true })),
  ];
  const captured = new Set([...lk.added.map((j) => j.url), ...lk.already.map((j) => j.url), ...offers.map((o) => o.url)]);
  const others = otherLinks(normText, captured);

  return { from, subject, dateStr, text, lk, offers, others, source };
}

// ── IMAP transport (Gmail app password on a dedicated mailbox) ──────────────
function fetchViaImap() {
  const script = join(dirname(fileURLToPath(import.meta.url)), 'gmail-imap-fetch.py');
  const py = process.env.PYTHON || 'python3';
  const res = spawnSync(py, [script, '--mailbox', LABEL, '--days', String(DAYS)], {
    env: { ...process.env },
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    timeout: 180000,
  });
  if (res.error) throw new Error(`IMAP helper failed to start (${py}): ${res.error.message}`);
  if (res.status !== 0) throw new Error(`IMAP fetch failed (exit ${res.status}): ${(res.stderr || res.stdout || '').trim().slice(0, 400)}`);
  let parsed;
  try { parsed = JSON.parse(res.stdout); } catch { throw new Error(`IMAP helper returned non-JSON: ${String(res.stdout).slice(0, 200)}`); }
  return parsed.messages || [];
}

// ── main ────────────────────────────────────────────────────────────────────
const run = {
  ranAt: new Date().toISOString(),
  label: LABEL,
  daysBack: DAYS,
  dryRun: DRY_RUN,
  emails: [],
  summary: { emails: 0, archived: 0, jobsFound: 0, added: 0, already: 0, errors: 0 },
};

async function main() {
  const state = loadState();
  let messages = []; // { id, mail, isFile }

  if (FILE) {
    const raw = readFileSync(FILE, 'utf8');
    const hdr = (name) => (raw.match(new RegExp(`^${name}:\\s*(.*)$`, 'im')) || [])[1]?.trim() || '';
    const body = raw.split(/\r?\n\r?\n/).slice(1).join('\n\n') || raw;
    messages.push({
      id: `file-${Date.now()}`,
      mail: { id: `file-${Date.now()}`, fromHeader: hdr('from'), subject: hdr('subject'), dateHeader: hdr('date'), bodyText: body, ts: Date.now(), rawMime: Buffer.from(raw, 'utf8').toString('base64url') },
      isFile: true,
    });
  } else if (USE_IMAP) {
    const fresh = fetchViaImap().filter((m) => !state.processed?.[m.id]);
    for (const entry of fresh) messages.push({ id: entry.id, mail: mailFromImap(entry), isFile: false });
  } else {
    const token = await getAccessToken();
    const q = `label:"${LABEL}" newer_than:${DAYS}d`;
    const ids = await listMessageIds(token, q);
    const fresh = ids.filter((id) => !state.processed?.[id]);
    for (const id of fresh) {
      const msg = await gfetch(token, `/messages/${encodeURIComponent(id)}`, { format: 'full' });
      let rawMime = null;
      if (!DRY_RUN) {
        try {
          const rawResp = await gfetch(token, `/messages/${encodeURIComponent(id)}`, { format: 'raw' });
          rawMime = rawResp.raw || null;
        } catch { /* archive the readable copy even if the raw fetch fails */ }
      }
      messages.push({ id, mail: mailFromGmail(msg, rawMime), isFile: false });
    }
  }

  const seenBase = seenText();
  const titleKeys = existingTitleKeys(seenBase);
  const seenAcc = [];
  const toAppend = [];

  for (const { id, mail, isFile } of messages) {
    const a = analyzeMail(mail, seenBase + '\n' + seenAcc.join('\n'), DRY_RUN);

    // Enrich LinkedIn rows that the email could not name (placeholder company/title)
    // from LinkedIn's public guest endpoint, BEFORE anything is written.
    if (ENRICH) {
      for (const o of a.offers) {
        if (/linkedin\.com\/jobs\/view\/\d+$/i.test(o.url) && (o.company === 'LinkedIn' || !o.company || !o.title)) {
          const h = await guestHeader(o.url.split('/').pop());
          if (h) { o.title = h.title || o.title; o.company = h.company || o.company; o.location = h.location || o.location; }
        } else if (o.viaBrenConnect) {
          const h = await pageHeader(o.url);
          if (h) { o.title = o.title || h.title; o.company = o.company || h.company; o.location = o.location || h.location; }
        }
      }
    }

    // Near-duplicate guard: drop an offer whose normalized company+title is already
    // in the pipeline (pending or processed) — same role from a different URL.
    const dupUrls = new Set();
    const keptOffers = [];
    for (const o of a.offers) {
      const c = normField(o.company), t = normField(o.title);
      const usable = c && t && c !== 'linkedin';
      const k = `${c}|${t}`;
      if (usable && titleKeys.has(k)) { dupUrls.add(o.url); run.summary.nearDupSkipped = (run.summary.nearDupSkipped || 0) + 1; continue; }
      if (usable) titleKeys.add(k);
      keptOffers.push(o);
    }
    const offerByUrl = new Map(keptOffers.map((o) => [o.url, o]));
    const removedByUrl = new Map(a.offers.map((o) => [o.url, o]));
    a.offers = keptOffers;

    const readable = `${a.text}\n`;
    const archived = DRY_RUN
      ? { eml: null, text: null }
      : archiveMessage({ id, dateStr: a.dateStr, subject: a.subject, rawMime: mail.rawMime, readable });

    const lkAddedUrls = new Set(a.lk.added.map((j) => j.url));
    const jobs = [
      ...a.lk.added.map((j) => {
        const o = offerByUrl.get(j.url) || removedByUrl.get(j.url) || {};
        return {
          source: 'linkedin',
          url: j.url,
          title: o.title || '',
          company: o.company || '',
          location: o.location || '',
          status: dupUrls.has(j.url) ? 'dup-skipped' : 'added',
        };
      }),
      ...a.lk.already.map((j) => ({ source: 'linkedin', url: j.url, title: '', company: '', location: '', status: 'already' })),
      ...keptOffers.filter((o) => !lkAddedUrls.has(o.url)).map((o) => ({
        source: o.viaBrenConnect ? 'brenconnect' : (/indeed\.com/.test(o.url) ? 'indeed' : 'climatebase'),
        url: o.url,
        title: o.title || '', company: o.company || '', location: o.location || '', status: 'added',
      })),
    ];

    run.emails.push({
      id,
      date: a.dateStr,
      from: a.from,
      forwardedBy: mail.fromHeader || undefined,
      detectedSource: a.source || undefined,
      subject: a.subject,
      archived,
      jobs,
      otherLinks: a.others,
    });
    run.summary.emails += 1;
    if (archived.text) run.summary.archived += 1;
    run.summary.jobsFound += jobs.filter((j) => j.status === 'added').length;
    run.summary.added += jobs.filter((j) => j.status === 'added').length;
    run.summary.already += jobs.filter((j) => j.status === 'already').length;

    toAppend.push(...a.offers);
    seenAcc.push(...a.offers.map((o) => o.url));
    if (isFile) seenAcc.push(a.text);
  }

  if (toAppend.length > 0) {
    run.summary.jobsFound += 0;
    if (!DRY_RUN) {
      const addedRows = await appendToPipeline(toAppend, { pipelinePath: PIPELINE_PATH });
      const today = new Date().toISOString().slice(0, 10);
      try { await appendToScanHistory(toAppend, today, 'added'); } catch (e) { run.scanHistoryError = e.message; }
      run.summary.rowsAppended = addedRows;

      // record processed ids only once the pipeline write succeeded
      for (const { id } of messages) state.processed[id] = new Date().toISOString();
      saveState(state);
    }
  } else if (!DRY_RUN && !FILE) {
    for (const { id } of messages) state.processed[id] = new Date().toISOString();
    saveState(state);
  }

  mkdirSync(ALERTS_DIR, { recursive: true });
  if (!DRY_RUN) writeFileSync(LAST_RUN_PATH, JSON.stringify(run, null, 2));

  if (JSON_OUT) {
    console.log(JSON.stringify(run, null, 2));
    return;
  }
  console.log(`gmail-alerts: ${USE_IMAP && !FILE ? 'IMAP' : 'Gmail API'} mailbox "${LABEL}", lookback ${DAYS}d — ${run.summary.emails} new email(s)` +
    `${run.summary.archived ? `, ${run.summary.archived} archived` : ''}` +
    `${run.summary.added ? `, ${run.summary.added} job(s) added` : ''}` +
    `${run.summary.already ? `, ${run.summary.already} already known` : ''}${DRY_RUN ? ' [dry-run]' : ''}`);
  for (const e of run.emails) {
    console.log(`\n  ${e.date}  ${e.from.name} <${e.from.email}>${e.detectedSource ? `  [${e.detectedSource}]` : ''}  —  ${e.subject}`);
    if (e.archived?.text) console.log(`    archived: ${e.archived.text}${e.archived.eml ? `  (+ .eml)` : ''}`);
    if (!e.jobs.length) console.log('    no job links found');
    for (const j of e.jobs) {
      console.log(`    [${j.status}] ${j.source}: ${j.company || '(?)'} — ${j.title || '(title unknown)'}${j.location ? ` — ${j.location}` : ''}  ${j.url}`);
    }
    if (e.otherLinks?.length) console.log(`    other links: ${e.otherLinks.length} (${e.otherLinks.slice(0, 3).join(', ')}${e.otherLinks.length > 3 ? ', …' : ''})`);
  }
}

main().catch((err) => {
  console.error(`gmail-alerts: ${err?.message || err}`);
  process.exit(1);
});
