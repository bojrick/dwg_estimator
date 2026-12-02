#!/usr/bin/env node
/**
 * Repeatable 4-view Plan #21 Canvas Highlight Screenshot Harness.
 * Usage:
 *   node scripts/capture-plan21-views.mjs [--base-url http://127.0.0.1:5173] [--share S6Q8xYAmJ0s] [--label baseline] [--out ../storage/tmp/audit_screenshots/baseline]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = {
    baseUrl: 'http://127.0.0.1:5173',
    share: 'S6Q8xYAmJ0s',
    label: 'baseline',
    out: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--base-url' && v) { args.baseUrl = v; i++; }
    else if (k === '--share' && v) { args.share = v; i++; }
    else if (k === '--label' && v) { args.label = v; i++; }
    else if (k === '--out' && v) { args.out = v; i++; }
  }
  if (!args.out) {
    args.out = path.resolve(__dirname, '../../storage/tmp/audit_screenshots', args.label);
  } else {
    args.out = path.resolve(process.cwd(), args.out);
  }
  return args;
}

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);

function findChromeExecutable() {
  for (const p of CHROME_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error(`Chrome executable not found. Set CHROME_PATH env var. Checked: ${CHROME_CANDIDATES.join(', ')}`);
}

async function selectSheet(page, nameRegex) {
  const select = page.locator('select[title="Select drawing sheet for takeoff scope"]');
  await select.waitFor({ state: 'visible', timeout: 60000 });
  const targetVal = await select.evaluate((el, pattern) => {
    const re = new RegExp(pattern, 'i');
    const opt = Array.from(el.options).find((o) => re.test(o.textContent || ''));
    return opt ? opt.value : null;
  }, nameRegex.source);
  if (!targetVal) {
    throw new Error(`Sheet matching ${nameRegex} not found in sheet selector`);
  }
  const curVal = await select.inputValue();
  if (curVal !== targetVal) {
    await select.selectOption(targetVal);
  }
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await page.waitForTimeout(800);
}

async function zoomCanvasAt(page, rx = 0.5, ry = 0.45, steps = 5) {
  const canvas = page.locator('canvas').first();
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Canvas bounding box not available');
  const cx = box.x + box.width * rx;
  const cy = box.y + box.height * ry;
  await page.mouse.move(cx, cy);
  for (let i = 0; i < steps; i++) {
    await page.mouse.wheel(0, -180);
    await page.waitForTimeout(80);
  }
  await page.waitForTimeout(350);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  fs.mkdirSync(args.out, { recursive: true });
  const executablePath = findChromeExecutable();

  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    page.on('pageerror', (err) => console.error('PAGEERROR:', err.message));

    const captureView = async (outPath) => {
      await page.locator('canvas').first().waitFor({ state: 'visible', timeout: 15000 });
      await page.screenshot({ path: outPath });
      console.log('Saved:', outPath);
    };

    const targetUrl = `${args.baseUrl.replace(/\/$/, '')}/?share=${encodeURIComponent(args.share)}&view=architectural`;
    console.log(`Opening ${targetUrl}`);
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 90000 });

    const sheetSelect = page.locator('select[title="Select drawing sheet for takeoff scope"]');
    await sheetSelect.waitFor({ state: 'attached', timeout: 90000 });
    // Ensure Split view mode is active on desktop so both canvas and takeoff panel are visible
    const splitBtn = page.locator('button', { hasText: /^Split$/i }).first();
    if (await splitBtn.count()) {
      await splitBtn.click().catch(() => {});
    }
    await sheetSelect.waitFor({ state: 'visible', timeout: 90000 });
    await page.locator('canvas').first().waitFor({ state: 'visible', timeout: 20000 });
    await page.waitForTimeout(800);

    // View 1: Sheet #3 (Typical Floor) — 3BHK Flat + Central Core zoom
    await selectSheet(page, /TYPICAL FLOOR WORKING PLAN \(BLOCK - A \+ B\)/);
    const roomsStepBtn = page.locator('button', { hasText: /Rooms\s*&\s*openings/i }).first();
    await roomsStepBtn.waitFor({ state: 'visible', timeout: 15000 });
    await roomsStepBtn.click();
    await page.waitForTimeout(400);
    const roomsTab = page.locator('button', { hasText: /^Rooms\s*\(/i }).first();
    await roomsTab.waitFor({ state: 'visible', timeout: 15000 });
    await roomsTab.click();
    await page.waitForTimeout(400);
    await zoomCanvasAt(page, 0.5, 0.43, 5);
    const view1Path = path.join(args.out, '01_sheet3_flat_core.png');
    await captureView(view1Path);

    // View 2: Sheet #3 (Typical Floor) — Doors & Windows click-highlight close-up (select W)
    const openingsTab = page.locator('button', { hasText: /^Doors\s*&\s*windows/i }).first();
    await openingsTab.click();
    await page.waitForTimeout(450);
    const wRow = page.locator('div.cursor-pointer').filter({ has: page.locator('input[value="W"]') }).first();
    const targetOpeningRow = (await wRow.count())
      ? wRow
      : page.locator('div.cursor-pointer').filter({ has: page.locator('input[value="D1"]') }).first();
    if (await targetOpeningRow.count()) {
      const rbox = await targetOpeningRow.boundingBox();
      if (rbox) {
        // Click outer padding edge so inner grid stopPropagation doesn't swallow the row highlight click
        await page.mouse.click(rbox.x + 4, rbox.y + 4);
        await page.waitForTimeout(450);
      }
    }
    await zoomCanvasAt(page, 0.45, 0.42, 3);
    const view2Path = path.join(args.out, '02_sheet3_doors_windows.png');
    await captureView(view2Path);

    // View 3: Sheet #5 (Ground Floor) — H.P PARKING + Shops 1-5
    await selectSheet(page, /GROUND FLOOR WORKING PLAN \(BLOCK - A \+ B\)/);
    if (await roomsTab.isVisible()) await roomsTab.click();
    await page.waitForTimeout(500);
    await zoomCanvasAt(page, 0.5, 0.44, 3);
    const view3Path = path.join(args.out, '03_sheet5_ground_floor.png');
    await captureView(view3Path);

    // View 4: Sheet #6 (Section - BB) — full section view
    await selectSheet(page, /SECTION - BB \(BLOCK :- A \+B\)/);
    if (await roomsTab.isVisible()) await roomsTab.click();
    await page.waitForTimeout(500);
    const view4Path = path.join(args.out, '04_sheet6_section_bb.png');
    await captureView(view4Path);

    // View 5: Sheet #3 (Typical Floor) — Wall, Parapet & Glass Railing color-coded overlay
    await selectSheet(page, /TYPICAL FLOOR WORKING PLAN \(BLOCK - A \+ B\)/);
    const scopeStepBtn = page.locator('button', { hasText: /Sheet\s*&\s*layers/i }).first();
    if (await scopeStepBtn.isVisible()) {
      await scopeStepBtn.click();
      await page.waitForTimeout(450);
    }
    await zoomCanvasAt(page, 0.5, 0.43, 5);
    const view5Path = path.join(args.out, '05_sheet3_walls_railings.png');
    await captureView(view5Path);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
