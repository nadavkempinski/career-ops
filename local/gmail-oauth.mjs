#!/usr/bin/env node
/**
 * local/gmail-oauth.mjs — one-time Gmail read-only OAuth helper for local/gmail-alerts.mjs
 *
 * Runs the Google OAuth 2.0 "Desktop app" loopback flow, requesting ONLY
 *     https://www.googleapis.com/auth/gmail.readonly
 * (read mail + metadata; no send, no delete, no label changes) and prints the
 * three .env lines the ingest script needs.
 *
 * Usage:
 *   node local/gmail-oauth.mjs --client-id <id> --client-secret <secret> [--port 4780] [--manual]
 *   (or export GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET first)
 *
 * Steps:
 *   1. console.cloud.google.com → new project → "APIs & Services" → enable "Gmail API"
 *   2. "OAuth consent screen": User type External; add your alerts Gmail as a Test user
 *      (or set Publishing status to "In production" so the refresh token does not
 *       expire after 7 days — it can stay unverified; you just click through once)
 *   3. "Credentials" → Create credentials → OAuth client ID → Application type "Desktop app"
 *   4. run this script, sign in AS the alerts mailbox, approve the read-only scope
 *
 * The refresh token is written only to stdout (and the terminal scrollback) —
 * copy the three lines into the career-ops .env at the data root
 */

import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const SCOPE = 'https://www.googleapis.com/auth/gmail.readonly'; // ONLY scope requested (least privilege)

const args = process.argv.slice(2);
const opt = (f, d) => { const i = args.indexOf(f); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const has = (f) => args.includes(f);

// Read client id/secret from .env when the flags are omitted.
(function loadEnv() {
  try {
    const envPath = join(dirname(dirname(fileURLToPath(import.meta.url))), '.env');
    for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (!(m[1] in process.env)) process.env[m[1]] = v;
    }
  } catch { /* flags may still be given */ }
})();

const clientId = opt('--client-id', process.env.GMAIL_CLIENT_ID || '');
const clientSecret = opt('--client-secret', process.env.GMAIL_CLIENT_SECRET || '');
const port = Number(opt('--port', '4780')) || 4780;
const manual = has('--manual');
const writeEnv = has('--write-env');
const ENV_PATH = join(dirname(dirname(fileURLToPath(import.meta.url))), '.env');

/** Replace GMAIL_* lines in .env without ever printing the secret to the terminal. */
function saveToEnv(refreshToken) {
  let lines = readFileSync(ENV_PATH, 'utf8').split(/\r?\n/);
  const set = (key, value) => {
    const i = lines.findIndex((l) => new RegExp(`^${key}\\s*=`).test(l));
    if (i >= 0) lines[i] = `${key}=${value}`;
    else lines.push(`${key}=${value}`);
  };
  set('GMAIL_CLIENT_ID', clientId);
  set('GMAIL_CLIENT_SECRET', clientSecret);
  set('GMAIL_REFRESH_TOKEN', refreshToken);
  writeFileSync(ENV_PATH, lines.join('\n'));
  const mask = (v) => `${v.slice(0, 6)}…${v.slice(-4)} (${v.length} chars)`;
  console.log(`\n.env updated: GMAIL_CLIENT_ID=${mask(clientId)}  GMAIL_CLIENT_SECRET=${mask(clientSecret)}  GMAIL_REFRESH_TOKEN=${mask(refreshToken)}`);
  console.log('Test with:  node local/gmail-alerts.mjs --dry-run\n');
}

if (has('--help') || has('-h')) {
  console.log('node local/gmail-oauth.mjs [--client-id <id> --client-secret <secret>] [--port 4780] [--manual] [--write-env]');
  process.exit(0);
}
if (!clientId || !clientSecret || /your-|placeholder|changeme/i.test(clientId + clientSecret)) {
  console.error('Need a real --client-id and --client-secret (Google Cloud → Credentials → OAuth client ID → Desktop app).');
  process.exit(1);
}

const redirectUri = `http://127.0.0.1:${port}/callback`;
const authUrl = `${AUTH_URL}?${new URLSearchParams({
  client_id: clientId,
  redirect_uri: redirectUri,
  response_type: 'code',
  scope: SCOPE,
  access_type: 'offline',
  prompt: 'consent',
}).toString()}`;

async function exchange(code) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`token exchange failed: ${res.status} ${JSON.stringify(data).slice(0, 300)}`);
  if (!data.refresh_token) {
    throw new Error('Google returned no refresh_token. Re-run and make sure you approve the consent screen as the alerts account (the URL already asks for prompt=consent).');
  }
  if (writeEnv) { saveToEnv(data.refresh_token); return; }
  console.log('\n=== add these to the career-ops .env at the data root ===');
  console.log(`GMAIL_CLIENT_ID=${clientId}`);
  console.log(`GMAIL_CLIENT_SECRET=${clientSecret}`);
  console.log(`GMAIL_REFRESH_TOKEN=${data.refresh_token}`);
  console.log('=== scopes granted:', data.scope || SCOPE, '===');
  console.log('Then test with:  node local/gmail-alerts.mjs --dry-run\n');
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') execFile('cmd.exe', ['/c', 'start', '', url], () => {});
    else if (process.platform === 'darwin') execFile('open', [url], () => {});
    else execFile('xdg-open', [url], () => {});
  } catch { /* printing the URL is enough */ }
}

if (manual) {
  console.log('\nOpen this URL in the browser signed in as the alerts mailbox, approve, then paste the full redirect URL (or just the code):\n');
  console.log(authUrl + '\n');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.question('redirect URL or code: ', async (answer) => {
    rl.close();
    const code = /[?&]code=([^&]+)/.exec(answer)?.[1] || answer.trim();
    if (!code) { console.error('No code found.'); process.exit(1); }
    try { await exchange(decodeURIComponent(code)); } catch (e) { console.error(e.message); process.exit(1); }
  });
} else {
  const server = createServer(async (req, res) => {
    const u = new URL(req.url, `http://127.0.0.1:${port}`);
    if (u.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
    const err = u.searchParams.get('error');
    const code = u.searchParams.get('code');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    try {
      if (err) throw new Error(`Google returned: ${err}`);
      if (!code) throw new Error('no code in callback');
      res.end('<h2>Gmail read-only access granted.</h2><p>You can close this tab and return to the terminal.</p>');
      server.close();
      await exchange(code);
    } catch (e) {
      res.end(`<h2>Failed</h2><pre>${String(e.message).replace(/</g, '&lt;')}</pre>`);
      server.close();
      console.error(e.message);
      process.exitCode = 1;
    }
  });
  server.listen(port, '127.0.0.1', () => {
    console.log('\nOpen this URL (browser should open automatically), signed in as the ALERTS mailbox:\n');
    console.log(authUrl + '\n');
    console.log(`Waiting for the Google redirect on ${redirectUri} …`);
    openBrowser(authUrl);
  });
}
