#!/usr/bin/env node
/**
 * local/feed-jobs.mjs — generic RSS/Atom job-feed parser for career-ops.
 *
 * Usage from portals.yml parser.args:
 *   node local/feed-jobs.mjs --url https://careers.terracon.com/rss --company "Terracon"
 *
 * Options:
 *   --url <feed>            RSS/Atom feed URL (required)
 *   --company <name>        default company when the feed item has none
 *   --location-in-title     strip a trailing "(City, State, ...)" from the title into location
 *   --company-from-desc     take the org after " -- " or "|" in the description as company
 *   --location-from-desc    take a "Location: X" line / "X, ST" pattern from the description
 *
 * Prints a jobs-json-v1 array on stdout.
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36';

function flag(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  if (name === 'location-in-title' || name === 'company-from-desc' || name === 'location-from-desc') {
    return process.argv.includes(`--${name}`) ? 'true' : fallback;
  }
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? fallback : v;
}
function has(name) { return process.argv.includes(`--${name}`); }

function xmlUnescape(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&nbsp;/g, ' ');
}
function stripHtml(s) {
  return xmlUnescape(s).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/[ \t]+/g, ' ').trim();
}
function tag(block, name) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? xmlUnescape(m[1]).trim() : '';
}

function parseFeed(xml) {
  const items = [];
  const itemRe = /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRe.exec(xml))) items.push({ kind: 'xml', block: m[1] });
  if (!items.length) {
    const entryRe = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi;
    while ((m = entryRe.exec(xml))) items.push({ kind: 'atom', block: m[1] });
  }
  return items;
}

function linkOf(kind, block) {
  if (kind === 'atom') {
    const links = [...block.matchAll(/<link[^>]*href="([^"]+)"[^>]*>/gi)].map(x => x[1]);
    return links.find(l => /^https?:/.test(l)) || links[0] || '';
  }
  const link = tag(block, 'link');
  if (link) return link;
  const guid = tag(block, 'guid');
  return /^https?:/.test(guid) ? guid : '';
}

function parseDate(s) {
  const t = Date.parse(String(s || '').trim());
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

const url = flag('url');
if (!url) { console.error('feed-jobs: --url is required'); process.exit(1); }
const defaultCompany = flag('company');
const locationInTitle = has('location-in-title');
const companyFromDesc = has('company-from-desc');
const locationFromDesc = has('location-from-desc');

const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' } });
if (!res.ok) { console.error(`feed-jobs: HTTP ${res.status} for ${url}`); process.exit(1); }
const body = await res.text();
const items = parseFeed(body);
const jobs = [];

for (const it of items) {
  const b = it.block;
  let title = stripHtml(tag(b, 'title'));
  const link = linkOf(it.kind, b);
  if (!title || !link || !/^https?:/.test(link)) continue;
  let location = '';
  if (locationInTitle) {
    const m = title.match(/^(.*?)\s*\(([^()]+)\)\s*$/);
    if (m) { title = m[1].trim(); location = m[2].trim(); }
  }
  const descRaw = tag(b, 'description') || tag(b, 'content') || tag(b, 'summary');
  const desc = stripHtml(descRaw);
  let company = defaultCompany || tag(b, 'author') || '';
  if (companyFromDesc && desc) {
    const m = desc.match(/\s--\s*([^<\n]{2,80})\s*(?:\n|$)|\|\s*([^|\n]{2,80})\s*$/);
    if (m) company = (m[1] || m[2] || company).trim();
  }
  if (locationFromDesc && !location && desc) {
    const m = desc.match(/Location:\s*([^;\n|]{2,80})/i) || desc.match(/\b([A-Z][a-zA-Z .'-]+,\s*(?:[A-Z]{2}|[A-Z][a-z]+))\b/);
    if (m) location = m[1].trim();
  }
  const job = { title, url: link, company, location };
  const posted = parseDate(tag(b, 'pubDate') || tag(b, 'published') || tag(b, 'updated'));
  if (posted) job.postedAt = posted;
  if (desc) job.description = desc.slice(0, 8000);
  jobs.push(job);
}
process.stdout.write(JSON.stringify(jobs));
