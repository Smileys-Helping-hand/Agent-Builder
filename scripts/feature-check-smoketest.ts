/**
 * Feature check: the spec is the customer's words, and a feature only counts when using it in a browser shows it.
 *
 * Two small sites with the same words ("Book", "Reference", "Cancel"): one books, saves and cancels for real; the
 * other is the reworded template (its form says "Thanks, we'll be in touch" and keeps nothing). A scripted tester
 * (no model) drives both through the same journeys, so these checks are about the rules, not a model's mood:
 *   - the spec reads the customer's words, not the builder's own instructions;
 *   - the working site's booking, saving and cancelling verify; the reworded one's fail, on the same steps;
 *   - words that were on the page before anything was done prove nothing (and "works" without proof is refused);
 *   - a journey that verified is replayed without the model, and one that no longer passes is explored again;
 *   - a run that runs out of budget leaves requirements untested, which is not passed;
 *   - a second reader who is not convinced makes it partial.
 *
 *   npx tsx scripts/feature-check-smoketest.ts
 */
import fs from "fs";
import os from "os";
import path from "path";

import { checkLines, colourName, countsAsEvidence, describeReport, judgeJourney, keptJourneys, matchable, parseMove, parsePlan, REPLY_TOKENS, runFeatureCheck, shows, skepticPrompt, type Journey, type Snapshot } from "../src/orchestrator/FeatureCheck.js";
import { customerWords, guessKind, parseSpec, sentenceSpec, type FeatureSpec } from "../src/orchestrator/FeatureSpec.js";
import { findBrowser } from "../src/orchestrator/SiteAudit.js";

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "[PASS]" : "[FAIL]"} ${name}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures++;
};

// ── The two sites ───────────────────────────────────────────────────────────
const page = (script: string) => `<!doctype html><html><head><meta charset="utf-8"><title>Harbour Dental</title></head><body>
<h1>Harbour Dental</h1>
<p>Book a check-up. You get a reference. Cancel any time with your reference.</p>
<section aria-label="Book"><h2>Book</h2>
<label>Name <input name="name"></label>
<label>Phone <input name="phone"></label>
<button id="book">Book</button>
<p id="msg"></p></section>
<section aria-label="Your bookings"><h2>Your bookings</h2><ul id="list"></ul></section>
<section aria-label="Cancel"><h2>Cancel</h2>
<label>Reference <input name="ref"></label>
<button id="cancel">Cancel booking</button>
<p id="cmsg"></p></section>
<script>${script}</script></body></html>`;

const working = page(`
const load = () => JSON.parse(localStorage.getItem("bookings") || "[]");
const save = (b) => localStorage.setItem("bookings", JSON.stringify(b));
const draw = () => { document.getElementById("list").innerHTML = load().map((b) => "<li>" + b.ref + " " + b.name + "</li>").join(""); };
let n = 1000;
document.getElementById("book").onclick = () => {
  const name = document.querySelector("[name=name]").value.trim();
  const phone = document.querySelector("[name=phone]").value.replace(/\\s/g, "");
  if (!/^0\\d{9}$/.test(phone)) { document.getElementById("msg").textContent = "Enter a 10-digit phone number"; return; }
  const ref = "HD-" + (++n);
  save([...load(), { ref, name }]); draw();
  document.getElementById("msg").textContent = "Booked: " + ref;
};
document.getElementById("cancel").onclick = () => {
  const ref = document.querySelector("[name=ref]").value.trim().toUpperCase();
  const left = load().filter((b) => b.ref !== ref);
  if (left.length === load().length) { document.getElementById("cmsg").textContent = "No booking " + ref; return; }
  save(left); draw(); document.getElementById("cmsg").textContent = "Cancelled " + ref;
};
draw();`);

const reworded = page(`
document.getElementById("book").onclick = () => { document.getElementById("msg").textContent = "Thanks, we'll be in touch"; };
document.getElementById("cancel").onclick = () => { document.getElementById("cmsg").textContent = "Thanks, we'll be in touch"; };`);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feature-check-"));
const site = (name: string, html: string) => {
  const d = path.join(dir, name);
  fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, "index.html"), html);
  return d;
};
const workingDir = site("working", working);
const rewordedDir = site("reworded", reworded);

