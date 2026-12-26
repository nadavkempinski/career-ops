#!/usr/bin/env node
// check-resume-lines.mjs — enforces the one-line rule on resumes.
// Usage: node check-resume-lines.mjs <resume.md> [...]
// Fails (exit 1) if any Technical-Skills line is longer than 100 chars,
// or any bullet line is longer than 102 chars, including the markdown markers.
// The thresholds assume the Word template (Calibri 11, 0.75in side margins).

import { readFileSync } from 'node:fs';

const MAX_SKILL = 100;
const MAX_BULLET = 102;

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error('usage: node check-resume-lines.mjs <resume.md> [...]');
  process.exit(2);
}

let bad = 0;
for (const file of files) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    console.error(`cannot read ${file}: ${err.message}`);
    process.exitCode = 2;
    continue;
  }
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    const isSkill = /^\*\*[^*]+:\*\*/.test(line);
    const isBullet = /^- /.test(line);
    if (!isSkill && !isBullet) return;
    const max = isSkill ? MAX_SKILL : MAX_BULLET;
    const rendered = line.replace(/^- /, "").replace(/\*\*/g, "");
    if (rendered.length > max) {
      bad += 1;
      console.log(`${file}:${i + 1} (${rendered.length} > ${max}): ${line}`);
    }
  });
}

if (bad > 0) {
  console.log(`FAIL: ${bad} line(s) over the one-line limit`);
  process.exit(1);
}
console.log(`OK: ${files.length} file(s) fit the one-line rule (skills <= ${MAX_SKILL}, bullets <= ${MAX_BULLET} chars)`);
