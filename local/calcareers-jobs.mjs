#!/usr/bin/env node
/**
 * local/calcareers-jobs.mjs — career-ops local parser for CalCareers
 * (California state civil-service jobs: CalHRPublic ASP.NET search).
 *
 * Zero-token: fetches the search page once to read its __VIEWSTATE etc., then
 * POSTs the keyword form and parses the result cards.
 *
 * Usage from portals.yml parser.args:
 *   node local/calcareers-jobs.mjs --keyword "environmental"
 *
 * Prints the jobs-json-v1 array on stdout:
 *   [{ title, url, company, location, salary, postedAt }]
 */
const SEARCH_URL = 'https://calcareers.ca.gov/CalHrPublic/Search/JobSearchResults.aspx';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36';

function flag(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? fallback : v;
}

function stripTags(s) {
  return String(s || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function field(text, label) {
  // "Department: Department of Food & Agriculture Location: Stanislaus County Telework: ..."
  const all = ['Working Title', 'Job Control', 'Salary Range', 'Work Type/Schedule', 'Department', 'Location', 'Telework', 'Publish Date', 'Filing Deadline'];
  const after = text.slice(text.indexOf(`${label}:`) + label.length + 1);
  const stops = all.filter(l => l !== label).map(l => after.indexOf(`${l}:`)).filter(i => i >= 0);
  const end = stops.length ? Math.min(...stops) : after.length;
  return after.slice(0, end).trim();
}

function parseDate(usDate) {
  // "10/13/2026" -> ISO. Leave undefined when unparseable.
  const m = String(usDate || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return undefined;
  const [_, mo, da, yr] = m;
  const d = new Date(Date.UTC(Number(yr), Number(mo) - 1, Number(da)));
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

async function search(keyword) {
  const first = await fetch(SEARCH_URL, { headers: { 'user-agent': UA } });
  const html = await first.text();
  const fields = {};
  for (const m of html.matchAll(/<input[^>]*>/gi)) {
    const tag = m[0];
    const name = (tag.match(/name="([^"]+)"/) || [])[1];
    if (!name || /GoogleSiteSearch/.test(name)) continue;
    const type = (tag.match(/type="([^"]+)"/) || [])[1] || '';
    if (/submit|button|image/i.test(type)) continue;
    fields[name] = (tag.match(/value="([^"]*)"/) || [])[1] || '';
  }
  fields['ctl00$cphMainContent$txtKeyword'] = keyword;
  fields['ctl00$cphMainContent$btnSearch'] = 'Search';

  const res = await fetch(SEARCH_URL, {
    method: 'POST',
    headers: {
      'user-agent': UA,
      'content-type': 'application/x-www-form-urlencoded',
      referer: SEARCH_URL,
    },
    body: new URLSearchParams(fields).toString(),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`CalCareers search HTTP ${res.status}`);
  return res.text();
}

function parseCards(html) {
  const jobs = [];
  const starts = [...html.matchAll(/rptResults_pnlCardContainer_(\d+)/g)];
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i].index;
    const end = i + 1 < starts.length ? starts[i + 1].index : html.length;
    const card = html.slice(start, end);
    const linkMatch = card.match(/href="([^"]*JobPosting\.aspx\?JobControlId=\d+)"[^>]*>([^<]*)</);
    if (!linkMatch) continue;
    const url = new URL(linkMatch[1], 'https://www.calcareers.ca.gov/').href;
    const text = stripTags(card);
    const title = field(text, 'Working Title') || stripTags(linkMatch[2]);
    const department = field(text, 'Department');
    const location = field(text, 'Location');
    const salary = field(text, 'Salary Range');
    const posted = parseDate(field(text, 'Publish Date'));
    if (!title) continue;
    const job = { title, url, company: department || 'State of California', location };
    if (salary) job.salary = salary;
    if (posted) job.postedAt = posted;
    const deadline = field(text, 'Filing Deadline');
    if (deadline) job.closesAt = deadline;
    jobs.push(job);
  }
  // de-dupe by JobControlId (the page repeats cards in grouped views)
  const seen = new Set();
  return jobs.filter(j => (seen.has(j.url) ? false : (seen.add(j.url), true)));
}

const keyword = flag('keyword', 'environmental');
const html = await search(keyword);
const jobs = parseCards(html);
process.stdout.write(JSON.stringify(jobs));