const brief = `The project is our "Booking" site template. Tailor it.

Business: Harbour Dental
What was asked for, in their words:
Patients book a check-up with their name and phone, and get a reference. Bookings are kept after a reload. They can cancel with the reference.

The site must show:
- reference

How to build it:
- Everything asked for above, visible on the page
- Never invent contact details`;

const spec: FeatureSpec = {
  briefHash: "test",
  source: "model",
  writtenAt: new Date().toISOString(),
  requirements: [
    { id: "R1", text: "Book with name and phone and get a reference", kind: "behaviour", severity: "must", accept: "fill name and phone, press Book, see a reference" },
    { id: "R2", text: "Bookings are kept after a reload", kind: "behaviour", severity: "must", accept: "book, reload, the booking is still listed" },
    { id: "R3", text: "Cancel with the reference", kind: "behaviour", severity: "must", accept: "enter the reference, cancel, it is gone" },
    { id: "R4", text: "Shows the practice name", kind: "content", severity: "must", accept: "the page says Harbour Dental" },
    { id: "R5", text: "Works on a phone", kind: "look", severity: "must", accept: "no sideways scrolling" }
  ]
};

// ── A scripted tester: reads the outline in the prompt and plays a fixed journey per requirement ─────────────
const numberOf = (prompt: string, kind: string, name: string) => new RegExp(`\\[(\\d+)\\] ${kind} "${name}"`).exec(prompt)?.[1];
const region = (prompt: string, name: string) => new RegExp(`\\(S(\\d+)\\) section "${name}"`).exec(prompt)?.[1];
type Script = (prompt: string, done: number) => object;
const scripts: Record<string, Script> = {
  R1: (p, i) =>
    [
      { action: "fill", target: numberOf(p, "textbox", "Name"), value: "Lerato" },
      { action: "fill", target: numberOf(p, "textbox", "Phone"), value: "082 123 4567" },
      { action: "click", target: numberOf(p, "button", "Book") },
      { action: "check", text: "Booked: HD-", present: true },
      { action: "done", verdict: "works", why: "a reference was shown" }
    ][i],
  R2: (p, i) =>
    [
      { action: "fill", target: numberOf(p, "textbox", "Name"), value: "Lerato" },
      { action: "fill", target: numberOf(p, "textbox", "Phone"), value: "0821234567" },
      { action: "click", target: numberOf(p, "button", "Book") },
      { action: "reload" },
      { action: "check", text: "HD-1001 Lerato", present: true, within: `S${region(p, "Your bookings")}` },
      { action: "done", verdict: "works", why: "still listed after reload" }
    ][i],
  R3: (p, i) =>
    [
      { action: "fill", target: numberOf(p, "textbox", "Name"), value: "Sipho" },
      { action: "fill", target: numberOf(p, "textbox", "Phone"), value: "0831112222" },
      { action: "click", target: numberOf(p, "button", "Book") },
      { action: "check", text: "HD-1001", present: true, within: `S${region(p, "Your bookings")}` },
      { action: "fill", target: numberOf(p, "textbox", "Reference"), value: "HD-1001" },
      { action: "click", target: numberOf(p, "button", "Cancel booking") },
      { action: "check", text: "HD-1001 Sipho", present: false, within: `S${region(p, "Your bookings")}` },
      { action: "done", verdict: "works", why: "gone after cancelling" }
    ][i],
  R4: (_p, i) => [{ action: "check", text: "Harbour Dental", present: true }, { action: "done", verdict: "works", why: "named" }][i]
};
let calls = 0;
const tester = (skeptic: boolean) => async (prompt: string) => {
  calls++;
  if (/^A tester says this requirement/.test(prompt)) return JSON.stringify({ shown: skeptic, why: skeptic ? "the steps show it" : "not convinced" });
  if (/^A QA tester is about to check/.test(prompt)) return '{"plan":["Fill Name","Fill Phone","Click Book","Check the reference"]}';
  const id = /The requirement \(\w+\): (.+)/.exec(prompt)?.[1] ?? "";
  const req = spec.requirements.find((r) => r.text === id)!;
  const done = (/What you have done so far:\n([\s\S]*?)\n\n/.exec(prompt)?.[1] ?? "").split("\n").filter((l) => /^\d+\. /.test(l)).length;
  const move = scripts[req.id](prompt, done) ?? { action: "done", verdict: "missing", why: "script ended" };
  return JSON.stringify(move);
};

