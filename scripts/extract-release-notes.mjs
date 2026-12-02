#!/usr/bin/env node
// Extracts the matching release notes section from CHANGELOG.md for a given tag/version.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function extractReleaseNotes(changelogText, tagOrVersion) {
  const cleanVer = String(tagOrVersion || '').trim().replace(/^v/i, '');
  if (!cleanVer) return '';

  const lines = String(changelogText || '').split(/\r?\n/);
  const headingRx = new RegExp(`^##\\s+\\[v?${escapeRegex(cleanVer)}\\](?:\\s|$)`, 'i');
  const nextHeadingRx = /^##\s+\[/;

  let startIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (headingRx.test(lines[i].trim())) {
      startIdx = i + 1;
      break;
    }
  }
  if (startIdx === -1) return '';

  let endIdx = lines.length;
  for (let i = startIdx; i < lines.length; i++) {
    if (nextHeadingRx.test(lines[i].trim())) {
      endIdx = i;
      break;
    }
  }

  const bodyLines = lines.slice(startIdx, endIdx);
  while (bodyLines.length > 0 && !bodyLines[0].trim()) bodyLines.shift();
  while (bodyLines.length > 0) {
    const tail = bodyLines[bodyLines.length - 1].trim();
    if (!tail || tail === '---') {
      bodyLines.pop();
    } else {
      break;
    }
  }

  return bodyLines.join('\n');
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const tag = process.argv[2];
  const outPath = process.argv[3];
  if (!tag) {
    console.error('Usage: node scripts/extract-release-notes.mjs <tag-or-version> [output-file]');
    process.exit(1);
  }
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const changelogPath = path.resolve(__dirname, '..', 'CHANGELOG.md');
  const changelog = fs.readFileSync(changelogPath, 'utf8');
  const notes = extractReleaseNotes(changelog, tag);
  if (!notes) {
    console.error(`No changelog section found for version "${tag}" in ${changelogPath}`);
    process.exit(1);
  }
  if (outPath) {
    const resolvedOut = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, notes + '\n', 'utf8');
  } else {
    process.stdout.write(notes + '\n');
  }
}
