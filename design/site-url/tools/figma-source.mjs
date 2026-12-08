#!/usr/bin/env node
/**
 * Frozen deterministic Figma source builder for the AEM migration pipeline.
 *
 *   node design/site-url/tools/figma-source.mjs --capture <dir>
 *
 * Reads a Figma capture (capture.json, dump.json, frames/, images/) written by
 * orchestrator/figma.mjs and writes the static snapshot discover.mjs and parity.mjs load in place
 * of a live URL. Every element is then measured in Chromium at each frame's width against Figma's
 * own coordinates; a container whose flex layout drifts is rebuilt with its children at Figma's
 * absolute positions, so the DOM under the overlaid render is always where the design puts it.
 *
 * No agent may hand-write, edit or estimate the output of this tool.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { createPage, launchBrowser, navigate } from './lib/browser.mjs';
import { buildFigmaSnapshot, expectedBoxes } from './lib/figma-snapshot.mjs';
import { parseArgs, writeJson } from './lib/util.mjs';

/** Figma reports fractional boxes; anything within this many pixels is where Figma puts it. */
export const GEOMETRY_TOLERANCE_PX = 1;
const MAX_PASSES = 4;

function usage() {
  console.log(`
figma-source.mjs - build and verify the static snapshot of a Figma capture

  --capture <dir>   Capture directory holding capture.json and dump.json (required)
  --no-overlay      Do not lay the Figma render over the reconstruction (debugging only)
  --help
`);
}

/** Measures every Figma node at one width and reports those not where Figma puts them. */
async function measure(browser, url, width, expected) {
  const page = await createPage(browser, { width });
  try {
    await navigate(page, url);
    const measured = await page.evaluate(() => {
      const root = document.querySelector('.figma-frame');
      if (!root) return null;
      const origin = root.getBoundingClientRect();
      return Array.from(root.querySelectorAll('[data-figma-id]')).concat(root).map((element) => {
        const rect = element.getBoundingClientRect();
        return {
          id: element.dataset.figmaId,
          x: rect.x - origin.x, y: rect.y - origin.y, w: rect.width, h: rect.height,
          flex: element.dataset.figmaLayout === 'flex',
        };
      });
    });
    if (!measured) return { frame: null, deviations: [], measured: 0 };
    const deviations = [];
    for (const box of measured) {
      const want = expected[box.id];
      if (!want) continue;
      const delta = Math.max(Math.abs(box.x - want.x), Math.abs(box.y - want.y), Math.abs(box.w - want.w), Math.abs(box.h - want.h));
      if (delta > GEOMETRY_TOLERANCE_PX) {
        deviations.push({ id: box.id, parent: want.parent, delta: Math.round(delta * 100) / 100, measured: box, expected: want });
      }
    }
    return { deviations, measured: measured.length };
  } finally {
    await page.context().close();
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2), { values: ['capture'], flags: ['no-overlay', 'help'] });
  if (options.help || !options.capture) {
    usage();
    process.exitCode = options.help ? 0 : 2;
    return;
  }
  const captureDir = path.resolve(options.capture);
  const dump = JSON.parse(fs.readFileSync(path.join(captureDir, 'dump.json'), 'utf8'));
  const expected = expectedBoxes(dump);
  const absolute = new Set();
  const passes = [];
  let snapshot;
  let unresolved = [];

  const browser = await launchBrowser();
  try {
    for (let pass = 1; pass <= MAX_PASSES; pass += 1) {
      snapshot = buildFigmaSnapshot({ captureDir, overlay: !options['no-overlay'], absolute });
      const report = {};
      let added = 0;
      unresolved = [];
      for (const width of snapshot.breakpoints) {
        const result = await measure(browser, snapshot.url, width, expected[width]);
        report[width] = { measured: result.measured, deviations: result.deviations.length };
        for (const deviation of result.deviations) {
          // A box out of place is fixed by placing its parent's children absolutely; one that is
          // the wrong size, or is already absolutely placed, cannot be improved that way.
          if (deviation.parent && !absolute.has(deviation.parent)) {
            absolute.add(deviation.parent);
            added += 1;
          } else {
            unresolved.push({ width, ...deviation });
          }
        }
      }
      passes.push({ pass, absolute: absolute.size, report });
      console.log(`  pass ${pass}: ${Object.entries(report).map(([width, entry]) => `${width}px ${entry.deviations} off`).join(', ')}`
        + (added ? `; ${added} container(s) switched to absolute placement` : ''));
      if (!added) break;
    }
  } finally {
    await browser.close();
  }

  const status = unresolved.length ? 'WARN' : 'PASS';
  const manifest = {
    schema_version: 1,
    status,
    url: snapshot.url,
    index: path.basename(snapshot.indexPath),
    breakpoints: snapshot.breakpoints,
    frames: snapshot.frames.map(({ id, name, width, height, render }) => ({ id, name, width, height, render })),
    fonts: snapshot.fonts,
    assets: snapshot.assets,
    absolute_containers: [...absolute],
    geometry: { tolerance_px: GEOMETRY_TOLERANCE_PX, passes, unresolved: unresolved.slice(0, 50) },
    warnings: snapshot.warnings,
  };
  writeJson(path.join(captureDir, 'snapshot.json'), manifest);
  for (const warning of snapshot.warnings) console.log(`  WARN ${warning}`);
  if (unresolved.length) console.log(`  WARN ${unresolved.length} node(s) still off by more than ${GEOMETRY_TOLERANCE_PX}px; see snapshot.json`);
  console.log(`Snapshot: ${snapshot.url}`);
  console.log(`Breakpoints: ${snapshot.breakpoints.join(', ')}`);
}

main().catch((error) => {
  console.error(`figma-source.mjs failed: ${error.stack || error.message}`);
  process.exitCode = 1;
});