if (!findBrowser()) {
  console.log("[SKIP] no Chrome or Edge on this PC; the browser checks cannot run");
  process.exit(1);
}

// ── The spec is the customer's words ─────────────────────────────────────────
const words = customerWords(brief);
check("the spec is written from the customer's words, not the builder's instructions", /Patients book a check-up/.test(words) && !/Never invent|The site must show|Business:/.test(words), words);
const fallback = sentenceSpec(words);
check(
  "without a model, each sentence is a requirement and the booking ones are behaviours",
  fallback.length === 3 && fallback.every((r) => r.kind === "behaviour" && r.severity === "must"),
  JSON.stringify(fallback.map((r) => [r.text, r.kind]))
);
check("a look sentence is a look, a price list is content", guessKind("Calm green colours and readable contrast") === "look" && guessKind("Initial assessment 60 min R850") === "content");
const parsed = parseSpec('Sure!\n{"requirements":[{"text":"Cancel with the reference","kind":"behavior","severity":"nice"},{"text":"Cancel with the reference","kind":"behaviour"},{"text":"Prices","kind":"weird"}]}');
check(
  "a model's checklist is read leniently: duplicates dropped, unknown kinds guessed, anything not plainly optional is required",
  parsed?.length === 2 && parsed[0].kind === "behaviour" && parsed[0].severity === "must" && parsed[1].kind === "content" && parsed[0].id === "R1" && parsed[1].id === "R2",
  JSON.stringify(parsed)
);
check("a tester answer with two objects is read as its first", parseMove('{"action":"click","target":3} {"action":"done"}')?.target === 3);

// ── The evidence rule ────────────────────────────────────────────────────────
const snap = (body: string, regions: Record<string, string> = {}): Snapshot => ({ body, regions });
const history = [snap("book reference cancel"), snap("book reference cancel booked: hd-1001")];
check(
  "for a behaviour, words already on the page prove nothing; new words do; words that went away do",
  !countsAsEvidence("behaviour", { text: "Reference", present: true }, history) &&
    countsAsEvidence("behaviour", { text: "Booked: HD-1001", present: true }, history) &&
    countsAsEvidence("behaviour", { text: "booked: hd-1001", present: false }, history) &&
    !countsAsEvidence("behaviour", { text: "never there", present: false }, history) &&
    countsAsEvidence("content", { text: "Reference", present: true }, history)
);
check(
  "the verdict comes from the steps: a passing check with evidence, and the last check passing",
  judgeJourney([{ action: "check", ok: true, evidence: true }], "works") === "verified" &&
    judgeJourney([{ action: "check", ok: true, evidence: false }], "works") === "failed" &&
    judgeJourney([{ action: "check", ok: true, evidence: true }, { action: "check", ok: false }], "works") === "partial" &&
    judgeJourney([{ action: "check", ok: true, evidence: true }], "missing") === "partial"
);

// ── The working site verifies; the reworded one fails on the same journeys ──────────────────────────────────
const looks = { passed: true, output: "fits" };
calls = 0;
const good = await runFeatureCheck({ distDir: workingDir, brief, spec, ask: tester(true), looks });
check(
  "the working site: every requirement verified (booking, saving, cancelling in the browser, the name on the page, the looks check)",
  !!good && good.passed && good.coverage.verified === 5 && good.results.find((r) => r.id === "R5")?.method === "looks check",
  good ? describeReport(good) : "no report"
);
const goodCalls = calls;

