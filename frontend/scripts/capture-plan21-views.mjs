#!/usr/bin/env node
/**
 * Repeatable Multi-Plan Canvas Highlight & QTO Screenshot Harness.
 * Reads share tokens from CLI flags or env vars (never hardcoded live tokens).
 *
 * Usage:
 *   node scripts/capture-plan21-views.mjs \
 *     --share <PLAN21_SHARE> \
 *     [--plan18-share <PLAN18_SHARE>] \
 *     [--plan20-share <PLAN20_SHARE>] \
 *     [--plan22-share <PLAN22_SHARE>] \
 *     [--view architectural|electrical|structural|all] \
 *     [--base-url http://127.0.0.1:5173] \
 *     [--auth-token <TOKEN>] \
 *     [--label baseline] \
 *     [--out ../storage/tmp/audit_screenshots/baseline]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = {
    baseUrl: process.env.PLANVAULT_BASE_URL || 'http://127.0.0.1:5173',
    share: process.env.PLANVAULT_SHARE || '',
    plan18Share: process.env.PLAN18_SHARE || '',
    plan20Share: process.env.PLAN20_SHARE || '',
    plan22Share: process.env.PLAN22_SHARE || '',
    authToken: process.env.PLANVAULT_AUTH_TOKEN || '',
    view: '',
    label: 'baseline',
    out: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--base-url' && v) { args.baseUrl = v; i++; }
    else if (k === '--share' && v) { args.share = v; i++; }
    else if (k === '--plan18-share' && v) { args.plan18Share = v; i++; }
    else if (k === '--plan20-share' && v) { args.plan20Share = v; i++; }
    else if (k === '--plan22-share' && v) { args.plan22Share = v; i++; }
    else if (k === '--auth-token' && v) { args.authToken = v; i++; }
    else if (k === '--view' && v) { args.view = v; i++; }
    else if (k === '--label' && v) { args.label = v; i++; }
    else if (k === '--out' && v) { args.out = v; i++; }
  }
  if (!args.view) {
    args.view =
      args.plan18Share || args.plan20Share || args.plan22Share ? 'all' : 'architectural';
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

async function openShareView(page, baseUrl, share, view, waitForSheetSelector = true) {
  const targetUrl = `${baseUrl.replace(/\/$/, '')}/?share=${encodeURIComponent(share)}&view=${encodeURIComponent(view)}`;
  console.log(`Opening ${targetUrl}`);
  await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 90000 });
  if (waitForSheetSelector) {
    const sheetSelect = page.locator('select[title="Select drawing sheet for takeoff scope"]');
    await sheetSelect.waitFor({ state: 'attached', timeout: 90000 });
    const splitBtn = page.locator('button', { hasText: /^Split$/i }).first();
    if (await splitBtn.count()) {
      await splitBtn.click().catch(() => { });
    }
    await sheetSelect.waitFor({ state: 'visible', timeout: 90000 });
  }
  await page.locator('canvas').first().waitFor({ state: 'visible', timeout: 25000 });
  await page.waitForTimeout(900);
}

async function capturePlan21Arch(page, args, captureView) {
  await openShareView(page, args.baseUrl, args.share, 'architectural', true);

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
  await captureView(path.join(args.out, '01_sheet3_flat_core.png'));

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
      await page.mouse.click(rbox.x + 4, rbox.y + 4);
      await page.waitForTimeout(450);
    }
  }
  await zoomCanvasAt(page, 0.45, 0.42, 3);
  await captureView(path.join(args.out, '02_sheet3_doors_windows.png'));

  // View 3: Sheet #5 (Ground Floor) — H.P PARKING + Shops 1-5
  await selectSheet(page, /GROUND FLOOR WORKING PLAN \(BLOCK - A \+ B\)/);
  if (await roomsTab.isVisible()) await roomsTab.click();
  await page.waitForTimeout(500);
  await zoomCanvasAt(page, 0.5, 0.44, 3);
  await captureView(path.join(args.out, '03_sheet5_ground_floor.png'));

  // View 4: Sheet #6 (Section - BB) — full section view
  await selectSheet(page, /SECTION - BB \(BLOCK :- A \+B\)/);
  if (await roomsTab.isVisible()) await roomsTab.click();
  await page.waitForTimeout(500);
  await captureView(path.join(args.out, '04_sheet6_section_bb.png'));

  // View 5: Sheet #3 (Typical Floor) — Highlight Inspector & Wall/Component overlays
  await selectSheet(page, /TYPICAL FLOOR WORKING PLAN \(BLOCK - A \+ B\)/);
  const scopeStepBtn = page.locator('button', { hasText: /Sheet\s*&\s*layers/i }).first();
  if (await scopeStepBtn.isVisible()) {
    await scopeStepBtn.click();
    await page.waitForTimeout(450);
  }
  await zoomCanvasAt(page, 0.5, 0.43, 5);
  await captureView(path.join(args.out, '05_sheet3_walls_railings.png'));
}

async function capturePlan18Arch(page, args, captureView) {
  await openShareView(page, args.baseUrl, args.plan18Share, 'architectural', true);

  // Plan #18 Ground Floor
  await selectSheet(page, /PARKING|GROUND|sheet_18/i).catch(async () => {
    const sel = page.locator('select[title="Select drawing sheet for takeoff scope"]');
    const val = await sel.evaluate((el) => {
      const opt = Array.from(el.options).find((o) => !/detail|section|elevation/i.test(o.textContent || ''));
      return opt?.value || el.options[0]?.value || null;
    });
    if (val) await sel.selectOption(val);
  });
  const roomsStepBtn = page.locator('button', { hasText: /Rooms\s*&\s*openings/i }).first();
  if (await roomsStepBtn.isVisible()) await roomsStepBtn.click();
  await page.waitForTimeout(600);
  await captureView(path.join(args.out, '06_plan18_ground_floor.png'));

  // Plan #18 Typical Floor
  const sel = page.locator('select[title="Select drawing sheet for takeoff scope"]');
  const typVal = await sel.evaluate((el) => {
    const cur = el.value;
    const opt = Array.from(el.options).find(
      (o) => o.value !== cur && /columns\s*&\s*beams|typical/i.test(o.textContent || '')
    );
    return opt?.value || null;
  });
  if (typVal) {
    await sel.selectOption(typVal);
    await page.waitForTimeout(800);
  }
  await captureView(path.join(args.out, '07_plan18_typical_floor.png'));
}

async function capturePlan20Elec(page, args, captureView) {
  await openShareView(page, args.baseUrl, args.plan20Share, 'electrical', false);
  await page.getByText('Electrical layer & symbol detection').waitFor({ timeout: 25000 }).catch(() => {});
  await page.waitForTimeout(800);
  await captureView(path.join(args.out, '08_plan20_electrical_step1.png'));

  const boqStep = page.locator('button', { hasText: /BOQ\s*&\s*audit/i }).first();
  if (await boqStep.isVisible()) {
    await boqStep.click();
    await page.waitForTimeout(500);
  }
  await captureView(path.join(args.out, '09_plan20_electrical_boq.png'));
}

async function capturePlan22Struct(page, args, captureView) {
  await openShareView(page, args.baseUrl, args.plan22Share, 'structural', false);
  const slabsTab = page.locator('button', { hasText: /Slabs/i }).first();
  if (await slabsTab.count()) {
    await slabsTab.click().catch(() => { });
    await page.waitForTimeout(500);
  }
  await captureView(path.join(args.out, '10_plan22_structural_slabs.png'));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.share && !args.plan18Share && !args.plan20Share && !args.plan22Share) {
    console.error(
      'Error: Missing share token. Pass --share <TOKEN> (or set PLANVAULT_SHARE / PLAN18_SHARE / PLAN20_SHARE / PLAN22_SHARE).'
    );
    process.exit(1);
  }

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
    if (args.authToken) {
      await context.addInitScript((tok) => {
        try {
          window.localStorage.setItem('auth_token', tok);
          window.localStorage.setItem('token', tok);
        } catch { }
      }, args.authToken);
    }
    const page = await context.newPage();
    page.on('pageerror', (err) => console.error('PAGEERROR:', err.message));

    const captureView = async (outPath) => {
      await page.locator('canvas').first().waitFor({ state: 'visible', timeout: 15000 });
      await page.screenshot({ path: outPath });
      console.log('Saved:', outPath);
    };

    const wantArch = args.view === 'architectural' || args.view === 'all';
    const wantElec = args.view === 'electrical' || args.view === 'all';
    const wantStruct = args.view === 'structural' || args.view === 'all';

    if (wantArch && args.share) await capturePlan21Arch(page, args, captureView);
    if (wantArch && args.plan18Share) await capturePlan18Arch(page, args, captureView);
    if (wantElec && args.plan20Share) await capturePlan20Elec(page, args, captureView);
    if (wantStruct && args.plan22Share) await capturePlan22Struct(page, args, captureView);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
