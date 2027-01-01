#!/usr/bin/env node
/**
 * Submit all canonical URLs from sitemap.xml to Bing / IndexNow instantly.
 *
 * Prerequisites:
 *   Ensure https://useledgerdrift.com/771b251b18c8bd7d373f10e200cdec56.txt is deployed live first!
 *
 * Usage:
 *   npm run indexnow              # Submit all sitemap.xml URLs to https://api.indexnow.org/indexnow
 *   npm run indexnow -- --dry-run # Print payload without sending network request
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, '..');

const HOST = 'useledgerdrift.com';
const KEY = '771b251b18c8bd7d373f10e200cdec56';
const KEY_LOCATION = `https://${HOST}/${KEY}.txt`;
const ENDPOINT = 'https://api.indexnow.org/indexnow';

const sitemapPath = path.join(repoRoot, 'sitemap.xml');
const sitemapXml = fs.readFileSync(sitemapPath, 'utf8');
const urlList = Array.from(sitemapXml.matchAll(/<loc>([^<]+)<\/loc>/g)).map((m) => m[1].trim());

if (urlList.length === 0) {
  console.error('Error: No <loc> URLs found in sitemap.xml');
  process.exit(1);
}

const payload = {
  host: HOST,
  key: KEY,
  keyLocation: KEY_LOCATION,
  urlList,
};

if (process.argv.includes('--dry-run')) {
  console.log('IndexNow dry-run payload:\n' + JSON.stringify(payload, null, 2));
  process.exit(0);
}

async function main() {
  console.log(`Verifying key file is live at ${KEY_LOCATION}...`);
  const keyCheck = await fetch(KEY_LOCATION);
  const keyText = (await keyCheck.text()).trim();
  if (!keyCheck.ok || keyText !== KEY) {
    console.error(`Key file check failed (HTTP ${keyCheck.status}). Push & deploy ${KEY}.txt first!`);
    process.exit(1);
  }
  console.log(`Key file verified live. Submitting ${urlList.length} URLs to IndexNow (Bing/Yandex/Naver/Seznam)...`);

  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  });

  const body = await res.text();
  if (res.status === 200 || res.status === 202) {
    console.log(`SUCCESS (HTTP ${res.status}): Submitted ${urlList.length} URLs to IndexNow.`);
  } else {
    console.error(`FAILED (HTTP ${res.status}): ${body}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('IndexNow submission error:', err);
  process.exit(1);
});