const bad = await runFeatureCheck({ distDir: rewordedDir, brief, spec, ask: tester(true), looks });
check(
  "the reworded site: the same words, but booking, saving and cancelling fail; it does not pass",
  !!bad && !bad.passed && ["R1", "R2", "R3"].every((id) => bad.results.find((r) => r.id === id)?.status !== "verified") && bad.results.find((r) => r.id === "R4")?.status === "verified",
  bad ? describeReport(bad) : "no report"
);
check("its report names the first feature to fix and what happened when it was tried", !!bad && /^Not finished: R1 does not work yet/.test(describeReport(bad)) && /FAILED/.test(describeReport(bad)), bad ? describeReport(bad).slice(0, 600) : "");

// ── Proof by words already there is refused ───────────────────────────────────
const lazy = async (prompt: string) => (/^A tester says/.test(prompt) ? '{"shown":true}' : /What you have done so far:\nnothing yet/.test(prompt) ? '{"action":"check","text":"Reference","present":true}' : '{"action":"done","verdict":"works","why":"the page mentions a reference"}');
const lazyRun = await runFeatureCheck({ distDir: workingDir, brief, spec: { ...spec, requirements: [spec.requirements[0]] }, ask: lazy });
check("a tester who only reads words the template already had cannot pass a booking requirement", lazyRun?.results[0].status === "failed", JSON.stringify(lazyRun?.results[0]));

// ── Replay without the model; a broken journey is explored again ────────────────────────────────────────────
const journeys: Record<string, Journey> = keptJourneys(spec, good!);
check("journeys that verified are kept, without their results", Object.keys(journeys).length === 4 && Object.values(journeys).every((j) => j.steps.every((s) => s.ok === undefined)));
const noModel = async () => {
  throw new Error("the model was asked");
};
const replayed = await runFeatureCheck({ distDir: workingDir, brief, spec, ask: noModel, journeys, looks });
check("next pass: every journey replays and verifies without asking the model", !!replayed && replayed.passed && replayed.modelCalls === 0 && replayed.results.filter((r) => r.method === "replayed journey").length === 4, replayed ? describeReport(replayed) : "");
calls = 0;
const reexplored = await runFeatureCheck({ distDir: rewordedDir, brief, spec, ask: tester(true), journeys, looks });
check("a journey that no longer passes is explored again, and the reworded site still fails", !!reexplored && !reexplored.passed && calls > 0 && reexplored.results.find((r) => r.id === "R1")?.method === "browser journey");

// ── Out of budget: untested, not passed ────────────────────────────────────────────────────────────────────
const starved = await runFeatureCheck({ distDir: workingDir, brief, spec, ask: tester(true), looks, budget: 6 });
check(
  "with the budget gone, what was not tried is untested, and the check does not pass",
  !!starved && !starved.passed && starved.coverage.untested >= 2 && starved.results.every((r) => r.status === "verified" || r.status === "untested"),
  starved ? JSON.stringify(starved.coverage) : ""
);

// ── The second reader ──────────────────────────────────────────────────────────────────────────────────────
const doubted = await runFeatureCheck({ distDir: workingDir, brief, spec: { ...spec, requirements: [spec.requirements[0]] }, ask: tester(false) });
check("a second reader who is not convinced makes it partial", doubted?.results[0].status === "partial" && !doubted.passed, JSON.stringify(doubted?.results[0].why));

