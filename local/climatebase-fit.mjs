#!/usr/bin/env node
/**
 * local/climatebase-fit.mjs — Climatebase-specific fit filter for an environmental-science / GIS / data
 * job seeker. The scoring groups and QUERY_TERMS below were tuned for one CV —
 * edit them to match your own cv.md.
 *
 * WHY THIS EXISTS
 * The generic scan gates on job TITLE (`portals.yml` title_filter) and on
 * tags. Climatebase titles are not the usual "Environmental Scientist / Data
 * Analyst" strings — they are "Research Associate", "Product Manager",
 * "Climate & Energy Fellow", "Program Coordinator", "Sustainability Analyst" —
 * and the employer-chosen `remote_preferences` tag is often Hybrid while the
 * JD text says remote is fine. So the generic filter drops jobs that are real
 * fits for the user's background (environmental science + GIS + data + 3 years
 * product management).
 *
 * WHAT IT DOES
 *  1. Builds the candidate pool two ways, both over the public Climatebase
 *     Algolia index (app 8PSNFFQTXQ, index Job_production):
 *       a. every San Diego-area job (geo bounding box) and every Remote job
 *          (remote_preferences:Remote) active in the last --days days, plus
 *       b. the top hits for a CV-derived query vocabulary (roles + skills +
 *          topics from cv.md) among US Hybrid/In-person postings — this is the
 *          part the title filter cannot do.
 *  2. Gates hard (location/remote, seniority, stated years, stated comp floor,
 *     PhD-required, commission sales).
 *  3. Scores each surviving JD against CV evidence groups (data/analytics,
 *     water/stormwater, GIS/geospatial, product management, field/sampling,
 *     project management, policy/regulatory, communication) and adds
 *     role-title, experience-level, location and comp adjustments.
 *  4. Emits a ranked markdown report (data/climatebase-fit-report.md) and a
 *     compact top-N table on stdout.
 *
 * Zero LLM calls, deterministic. Every matched evidence phrase is printed so
 * the user can audit why a job ranked where it did.
 *
 * Usage:
 *   node local/climatebase-fit.mjs [--days 30] [--top 25] [--min-score 30]
 *                                  [--report data/climatebase-fit-report.md]
 *                                  [--no-write] [--json]
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const APP_ID = '8PSNFFQTXQ';
const API_KEY = 'd2ebe27d3cc3d35fea04da7b1b0718a8';
const INDEX = 'Job_production';
const SEARCH_URL = `https://${APP_ID}-dsn.algolia.net/1/indexes/${INDEX}/query`;

// San Diego County + commute margin (Oceanside/Carlsbad to San Ysidro/Alpine).
const SD_BBOX = { latMin: 32.55, latMax: 33.55, lngMin: -117.65, lngMax: -116.55 };
const SD_BBOX_ALGOLIA = [[33.55, -116.55, 32.55, -117.65]];
const SD_STRING = /san diego/i;

const ACTIVE = ['active:true', 'employer_has_approval:true'];
const LIGHT_ATTRS = [
  'id', 'title', 'name_of_employer', 'locations', 'remote_preferences', 'countries',
  'activation_date', 'activation_date_i', 'experience_levels', 'job_types',
  'salary_from', 'salary_to', 'salary_period', 'sectors', 'categories', 'org_sizes',
  'org_types', 'employer_id', 'how_to_apply', '_geoloc', 'description',
];

// ── CV evidence groups (from cv.md; weights are points per capped match) ──
// Each group: [weight, cap, [regex, ...]]. A group scores weight × min(hits, cap).
const EVIDENCE = [
  {
    key: 'data', weight: 3.0, cap: 3,
    patterns: [
      /\bpython\b/i, /\br\b(?=[\s,;)])/, /\bsql\b/i, /\bpandas\b/i, /\btidyverse\b/i,
      /\bdata analysis\b/i, /\banalytics?\b/i, /\bdata science\b/i, /\bdata pipeline\b/i,
      /\bdata cleaning\b/i, /\bdata management\b/i, /\bdata visuali[sz]ation\b/i,
      /\bdashboards?\b/i, /\bpower bi\b/i, /\btableau\b/i, /\bstatistical\b/i,
      /\bquantitative (research|analysis)\b/i, /\bdata qa\/qc\b/i, /\bqa\/qc\b/i,
      /\bdata validation\b/i, /\bdataset/i, /\bclimate model\b/i, /\bspreadsheet/i,
      /\breproducible\b/i, /\bscripting\b/i,
    ],
  },
  {
    key: 'water', weight: 3.0, cap: 3,
    patterns: [
      /\bstormwater\b/i, /\bnpdes\b/i, /\bms4\b/i, /\bwatershed\b/i,
      /\bwater quality\b/i, /\bwater resources\b/i, /\bhydrolog/i, /\bgroundwater\b/i,
      /\bdrinking water\b/i, /\bwastewater\b/i, /\bbmp\b/i, /\btmdl\b/i,
      /\bwater monitoring\b/i, /\bstorm water\b/i, /\bwater treatment\b/i,
      /\bwater systems?\b/i, /\bsea level\b/i, /\bflood\b/i,
    ],
  },
  {
    key: 'gis', weight: 2.5, cap: 3,
    patterns: [
      /\bgis\b/i, /\barcgis\b/i, /\barcpy\b/i, /\bmodelbuilder\b/i, /\bgeospatial\b/i,
      /\bspatial analysis\b/i, /\bspatial data\b/i, /\bgeodatabase\b/i,
      /\bcartograph/i, /\bremote sensing\b/i, /\bweb map/i, /\bleaflet\b/i,
      /\bshiny\b/i, /\bmapping\b/i, /\bgeographic information\b/i, /\bsangis\b/i,
    ],
  },
  {
    key: 'product', weight: 2.5, cap: 3,
    patterns: [
      /\bproduct manager\b/i, /\bproduct owner\b/i, /\bproduct management\b/i,
      /\bproduct strategy\b/i, /\broadmap\b/i, /\brequirements (gathering|definition)\b/i,
      /\buser research\b/i, /\bproduct requirements\b/i, /\bstakeholder\b/i,
      /\bagile\b/i, /\bscrum\b/i, /\bokrs?\b/i, /\bproduct analytics\b/i,
      /\bgo-to-market\b/i, /\bproduct development\b/i, /\btechnical documentation\b/i,
      /\bgenerative (ai|coding)\b/i, /\bprototype\b/i,
    ],
  },
  {
    key: 'field', weight: 2.0, cap: 3,
    patterns: [
      /\bsampling\b/i, /\bfield work\b/i, /\bfieldwork\b/i, /\bsoil\b/i,
      /\bsediment\b/i, /\bmonitoring\b/i, /\blaborator/i, /\bsample collection\b/i,
      /\bchain of custody\b/i, /\bsite visits?\b/i, /\bremediation\b/i,
      /\bcontaminat/i, /\bphase i\b/i, /\bphase ii\b/i, /\bcercla\b/i, /\brcra\b/i,
      /\bbrownfield/i, /\benvirostor\b/i, /\bcomposite sampl/i, /\bwet chemistry\b/i,
      /\b(?:monitoring|drinking water|groundwater|injection|production|extraction)\s+wells?\b/i,
      /\bsite investigation/i,
    ],
  },
  {
    key: 'pm', weight: 1.2, cap: 2,
    patterns: [
      /\bproject management\b/i, /\bproject manager\b/i, /\bproject coordinator\b/i,
      /\bproject management\b/i, /\bcross-functional\b/i, /\bbudget\b/i, /\bgrant\b/i,
      /\blogistics\b/i, /\bcoordinat/i, /\bworkplan/i, /\bscope\b/i, /\btimeline\b/i,
    ],
  },
  {
    key: 'policy', weight: 1.5, cap: 2,
    patterns: [
      /\bceqa\b/i, /\bnepa\b/i, /\bpermitting\b/i, /\bcompliance\b/i,
      /\bregulatory\b/i, /\benvironmental law\b/i, /\bsgma\b/i, /\bclean water act\b/i,
      /\bsafe drinking water act\b/i, /\benvironmental policy\b/i, /\bpolicy analysis\b/i,
      /\benvironmental justice\b/i,
    ],
  },
  {
    key: 'comms', weight: 1.0, cap: 2,
    patterns: [
      /\btechnical writing\b/i, /\btechnical reports?\b/i, /\breport writing\b/i,
      /\bpresentations?\b/i, /\bpublic speaking\b/i, /\boutreach\b/i,
      /\bcommunity engagement\b/i, /\bcommunicat/i, /\bscientific communication\b/i,
      /\btraining\b/i, /\beducation\b/i, /\bworkshops?\b/i, /\bpublications?\b/i,
    ],
  },
  {
    key: 'climate', weight: 1.0, cap: 2,
    patterns: [
      /\bclimate\b/i, /\bsustainability\b/i, /\bresilience\b/i, /\benergy\b/i,
      /\bcarbon\b/i, /\bfood waste\b/i, /\bconservation\b/i, /\brestoration\b/i,
      /\becology\b/i, /\becosystem\b/i, /\bair quality\b/i, /\besg\b/i,
    ],
  },
];

// Role-family words in the title that match the user's profile (analyst/scientist
// + the product/program axis he also has).
const ROLE_TITLE_HIT = /\b(analyst|scientist|associate|coordinator|specialist|technician|researcher|research|fellow|manager|associate|assistant|advisor|steward|planner|modeler|modeller|engineer)\b/i;
const ROLE_TITLE_STRONG = /\b(analyst|scientist|research associate|research assistant|coordinator|specialist|product manager|program manager|project manager|environmental|data|gis|planner|steward)\b/i;

// Seniority markers in the title.
const TITLE_DROP = /\b(director|vice president|\bvp\b|chief|head of|principal)\b/i;
const TITLE_SENIOR = /\b(senior|sr\.?)\b/i;
const TITLE_LEAD = /\b(lead|staff)\b/i;
const TITLE_MANAGER = /\b(manager|supervisor)\b/i;
// Roles that share only generic office vocabulary with the user's background:
// sales, legal, HR, finance/accounting, IT, security, software engineering,
// real estate/land acquisition, executive support.
const TITLE_OFFTOPIC = /\b(sales|business development|account executive|account manager|inside sales|solutions engineer|legal counsel|paralegal|counsel|recruit\w*|talent acquisition|human resources|\bhr\b|payroll|accountant|accounting|financial systems|finance|procurement|marketing|data protection|cybersecurity|security analyst|security engineer|software engineer|software developer|devops|site reliability|\bit support\b|help ?desk|real estate|underwriting|investment|trading|\btax\b|\baudit\b|executive assistant|special assistant|chief of staff|office manager|administrative)/i;

// Phrases that mean "not a fit for this background" in the JD.
const HARD_DROP_TEXT = [
  /\b(commission-only|commission based|uncapped commission|quota[- ]carrying|sales quota)\b/i,
  /\b(ph\.?d\.?|doctorate)\s+(is\s+)?required\b/i,
  /\b(pe|pg|p\.e\.|p\.g\.)\s+(license|licensure)\s+(is\s+)?required\b/i,
  /\b(licensed professional engineer|licensed geologist)\b/i,
];

// Remote work wording in the JD (same patterns as local/climatebase-jobs.mjs).
const REMOTE_POS = /\b(fully remote|fully-remote|100% remote|100 percent remote|remote position|remote role|remote work arrangement|remote work environment|remote work|work remotely|work from home|work-from-home|remote-friendly|remote friendly|remote\/hybrid|hybrid\/remote|remote or hybrid|hybrid or remote|hybrid or fully remote|open to remote|remote candidates?|remote opportunity|remote employment|remote-first|remote first|remote eligible|remote-eligible|eligible for remote|remote options?|remote flexibility|remote arrangements?|remote within|remote employees?|remote team member|work from anywhere|may work remotely|can work remotely|telecommut\w*)/i;
const REMOTE_NEG = /\b(not|no|cannot|can't|can not|unable|won'?t|will not|ineligible|not eligible|not available|not offering|not considered|not permitted|not allowed|unlikely|limited to local|must reside|must live within|within \d+ miles|ability to (?:work|be) remotely)\b|\bonsite\s*\d+\s*%|remote\s*\d+\s*%|hybrid\s*[–—-]\s*onsite/i;

// "3+ years", "5 years of experience", "minimum of 4 years"
const YEARS_RE = /\b(?:minimum(?:\s+of)?\s+|at least\s+)?(\d{1,2})\s*\+?\s*(?:-|–|to)?\s*\d{0,2}\s*(?:\+\s*)?years?\b/i;

// ── args ─────────────────────────────────────────────────────────────────────
function flag(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? fallback : v;
}
const hasFlag = (name) => process.argv.includes(`--${name}`);

const DAYS = Number(flag('days', '30'));
const TOP = Number(flag('top', '25'));
const MIN_SCORE = Number(flag('min-score', '30'));
const REPORT_PATH = flag('report', 'data/climatebase-fit-report.md');
const NO_WRITE = hasFlag('no-write');
const JSON_OUT = hasFlag('json');

// ── text helpers ─────────────────────────────────────────────────────────────
function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#x27;|&#39;|&apos;/g, "'")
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
  return decodeEntities(withBreaks).replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
const slugify = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '-');
const fold = (s) => String(s || '').replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"');

// ── Algolia ──────────────────────────────────────────────────────────────────
async function query(body) {
  const res = await fetch(SEARCH_URL, {
    method: 'POST',
    headers: { 'x-algolia-application-id': APP_ID, 'x-algolia-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Climatebase/Algolia HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  const json = await res.json();
  if (!json || !Array.isArray(json.hits)) throw new Error('climatebase-fit: unexpected Algolia response');
  return json;
}

async function fetchHits(queryStr, facetFilters, since, extra = {}) {
  const out = [];
  let page = 0;
  const maxPages = extra.maxPages ?? 1;
  while (page < maxPages) {
    const body = {
      query: queryStr,
      hitsPerPage: 100,
      page,
      facetFilters,
      numericFilters: [`activation_date_i > ${since}`],
      attributesToRetrieve: LIGHT_ATTRS,
      attributesToHighlight: [],
      analytics: false,
    };
    if (extra.insideBoundingBox) body.insideBoundingBox = extra.insideBoundingBox;
    const json = await query(body);
    for (const h of json.hits) out.push(h);
    const nbPages = Number(json.nbPages) || 0;
    if (json.hits.length < 100 || page + 1 >= nbPages) break;
    page++;
  }
  return out;
}

// ── gates & scoring ──────────────────────────────────────────────────────────
function isSD(hit) {
  return (hit._geoloc || []).some((p) => p.lat >= SD_BBOX.latMin && p.lat <= SD_BBOX.latMax && p.lng >= SD_BBOX.lngMin && p.lng <= SD_BBOX.lngMax)
    || (hit.locations || []).some((l) => SD_STRING.test(l));
}
function isRemoteTag(hit) {
  return (hit.remote_preferences || []).includes('Remote');
}
function isUSish(hit) {
  const c = hit.countries || [];
  if (c.includes('United States')) return true;
  if ((hit.locations || []).some((l) => /,\s*US$/i.test(l) || /\bUnited States\b/i.test(l))) return true;
  if (c.length === 0 && (hit.locations || []).length === 0) return true; // unspecified location
  return false;
}
function remoteJdEvidence(text) {
  if (!text) return null;
  const m = REMOTE_POS.exec(text);
  if (!m) return null;
  const ctx = text.slice(Math.max(0, m.index - 150), m.index + m[0].length + 180);
  if (REMOTE_NEG.test(ctx)) return null;
  return m[0];
}

// A "Remote" tag on Climatebase can still mean "remote, but only if you live
// in <region>": GHGSat wants Eastern Australia, EarthOptics Texas/OK/KS/NE,
// Trout Unlimited eastern Arizona. Scan the JD for a location requirement and
// reject when the named area does not include California / the US.
const AREA_OK = /\b(united states|u\.s\.?|\bus\b|usa|nationwide|anywhere|california|san diego|\bca\b|remote within (?:the )?(?:us|united states|california))\b/i;
// Must read like a requirement, not a company-office description ("Kiva has
// offices located in San Francisco, Nairobi, Bogota and Bangkok").
const RESTRICT_CUE = /\b(must|only|required|eligib\w*|open to|resid\w*|residents? of|authorized|permitted|ideally|preferably|will be based|is based|are based|be based|located within)\b/i;
const AREA_MENTION = /(?:must be|must reside|must live|candidates? must be|need to be|open to candidates|are based|be based|residing|reside|live|residents of|located)\s+(?:currently\s+)?(?:located\s+|residing\s+|based\s+)?in\s+([^.;\n]{2,140})/gi;

function jdLocationRestriction(desc) {
  // Normalize "U.S." / "U.S.A." first so sentence splitting on "." does not cut
  // "based in the U.S." into "based in the U" (a false restriction).
  const raw = String(desc || '').replace(/\bU\.S\.?A?\.?/gi, 'US').replace(/\bU\.K\.?/gi, 'UK');
  // Sentence spans (so we can test the whole sentence for US/CA words).
  const spans = [];
  const sre = /[^.!?\n]+(?:[.!?]|\n|$)/g;
  let sm;
  while ((sm = sre.exec(raw))) spans.push({ start: sm.index, end: sm.index + sm[0].length, text: sm[0] });
  const sentenceAt = (i) => (spans.find((s) => i >= s.start && i < s.end) || { text: raw }).text;

  AREA_MENTION.lastIndex = 0;
  let m;
  while ((m = AREA_MENTION.exec(raw))) {
    const area = m[1].trim();
    if (!area) continue;
    const sent = sentenceAt(m.index);
    if (AREA_OK.test(sent)) continue;
    if (!RESTRICT_CUE.test(sent)) continue;
    if (/\b(not (?:a )?requirement|not required|not necessary|preferred but not)\b/i.test(sent)) continue;
    if (/salary|compensation|hourly|\$\s?\d/i.test(area)) continue;
    if (!/[A-Z]/.test(area)) continue;
    return area.replace(/\s+/g, ' ').slice(0, 90);
  }
  return null;
}

// Read the pay figures out of one sentence/window. Only "$X" / "$Xk" amounts
// within ~140 chars of a pay keyword or range pattern count, so 401(k) limits,
// sign-on bonuses and headcounts cannot masquerade as salary.
function readCompWindow(win) {
  const amounts = [...win.matchAll(/\$\s?(\d[\d,]*(?:\.\d+)?)\s?(k\b)?/gi)]
    .map((x) => ({ v: Number(x[1].replace(/,/g, '')) * (x[2] ? 1000 : 1), i: x.index }))
    .filter((a) => Number.isFinite(a.v) && a.v > 0);
  const near = amounts.filter((a) => a.i <= 140);
  if (!near.length) return null;
  const hourly = /(?:\/|per\s*|an?\s*)(?:hour|hr)\b|\bhourly\b/i.test(win);
  const vals = near.map((a) => a.v);
  if (hourly) {
    const hv = vals.filter((v) => v >= 8 && v <= 250);
    if (!hv.length) return null;
    const lo = Math.min(...hv);
    const hi = hv.length > 1 ? Math.max(...hv) : null;
    return { lo, hi, period: 'hour', raw: `$${lo}${hi && hi !== lo ? ' – $' + hi : ''} / hour` };
  }
  const yv = vals.filter((v) => v >= 15000 && v <= 900000);
  if (!yv.length) return null;
  const lo = Math.min(...yv);
  const hi = yv.length > 1 ? Math.max(...yv) : null;
  const fmt = (n) => '$' + n.toLocaleString('en-US');
  return { lo, hi, period: 'year', raw: `${fmt(lo)}${hi && hi !== lo ? ' – ' + fmt(hi) : ''} / year` };
}

function parseComp(hit, text) {
  const f = Number(hit.salary_from) || null;
  const t = Number(hit.salary_to) || null;
  const p = String(hit.salary_period || '').toLowerCase();
  if (f || t) {
    const hourly = /hour|hr\b/.test(p);
    const loY = hourly ? (f ? f * 2080 : null) : f;
    const hiY = hourly ? (t ? t * 2080 : null) : t;
    const fmt = (n) => '$' + Math.round(n).toLocaleString('en-US');
    return {
      lo: loY, hi: hiY, hourly,
      raw: `${f ? fmt(f) : ''}${t ? (f ? ' – ' : '') + fmt(t) : ''}${p ? ' / ' + p : ''}`.trim(),
    };
  }
  if (!text) return null;
  const src = String(text).slice(0, 30000);

  // 1. a pay keyword followed by amounts
  const KW = /\b(salary|compensation|pay range|pay rate|base pay|base salary|starting pay|estimated pay|hourly rate|annual pay|salary range|salary band|pay band|pay for this position|pay:)\b/gi;
  let m;
  while ((m = KW.exec(src))) {
    const win = src.slice(m.index, m.index + 260);
    const c = readCompWindow(win);
    if (c) return { lo: c.period === 'hour' ? c.lo * 2080 : c.lo, hi: c.hi ? (c.period === 'hour' ? c.hi * 2080 : c.hi) : null, hourly: c.period === 'hour', raw: c.raw };
  }
  // 2. bare "$X – $Y per hour|year" with no keyword around it
  const RANGE = /\$\s?(\d[\d,]*(?:\.\d+)?)\s?(k\b)?\s*(?:-|–|—|to)\s*\$?\s*(\d[\d,]*(?:\.\d+)?)\s?(k\b)?\s*(?:\/|per\s*|an?\s*)(hour|hr|year|yr|annum)\b/i;
  const r = RANGE.exec(src);
  if (r) {
    const lo0 = Number(r[1].replace(/,/g, '')) * (r[2] ? 1000 : 1);
    const hi0 = Number(r[3].replace(/,/g, '')) * (r[4] ? 1000 : 1);
    const hourly = /hour|hr/i.test(r[5]);
    if (Number.isFinite(lo0) && Number.isFinite(hi0) && lo0 > 0 && hi0 >= lo0) {
      const fmt = (n) => '$' + n.toLocaleString('en-US');
      return {
        lo: hourly ? lo0 * 2080 : lo0,
        hi: hourly ? hi0 * 2080 : hi0,
        hourly,
        raw: `${fmt(lo0)} – ${fmt(hi0)} / ${hourly ? 'hour' : 'year'}`,
      };
    }
  }
  return null;
}

function titleGates(title) {
  const t = String(title || '');
  if (TITLE_DROP.test(t)) return { drop: true, reason: 'title: director/VP/principal' };
  return { drop: false };
}

function yearGate(descText) {
  // Minimum stated years in the requirements part of the JD.
  const window = descText.slice(0, 6000);
  const m = YEARS_RE.exec(window);
  if (!m) return { years: null };
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return { years: null };
  return { years: n };
}

function scoreJob(hit, descText) {
  const title = String(hit.title || '').trim();
  const reasons = [];
  const concerns = [];
  let score = 0;

  // ── hard gates ─────────────────────────────────────────────────────────
  const tg = titleGates(title);
  if (tg.drop) return { drop: tg.reason };

  const hitSD = isSD(hit);
  const remoteTag = isRemoteTag(hit);
  const remoteJd = remoteTag ? null : remoteJdEvidence(descText);
  const eligibleLocation = hitSD || remoteTag || remoteJd;
  if (!eligibleLocation) return { drop: 'location: not San Diego / not remote (JD)' };
  if (!hitSD) {
    const restr = jdLocationRestriction(descText);
    if (restr) return { drop: `location restricted: ${restr}` };
  }

  for (const re of HARD_DROP_TEXT) {
    if (re.test(descText)) return { drop: `jd: ${re.exec(descText)[0]}` };
  }

  const comp = parseComp(hit, descText);
  const FLOOR = 60000;
  if (comp && ((comp.hi && comp.hi < FLOOR) || (!comp.hi && comp.lo && comp.lo < FLOOR))) {
    return { drop: `comp: below $60k floor (${comp.raw})` };
  }

  const yg = yearGate(descText);
  if (yg.years !== null && yg.years > 5) return { drop: `years: requires ${yg.years}+` };

  // ── evidence scoring ───────────────────────────────────────────────────
  const text = fold(descText);
  const evidence = {};
  for (const g of EVIDENCE) {
    const found = [];
    for (const re of g.patterns) {
      const m = re.exec(text);
      if (m) found.push(m[0].trim().toLowerCase());
    }
    const uniq = [...new Set(found)];
    const hits = Math.min(uniq.length, g.cap);
    if (hits > 0) {
      score += g.weight * hits;
      evidence[g.key] = uniq.slice(0, 6);
    }
  }

  // ── role title ─────────────────────────────────────────────────────────
  if (ROLE_TITLE_STRONG.test(title)) { score += 8; reasons.push('title matches role family'); }
  else if (ROLE_TITLE_HIT.test(title)) { score += 3; }

  // ── experience level (Climatebase's own tag) ───────────────────────────
  const levels = hit.experience_levels || [];
  if (levels.includes('Early Career')) { score += 8; }
  else if (levels.includes('No Previous Experience')) { score += 3; }
  else if (levels.includes('Mid Level')) { score += 2; }
  else if (levels.includes('Senior Level')) { score -= 8; concerns.push('tagged Senior Level'); }
  else if (levels.includes('Director / Executive')) { score -= 20; concerns.push('tagged Director/Executive'); }

  // ── title seniority ────────────────────────────────────────────────────
  if (TITLE_SENIOR.test(title)) { score -= 10; concerns.push('title says Senior'); }
  if (TITLE_LEAD.test(title)) { score -= 6; concerns.push('title says Lead/Staff'); }
  if (TITLE_MANAGER.test(title)) { score -= 3; }
  if (TITLE_OFFTOPIC.test(title)) { score -= 12; concerns.push('off-track role family'); }
  // Engineering / finance titles: The user's degree is engineering but their track
  // record is environmental science, data and product — not MEP/structural/
  // construction engineering or trading/finance.
  if (/\b(engineer|engineering|structural|mechanical|electrical|manufacturing|construction|preconstruction|commissioning|infrastructure|platform|devops|technician)\b/i.test(title) && !TITLE_OFFTOPIC.test(title)) {
    score -= 8; concerns.push('engineering/technical role');
  }
  if (/\b(finance|financial|trading|settlements?|m&a|mergers?|acquisitions?|investment|capital markets|deal|tax|audit|risk)\b/i.test(title) && !TITLE_OFFTOPIC.test(title)) {
    score -= 8; concerns.push('finance/commercial role');
  }

  // ── core-evidence floor ────────────────────────────────────────────────
  // A score built only from generic comms/pm words is not a fit. Require at
  // least ~8 points from the specific groups (data/water/gis/product/field).
  const specific = ['data', 'water', 'gis', 'product', 'field']
    .reduce((a, k) => a + (evidence[k] ? Math.min(evidence[k].length, EVIDENCE.find((g) => g.key === k).cap) * EVIDENCE.find((g) => g.key === k).weight : 0), 0);
  if (specific < 8) { score = Math.min(score, 22); concerns.push('little specific evidence'); }

  // ── location quality ───────────────────────────────────────────────────
  if (hitSD) { score += 6; }
  else if (remoteTag) { score += 4; }
  else if (remoteJd) { score += 3; concerns.push(`JD says remote ("${remoteJd}")`); }

  // ── years ──────────────────────────────────────────────────────────────
  if (yg.years !== null) {
    if (yg.years <= 2) { score += 3; }
    else if (yg.years <= 3) { score += 0; }
    else { score -= 5; concerns.push(`asks ${yg.years}+ years`); }
  }

  // ── comp ───────────────────────────────────────────────────────────────
  if (comp) { score += 4; }

  // ── domain tag ─────────────────────────────────────────────────────────
  const cats = [...(hit.categories || []), ...(hit.sectors || [])].join(' ').toLowerCase();
  if (/water|adaptation|conservation|science|research|policy|agriculture|food|data|analytics|sustainability|remediation/.test(cats)) score += 2;

  return {
    drop: null,
    score: Math.round(score * 10) / 10,
    evidence,
    concerns,
    reasons,
    comp,
    yearReq: yg.years,
    locationBasis: hitSD ? 'San Diego' : remoteTag ? 'Remote (tagged)' : `Remote (JD)`,
    hitSD, remoteTag, remoteJd,
    levels,
  };
}

// ── candidate pool ───────────────────────────────────────────────────────────
// CV-derived query vocabulary: the role families, skills and topics the user's
// cv.md actually supports. The title filter never sees these.
const QUERY_TERMS = [
  'environmental', 'water', 'water quality', 'stormwater', 'watershed', 'groundwater',
  'remediation', 'air quality', 'climate', 'sustainability', 'conservation', 'restoration',
  'analyst', 'data analyst', 'data analysis', 'data science', 'research associate',
  'research assistant', 'scientist', 'gis', 'geospatial', 'python', 'modeling',
  'product manager', 'project manager', 'program coordinator', 'coordinator',
  'specialist', 'field technician', 'sampling', 'laboratory', 'compliance', 'policy',
  'outreach', 'education', 'dashboard', 'reporting', 'monitoring', 'impact',
];

async function buildPool(since) {
  const byId = new Map();
  const add = (hits, source) => {
    for (const h of hits) {
      const id = String(h.id);
      if (!byId.has(id)) byId.set(id, { hit: h, sources: [] });
      byId.get(id).sources.push(source);
    }
  };

  // 1. SD geo (all in window)
  add(await fetchHits('', [ACTIVE], since, { insideBoundingBox: SD_BBOX_ALGOLIA, maxPages: 3 }), 'geo');
  // 2. Remote tag (all in window; filter to US-ish afterwards)
  const remote = await fetchHits('', [ACTIVE, ['remote_preferences:Remote']], since, { maxPages: 7 });
  add(remote.filter(isUSish), 'remote');
  // 3. CV-vocabulary fan-out over US Hybrid/In-person
  for (const term of QUERY_TERMS) {
    try {
      const hits = await fetchHits(term, [ACTIVE, ['countries:United States'], ['remote_preferences:Hybrid', 'remote_preferences:In-person']], since, { maxPages: 1 });
      add(hits, `q:${term}`);
    } catch (err) {
      console.error(`climatebase-fit: query "${term}" failed: ${err instanceof Error ? err.message : err}`);
    }
  }
  return [...byId.values()];
}

// ── main ─────────────────────────────────────────────────────────────────────
async function main() {
  const since = Math.floor(Date.now() / 1000) - DAYS * 86400;
  const pool = await buildPool(since);
  const scored = [];
  const drops = {};
  for (const entry of pool) {
    const hit = entry.hit;
    const desc = htmlToText(hit.description);
    const r = scoreJob(hit, desc);
    if (r.drop) {
      const dk = r.drop.startsWith('location restricted') ? 'location: restricted' : r.drop.split(':')[0];
      drops[dk] = (drops[dk] || 0) + 1;
      if (hasFlag('show-drops')) console.error(`DROP [${r.drop}] ${hit.title} @ ${hit.name_of_employer} (${(hit.locations || []).join('|') || 'no loc'})`);
      continue;
    }
    if (entry.sources.every((s) => s === 'geo')) { /* keep */ }
    scored.push({
      id: String(hit.id),
      title: hit.title,
      company: hit.name_of_employer,
      url: `https://climatebase.org/job/${hit.id}/${slugify(hit.title)}?source=jobs_directory_algolia`,
      howToApply: hit.how_to_apply || null,
      locations: hit.locations || [],
      level: r.levels.join(', '),
      yearReq: r.yearReq,
      ...r,
      comp: r.comp ? r.comp.raw : null,
      descLen: desc.length,
      description: desc,
      postedAt: hit.activation_date,
      sources: entry.sources,
    });
  }

  scored.sort((a, b) => b.score - a.score);

  const shown = scored.filter((j) => j.score >= MIN_SCORE);
  const top = shown.slice(0, TOP);

  if (JSON_OUT) {
    process.stdout.write(JSON.stringify(top.map(({ description, ...rest }) => rest), null, 1));
    return;
  }

  const lines = [];
  lines.push(`# Climatebase fit report — ${new Date().toISOString().slice(0, 10)}`);
  lines.push('');
  lines.push(`Pool: ${pool.length} unique active postings (last ${DAYS} days) → ${scored.length} passed gates → ${shown.length} scored ≥ ${MIN_SCORE}.`);
  lines.push(`Drops: ${Object.entries(drops).map(([k, v]) => `${k}=${v}`).join(', ')}`);
  lines.push('');
  lines.push('Ranked by fit against cv.md evidence groups (data 3, water 3, gis 2.5, product 2.5, field 2, pm 1.2, policy 1.5, comms 1, climate 1) + role title + experience level + location + comp.');
  lines.push('');
  lines.push('| # | Score | Job | Company | Location basis | Level | Evidence | Concerns |');
  lines.push('|---|-------|-----|---------|----------------|-------|----------|----------|');
  top.forEach((j, i) => {
    const ev = Object.entries(j.evidence).map(([k, v]) => `${k}(${v.length})`).join(' ');
    lines.push(`| ${i + 1} | **${j.score}** | [${j.title.replace(/\|/g, '/')}](${j.url}) | ${j.company} | ${j.locationBasis} | ${j.level || '-'} | ${ev} | ${j.concerns.join('; ') || '-'} |`);
  });
  lines.push('');
  lines.push('## Detail');
  top.forEach((j, i) => {
    lines.push('');
    lines.push(`### ${i + 1}. ${j.title} — ${j.company} (score ${j.score})`);
    lines.push(`- URL: ${j.url}`);
    if (j.howToApply) lines.push(`- Apply: ${j.howToApply}`);
    lines.push(`- Listed locations: ${j.locations.join(' / ') || '(none)'} — basis: ${j.locationBasis}`);
    lines.push(`- Level: ${j.level || '-'} | Comp: ${j.comp || 'not stated'} | Years asked: ${j.yearReq ?? 'not stated'} | Posted: ${String(j.postedAt).slice(0, 10)}`);
    lines.push(`- Evidence: ${Object.entries(j.evidence).map(([k, v]) => `${k}: ${v.join(', ')}`).join(' | ') || '-'}`);
    if (j.concerns.length) lines.push(`- Concerns: ${j.concerns.join('; ')}`);
    lines.push(`- JD excerpt: ${j.description.replace(/\s+/g, ' ').slice(0, 600)}…`);
  });

  const report = lines.join('\n') + '\n';
  if (!NO_WRITE) {
    const outPath = join(ROOT, REPORT_PATH);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, report, 'utf8');
    console.error(`climatebase-fit: report → ${outPath}`);
  }

  console.log(`pool ${pool.length} → scored ${scored.length} → ≥${MIN_SCORE}: ${shown.length}\n`);
  console.log('  #  score  title'.padEnd(80) + ' company'.padEnd(32) + ' location'.padEnd(18) + ' level');
  top.forEach((j, i) => {
    console.log(
      `${String(i + 1).padStart(3)}  ${String(j.score).padStart(5)}  ${j.title.slice(0, 54).padEnd(56)} ${String(j.company).slice(0, 28).padEnd(30)} ${j.locationBasis.padEnd(18)} ${j.level}`,
    );
  });
  console.log('\nEvidence for top 10:');
  top.slice(0, 10).forEach((j, i) => {
    console.log(`${String(i + 1).padStart(2)}. ${j.title} — ${j.company}: ${Object.entries(j.evidence).map(([k, v]) => `${k}: ${v.slice(0, 4).join(', ')}`).join(' | ')}`);
  });
}

main().catch((err) => {
  console.error(`climatebase-fit: ${err instanceof Error ? err.stack : String(err)}`);
  process.exit(1);
});
