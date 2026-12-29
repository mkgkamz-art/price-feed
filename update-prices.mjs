#!/usr/bin/env node
// Reads the current prices from the public pages named in a price file and writes them back. No dependencies.
// Usage: node scripts/update-prices.mjs [file]
//
// One small request after another, only to addresses that are already in the file and only where robots.txt
// allows it. A page that cannot be read, or a figure that looks wrong, leaves the old price and its old date.
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

const PAUSE_MS = 1500;
const TIMEOUT_MS = 20_000;
/** A bigger change than this between two runs is more likely a changed page than a changed price. */
const MAX_CHANGE = 0.4;

const FIGURES =
  /([\d,]+)곳 기준, (\d{4}-\d{2}-\d{2})\)은 약국 약제비 평균 ([\d,]+)원, 최저 ([\d,]+)원/;
const number = (text) => Number(text.replaceAll(',', ''));

/** The figures on a page, or null. */
export function readPage(html) {
  const text = html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, '');
  const found = FIGURES.exec(text);
  if (!found) return null;
  const [, places, date, average, lowest] = found;
  return {
    lowestMinor: number(lowest),
    averageMinor: number(average),
    places: number(places),
    date,
  };
}

/** Why a new figure must not be used, or null when it is fine. */
export function problem(old, next, today) {
  if (!next) return 'no figures on the page';
  if (!(next.lowestMinor > 0 && next.places > 0 && next.lowestMinor <= next.averageMinor))
    return 'the figures do not fit together';
  if (next.date > today || next.date < old.date) return `unexpected date ${next.date}`;
  for (const key of ['lowestMinor', 'averageMinor'])
    if (Math.abs(next[key] / old[key] - 1) > MAX_CHANGE) return `${key} went from ${old[key]} to ${next[key]}`;
  return null;
}

/** Whether robots.txt lets every reader open this path. Understands the plain prefixes in the "*" group. */
export function isAllowed(robots, path) {
  let applies = false;
  let inAgents = false;
  for (const line of robots.split(/\r?\n/)) {
    const [, key, value] = /^\s*([\w-]+)\s*:\s*([^#]*?)\s*(?:#.*)?$/.exec(line) ?? [];
    if (!key) continue;
    if (key.toLowerCase() === 'user-agent') {
      applies = value === '*' || (inAgents && applies);
      inAgents = true;
      continue;
    }
    inAgents = false;
    if (applies && key.toLowerCase() === 'disallow' && value && path.startsWith(value)) return false;
  }
  return true;
}

async function get(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

/** Today in Korea, where the dates on the pages come from. */
const koreanDate = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' }).format(new Date());

async function main(file) {
  const prices = JSON.parse(readFileSync(file, 'utf8'));
  const today = koreanDate();
  const robots = new Map();
  let updated = 0;
  let kept = 0;
  for (const market of Object.values(prices.markets))
    for (const product of market.products)
      for (const dose of product.doses) {
        const name = `${product.productId} ${dose.strengthMg ?? ''}`;
        let reason;
        try {
          const { origin, pathname } = new URL(dose.url);
          if (!robots.has(origin)) robots.set(origin, await get(`${origin}/robots.txt`));
          if (!isAllowed(robots.get(origin), pathname)) throw new Error('robots.txt does not allow it');
          const next = readPage(await get(dose.url));
          reason = problem(dose, next, today);
          if (!reason) Object.assign(dose, next);
        } catch (error) {
          reason = error.message;
        }
        if (reason) kept++;
        else updated++;
        console.log(reason ? `kept ${name}: ${reason}` : `ok   ${name}: ${dose.lowestMinor} (${dose.date})`);
        await new Promise((done) => setTimeout(done, PAUSE_MS));
      }
  console.log(`${updated} read, ${kept} kept`);
  if (updated > 0) {
    prices.generatedAt = today;
    prices.notice = prices.notice.replace(/on \d{4}-\d{2}-\d{2}/, `on ${today}`);
    writeFileSync(file, `${JSON.stringify(prices, null, 2)}\n`);
  }
  // A failed run tells the owner that a page has changed. What could be read is saved all the same.
  if (kept > 0) process.exitCode = 1;
}

if (basename(process.argv[1] ?? '') === 'update-prices.mjs') await main(process.argv[2] ?? 'seed/prices.seed.json');