// ── Content: the Fynbos false negative (prices on the page, the tester never concluded in 18 steps) ─────────
check(
  "a rand amount matches however it is spelled, and only the same amount",
  shows("Initial assessment · 60 min · R 850.00", "R850") &&
    shows("Initial assessment R850", "R 850") &&
    shows("Follow-up R850,00", "R850.00") &&
    shows("Package R1 200", "R1,200") &&
    shows("Package R1200", "R 1 200") &&
    !shows("Initial assessment R 580", "R850") &&
    !shows("Initial assessment R8500", "R850") &&
    !shows("floor 850", "r850"),
  [matchable("R 850.00"), matchable("R1 200"), matchable("R1,200.00"), matchable("floor 850")].join(" | ")
);
const pricesDir = site(
  "prices",
  `<!doctype html><html><head><meta charset="utf-8"><title>Fynbos Physio</title></head><body><h1>Fynbos Physio</h1>
<section aria-label="Services"><h2>Services</h2><ul><li>Initial assessment · 60 min · R 850.00</li><li>Follow-up · 45 min · R 650.00</li><li>Sports massage · 30 min · R 450.00</li></ul></section></body></html>`
);
const priceReq = { id: "R1", text: "Lists the services with their durations and prices", kind: "content" as const, severity: "must" as const, accept: "the page lists each service with minutes and a price in rand" };
const pricePrompts: string[] = [];
const priceCaps: Array<number | undefined> = [];
// Writes amounts its own way ("R850"), as the 14b did, and says done only once told its check passed.
const priceTester = async (prompt: string, options?: { maxTokens?: number }) => {
  pricePrompts.push(prompt);
  priceCaps.push(options?.maxTokens);
  if (/^A tester says this requirement/.test(prompt)) return '{"shown":true,"why":"the services and prices are listed"}';
  if (/Your last check PASSED/.test(prompt)) return '{"action":"done","verdict":"works","why":"services with minutes and prices are listed"}';
  return '{"action":"check","text":"Initial assessment · 60 min · R850","present":true}';
};
const priced = await runFeatureCheck({ distDir: pricesDir, brief, spec: { ...spec, requirements: [priceReq] }, ask: priceTester });
check(
  "the Fynbos false negative: prices shown as 'R 850.00' verify a check for 'R850', and the tester is told to conclude",
  priced?.results[0].status === "verified" && priced.passed && priced.modelCalls <= 3 && pricePrompts.some((p) => /Your last check PASSED/.test(p)),
  `${priced?.results[0].status} ${priced?.results[0].why} calls=${priced?.modelCalls}`
);
check(
  "every tester and second-reader call caps its answer, so a rambling model cannot hold the run (30+ min on 3 Dec)",
  priceCaps.length >= 2 && priceCaps.every((cap) => cap === REPLY_TOKENS) && REPLY_TOKENS <= 400,
  JSON.stringify(priceCaps)
);
check(
  "a content requirement is tested as content; a behaviour is still tested as something to do",
  /this requirement is CONTENT/.test(pricePrompts[0] ?? "") && !/this requirement is BEHAVIOUR/.test(pricePrompts[0] ?? ""),
  (pricePrompts[0] ?? "").slice(-600)
);
let wanderSteps = 0;
const wanderer = async (prompt: string) => {
  if (/^A tester says/.test(prompt)) return '{"shown":true}';
  wanderSteps++;
  return JSON.stringify({ action: "check", text: `Sports massage costs R${990 + wanderSteps}`, present: true });
};
const wandered = await runFeatureCheck({ distDir: pricesDir, brief, spec: { ...spec, requirements: [priceReq] }, ask: wanderer });
check(
  "a content requirement the tester cannot settle stops at 8 steps, not 18, and does not pass",
  wanderSteps === 8 && wandered?.results[0].steps.length === 8 && wandered.results[0].status === "failed" && !wandered.passed,
  `steps=${wanderSteps} ${wandered?.results[0].status}`
);
const contentDoubt = skepticPrompt(priceReq, [{ action: "check", text: "R850", present: true, ok: true, evidence: true }]);
const behaviourDoubt = skepticPrompt(spec.requirements[0], [{ action: "check", text: "Booked: HD-1001", present: true, ok: true, evidence: true }]);
check(
  "the second reader judges content by the words found, and still holds a behaviour to a change it caused",
  /This requirement is CONTENT/.test(contentDoubt) && !/already on the page shows nothing/.test(contentDoubt) && /already on the page shows nothing/.test(behaviourDoubt) && !/This requirement is CONTENT/.test(behaviourDoubt),
  contentDoubt.slice(-500)
);
// The finished Fynbos: a card reads "Initial Assessment / Initial assessment session. / R 850 / 60 min", and the
// tester checked "Initial Assessment\nR 850\n60 min" (the description left out): four FAILs on a page that shows it.
const card = "What it costs\nInitial Assessment\n\nInitial assessment session.\n\nR 850\n60 min\n\nBook this";
check(
  "a check copied as several lines passes when each line is shown, and fails when one is not",
  shows(card, "Initial Assessment\nR 850\n60 min") && !shows(card, "Initial Assessment\nR 950\n60 min") && !shows(card, "Initial Assessment R 850 60 min"),
  JSON.stringify(checkLines("Initial Assessment\nR 850\n60 min"))
);
check(
  "for a behaviour, a several-line check counts only if one of its lines is new",
  !countsAsEvidence("behaviour", { text: "Initial Assessment\nR 850", present: true }, [snap(matchable(card)), snap(matchable(`${card} Booked: FP-1001`))]) &&
    countsAsEvidence("behaviour", { text: "Initial Assessment\nBooked: FP-1001", present: true }, [snap(matchable(card)), snap(matchable(`${card} Booked: FP-1001`))])
);
let repeatAsked = 0;
const repeated = await runFeatureCheck({
  distDir: pricesDir,
  brief,
  spec: { ...spec, requirements: [priceReq] },
  maxContentSteps: 4,
  ask: async (p) => {
    if (/^A tester says/.test(p)) return '{"shown":true}';
    repeatAsked++;
    return /That check just FAILED/.test(p) ? '{"action":"check","text":"R 850","present":true}' : '{"action":"check","text":"Initial assessment costs R 999","present":true}';
  }
});
const repeatedSteps = repeated?.results[0].steps ?? [];
check(
  "a failing check is not run twice in a row: the tester is told to copy one short line, and then it passes",
  repeatedSteps.length >= 2 && !repeatedSteps[0].ok && repeatedSteps[1].ok && repeatedSteps[0].text !== repeatedSteps[1].text,
  JSON.stringify(repeatedSteps.map((s) => [s.text, s.ok]))
);
// ── Behaviour journeys: a plan, choices the app marks, and actions that cannot work refused (3 December) ─────────
check(
  "a plan is read leniently and kept short",
  parsePlan('Plan:\n{"plan":["Click Thandi Mokoena","  Fill   Phone ",""]}').join("|") === "Click Thandi Mokoena|Fill Phone" && parsePlan("no plan").length === 0
);
const choiceDir = site(
  "choice",
  `<!doctype html><html><head><meta charset="utf-8"><title>Fynbos Physio</title></head><body><h1>Choose who treats you</h1>
<button aria-pressed="true" id="first">First available</button><button aria-pressed="false" id="thandi">Thandi Mokoena</button><button aria-pressed="false" id="pieter">Pieter van Wyk</button>
<script>for (const b of document.querySelectorAll("button")) b.onclick = () => { for (const o of document.querySelectorAll("button")) o.setAttribute("aria-pressed", String(o === b)); };</script></body></html>`
);
const chooseReq = { id: "R2", text: "Patients choose a practitioner or first available", kind: "behaviour" as const, severity: "must" as const, accept: "click a practitioner; the app shows them as chosen" };
const choosePrompts: string[] = [];
const chooser = async (p: string) => {
  choosePrompts.push(p);
  if (/^A tester says/.test(p)) return '{"shown":true,"why":"Thandi became the chosen practitioner"}';
  if (/^A QA tester is about to check/.test(p)) return '{"plan":["Click Thandi Mokoena","Check she is selected"]}';
  const done = (/What you have done so far:\n([\s\S]*?)\n\n/.exec(p)?.[1] ?? "").split("\n").filter((l) => /^\d+\. /.test(l)).length;
  const thandi = /\[(\d+)\] button "Thandi Mokoena"/.exec(p)?.[1];
  if (done === 0 && !/is a button: it can only be clicked/.test(p)) return JSON.stringify({ action: "fill", target: thandi, value: "Thandi" });
  if (done === 0) return JSON.stringify({ action: "click", target: thandi });
  if (done === 1) return '{"action":"check","text":"Selected: Thandi Mokoena","present":true}';
  return '{"action":"done","verdict":"works","why":"Thandi is marked as chosen"}';
};
const chose = await runFeatureCheck({ distDir: choiceDir, brief, spec: { ...spec, requirements: [chooseReq] }, ask: chooser });
const choseSteps = chose?.results[0].steps ?? [];
check(
  "a choice the app marks shows as 'Selected: <name>' and verifies; 'fill' on a button is refused without costing a step; the tester sees its plan",
  chose?.results[0].status === "verified" &&
    choseSteps.length === 2 && choseSteps[0].action === "click" && choseSteps[1].evidence === true &&
    choosePrompts.some((p) => /Your plan \(follow it in order/.test(p) && /1\. Click Thandi Mokoena/.test(p)),
  `${chose?.results[0].status} ${JSON.stringify(choseSteps.map((s) => [s.action, s.text ?? s.target?.name, s.ok, s.evidence]))}`
);
check(
  "after a click that makes something new show, the tester is handed the check to make",
  choosePrompts.some((p) => /Your last step made the page show something new: .*"Selected: Thandi Mokoena".*check it now: \{"action":"check","text":"Selected: Thandi Mokoena"\}/.test(p)),
  choosePrompts.filter((p) => /something new/.test(p)).map((p) => /Your last step made[^\n]*/.exec(p)?.[0]).join(" | ") || "(no prompt carried it)"
);
const already = await runFeatureCheck({
  distDir: choiceDir,
  brief,
  spec: { ...spec, requirements: [chooseReq] },
  ask: async (p) => (/^A tester says/.test(p) ? '{"shown":true}' : /^A QA tester/.test(p) ? '{"plan":[]}' : /What you have done so far:\nnothing yet/.test(p) ? '{"action":"check","text":"Selected: First available","present":true}' : '{"action":"done","verdict":"works","why":"chosen"}')
});
check("a choice that was already marked when the page opened proves nothing", already?.results[0].status === "failed", `${already?.results[0].status}`);
// A page that stops answering (an endless loop behind a button) is not a verdict, and does not end the run.
const hangDir = site(
  "hang",
  `<!doctype html><html><head><meta charset="utf-8"><title>Fynbos Physio</title></head><body><h1>Fynbos Physio</h1><p>Open Monday to Saturday.</p>
<button id="freeze">Freeze</button><script>document.getElementById("freeze").onclick = () => { for (;;) {} };</script></body></html>`
);
const freezeReq = { id: "R1", text: "Pressing Freeze shows a message", kind: "behaviour" as const, severity: "must" as const, accept: "press Freeze, a message appears" };
const hoursReq = { id: "R2", text: "Shows the opening days", kind: "content" as const, severity: "must" as const, accept: "the page says Monday to Saturday" };
const hungLog: string[] = [];
const hung = await runFeatureCheck({
  distDir: hangDir,
  brief,
  spec: { ...spec, requirements: [freezeReq, hoursReq] },
  reopenWaitsMs: [0],
  log: (line) => hungLog.push(line),
  ask: async (p) => {
    if (/^A tester says/.test(p)) return '{"shown":true}';
    if (/^A QA tester/.test(p)) return '{"plan":["Click Freeze"]}';
    if (/requirement \(content\)/.test(p)) return /Your last check PASSED/.test(p) ? '{"action":"done","verdict":"works","why":"days shown"}' : '{"action":"check","text":"Monday to Saturday","present":true}';
    return JSON.stringify({ action: "click", target: /\[(\d+)\] button "Freeze"/.exec(p)?.[1] });
  }
});
check(
  "a page that stops answering is tried once more in a fresh browser, then left untested (not failed), and the next one is still checked",
  hung?.results[0].status === "untested" && /stopped answering/.test(hung.results[0].why) && hungLog.filter((l) => /trying it again in a fresh browser/.test(l)).length === 1 && hung.results[1].status === "verified" && !hung.passed,
  JSON.stringify(hung?.results.map((r) => [r.id, r.status, r.why.slice(0, 80)])) + " " + hungLog.join(" | ").slice(0, 300)
);
const wrongPrice = await runFeatureCheck({
  distDir: pricesDir,
  brief,
  spec: { ...spec, requirements: [priceReq] },
  ask: async (p) => (/^A tester says/.test(p) ? '{"shown":true}' : /What you have done so far:\nnothing yet/.test(p) ? '{"action":"check","text":"Initial assessment · 60 min · R580","present":true}' : '{"action":"done","verdict":"works","why":"listed"}')
});
check("a price that is not the page's still fails: only the spelling of an amount is forgiven", wrongPrice?.results[0].status === "failed", `${wrongPrice?.results[0].status}`);
// A behaviour is not made easier: a price that was on the page from the start is no evidence, and earns no nudge.
const behaviourPrompts: string[] = [];
const priceBehaviour = { id: "R1", text: "Book an initial assessment and see its price on the confirmation", kind: "behaviour" as const, severity: "must" as const, accept: "book, the confirmation shows R850" };
const priceLazy = await runFeatureCheck({
  distDir: pricesDir,
  brief,
  spec: { ...spec, requirements: [priceBehaviour] },
  ask: async (p) => {
    behaviourPrompts.push(p);
    if (/^A tester says/.test(p)) return '{"shown":true}';
    return /What you have done so far:\nnothing yet/.test(p) ? '{"action":"check","text":"R850","present":true}' : '{"action":"done","verdict":"works","why":"price shown"}';
  }
});
check(
  "a behaviour still needs a change it caused: a price already on the page fails it, with no 'conclude now' nudge",
  priceLazy?.results[0].status === "failed" && !behaviourPrompts.some((p) => /Your last check PASSED/.test(p)) && behaviourPrompts.some((p) => /this requirement is BEHAVIOUR/.test(p)),
  `${priceLazy?.results[0].status}`
);

// ── Colours are judged on the colours the page uses ────────────────────────────────────────────────────────
check(
  "colours get everyday names, so a reader need not decode hex",
  colourName("#2f6b4f") === "green" && colourName("#fbf8f1") === "pale sand" && colourName("#ffffff") === "white" && colourName("#c8a2e8") === "light lilac" && colourName("#1f2a24") === "dark green",
  ["#2f6b4f", "#fbf8f1", "#ffffff", "#c8a2e8", "#1f2a24"].map(colourName).join(", ")
);
const colourReq = { id: "R1", text: "Calm green and sand colours, readable contrast", kind: "look" as const, severity: "must" as const, accept: "green and sand, readable" };
let colourAsked = "";
const judge = (shown: boolean) => async (prompt: string) => {
  colourAsked = prompt;
  return JSON.stringify({ shown, why: shown ? "green and sand" : "white and black, no green" });
};
const notGreen = await runFeatureCheck({ distDir: workingDir, brief, spec: { ...spec, requirements: [colourReq] }, ask: judge(false), looks });
check(
  "a colour asked for is judged on the page's measured colours: a white page fails 'green and sand' even when the looks check passes",
  notGreen?.results[0].status === "failed" && /background: #ffffff \(white\)/.test(colourAsked),
  `${notGreen?.results[0].status} ${notGreen?.results[0].why}`
);
const badContrast = await runFeatureCheck({ distDir: workingDir, brief, spec: { ...spec, requirements: [colourReq] }, ask: judge(true), looks: { passed: false, output: "text too faint" } });
check("the right colours with unreadable contrast still fail", badContrast?.results[0].status === "failed", `${badContrast?.results[0].status}`);
const noLooks = await runFeatureCheck({ distDir: workingDir, brief, spec: { ...spec, requirements: [colourReq] }, ask: judge(true), looks: null });
check("the right colours with no contrast measurement are untested, not verified", noLooks?.results[0].status === "untested", `${noLooks?.results[0].status}`);

console.log(`\n(model calls on the working site: ${goodCalls})`);
fs.rmSync(dir, { recursive: true, force: true });
console.log(failures ? `\n${failures} check(s) failed.` : "\nFeature checks: every rule holds.");
process.exit(failures ? 1 : 0);
