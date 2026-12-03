/**
 * Visual inspection on fixture pages in a real browser: a clean page passes; a page that scrolls sideways on a phone,
 * a picture that does not load and text too faint to read each fail with an instruction; small tap targets and
 * below-AA contrast are warnings, not failures; and the Verifier's "looks" check carries it all.
 *
 *   npm run test:visual
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { judge, VisualInspect } from "../src/orchestrator/VisualInspect.js";
import { Verifier } from "../src/orchestrator/Verifier.js";

const page = (body: string, css = "") => `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0;font:16px system-ui;background:#fff;color:#111}${css}</style></head><body>${body}</body></html>`;
const site = (name: string, html: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ab-visual-${name}-`));
  fs.mkdirSync(path.join(dir, "dist"));
  fs.writeFileSync(path.join(dir, "dist", "index.html"), html);
  return dir;
};

let passed = 0;
const check = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`[PASS] ${name}`);
};

await check("the verdicts follow from what a page measures (no browser)", () => {
  const clean = { width: 390, scrollWidth: 390, overflow: [], brokenImages: [], contrast: [], tiny: [] };
  assert.deepEqual(judge("phone", clean), []);
  const wide = judge("phone", { ...clean, scrollWidth: 900, overflow: [{ el: 'table.prices "Plan"', right: 900 }] });
  assert.equal(wide[0].severity, "error");
  assert.match(wide[0].message, /scrolls sideways; pushed out by table\.prices/);
  const faint = judge("desktop", { ...clean, contrast: [{ el: "p.note", ratio: 1.4, large: false }, { el: "p.soft", ratio: 3.9, large: false }] });
  assert.deepEqual(faint.map((f) => f.severity), ["error", "warning"], "below 2:1 cannot be read; below AA is a warning");
  assert.equal(judge("phone", { ...clean, tiny: [{ el: "a.x", w: 12, h: 12 }] })[0].severity, "warning");
});

const good = site("good", page(`<main style="max-width:100%;padding:16px"><h1>Bookings</h1><p>Pick a day and a time.</p><button style="padding:12px 20px;font-size:16px">Book a table</button></main>`));
await check("a clean page passes at desktop and phone widths, with a screenshot of each", async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "ab-visual-shots-"));
  const report = await VisualInspect.inspect(path.join(good, "dist"), out);
  assert.ok(report, "a browser is available");
  assert.deepEqual(report!.findings, []);
  assert.equal(report!.passed, true);
  assert.ok(report!.screenshots.desktop && fs.statSync(report!.screenshots.desktop).size > 1000);
  assert.ok(report!.screenshots.phone && fs.statSync(report!.screenshots.phone).size > 1000);
});

await check("a page that scrolls sideways on a phone fails, and names what pushes it out", async () => {
  const report = await VisualInspect.inspect(path.join(site("wide", page(`<h1>Prices</h1><div class="strip" style="width:900px;background:#eee">Plans side by side</div>`)), "dist"));
  const overflow = report!.findings.filter((f) => f.check === "overflow");
  assert.equal(report!.passed, false);
  assert.deepEqual(overflow.map((f) => f.viewport), ["phone"], "it fits a desk, not a phone");
  assert.match(overflow[0].message, /div\.strip/);
});

await check("a picture that does not load fails", async () => {
  const report = await VisualInspect.inspect(path.join(site("img", page(`<h1>Menu</h1><img src="missing/dish.png" alt="Dish" width="200" height="120">`)), "dist"));
  assert.ok(report!.findings.some((f) => f.check === "broken-image" && /missing\/dish\.png/.test(f.message)));
  assert.equal(report!.passed, false);
});

await check("text too faint to read fails; text a little below AA is only a warning", async () => {
  const faint = await VisualInspect.inspect(path.join(site("faint", page(`<h1>Welcome</h1><p class="ghost" style="color:#e8e8e8">Opening hours</p>`)), "dist"));
  const ghost = faint!.findings.find((f) => f.check === "contrast" && /p\.ghost/.test(f.message));
  assert.equal(ghost?.severity, "error");
  const soft = await VisualInspect.inspect(path.join(site("soft", page(`<h1>Welcome</h1><p class="soft" style="color:#8a8a8a">Opening hours</p>`)), "dist"));
  const note = soft!.findings.find((f) => f.check === "contrast" && /p\.soft/.test(f.message));
  assert.equal(note?.severity, "warning");
  assert.equal(soft!.passed, true);
});

await check("white text over a hero picture (a sibling image, not a parent background) is not called faint", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  const hero = page(`<section style="position:relative;height:400px"><img src="data:image/png;base64,${png}" alt="" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"><h1 class="over" style="position:relative;color:#fff;margin:0;padding:40px">Keep the lights on</h1></section>`);
  const report = await VisualInspect.inspect(path.join(site("hero", hero), "dist"));
  assert.ok(!report!.findings.some((f) => /h1\.over/.test(f.message)), JSON.stringify(report!.findings));
  assert.equal(report!.passed, true);
});

await check("tiny buttons on a phone are a warning", async () => {
  const report = await VisualInspect.inspect(path.join(site("tiny", page(`<h1>Cart</h1><button style="width:14px;height:14px;padding:0;font-size:10px">x</button>`)), "dist"));
  assert.ok(report!.findings.some((f) => f.check === "tap-target" && f.viewport === "phone" && f.severity === "warning"));
  assert.equal(report!.passed, true);
});

await check("the Verifier's looks check carries the findings as instructions", async () => {
  const ok = await Verifier.looksCheck(good);
  assert.equal(ok?.name, "looks");
  assert.equal(ok?.passed, true);
  assert.match(ok!.output, /fits the screen/);
  const bad = await Verifier.looksCheck(site("bad", page(`<div style="width:1000px">wide</div>`)));
  assert.equal(bad?.passed, false);
  assert.match(bad!.output, /scrolls sideways/);
  assert.equal(await Verifier.looksCheck(fs.mkdtempSync(path.join(os.tmpdir(), "ab-visual-none-"))), null, "no build, nothing claimed");
});

console.log(`\nAll ${passed} visual inspection checks passed.`);
process.exit(0);
