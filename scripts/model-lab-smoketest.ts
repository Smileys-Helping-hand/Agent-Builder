/**
 * The Model Laboratory's graders and recommendation, the learning scorecard,
 * and a build's model call waiting through Gaming Mode. No model is called.
 *
 *   npm run test:model-lab
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-lab-"));
process.env.EVALUATIONS_PATH = path.join(dir, "evaluations.json");
process.env.BENCHED_PATH = path.join(dir, "benched.json");
process.env.GAME_MODE_PATH = path.join(dir, "game-mode.json");
process.env.MODEL_PROVIDER = "ollama";

const { LAB_CHALLENGES, recommend } = await import("../src/learning/ModelLab.js");
const { grade } = await import("../src/learning/Evaluations.js");
const { scorecard } = await import("../src/learning/Scorecard.js");
const { KnowledgeImpact } = await import("../src/learning/KnowledgeImpact.js");

let passed = 0;
const check = async (name: string, fn: () => unknown | Promise<unknown>) => {
  await fn();
  passed++;
  console.log(`[PASS] ${name}`);
};
const lab = (id: string) => LAB_CHALLENGES.find((c) => c.id === id)!;
const run = async (id: string, answer: string) => {
  const challenge = lab(id);
  return "check" in challenge ? challenge.check(answer) : grade(challenge, answer);
};

await check("the lab's graders: structured JSON and tool calls are judged exactly", async () => {
  assert.equal((await run("lab-json", '```json\n{"title":"Save broken in Firefox","tags":["bug","firefox","settings"],"priority":2,"browser":"Firefox"}\n```')).passed, true);
  assert.equal((await run("lab-json", '{"title":"x","tags":["Bug","a","b"],"priority":2,"browser":"Firefox"}')).passed, false, "an uppercase tag fails");
  assert.equal((await run("lab-json", '{"title":"x","tags":["a","b","c"],"priority":2,"browser":"Firefox","extra":1}')).passed, false, "an extra key fails");
  assert.equal((await run("lab-json", "Here is the JSON you asked for")).passed, false);
  assert.equal((await run("lab-tool", '{"tool":"read_file","args":{"path":"src/game/physics.ts"}}')).passed, true);
  assert.equal((await run("lab-tool", '{"tool":"search_web","args":{"query":"TS2322"}}')).passed, false);
});

await check("the lab's graders: long context, synthesis, and code run against hidden tests", async () => {
  assert.equal((await run("lab-long", "The code is 7413-ALPHA.")).passed, true);
  assert.equal((await run("lab-long", "I could not find it.")).passed, false);
  assert.match(lab("lab-long").prompt, /7413-ALPHA/);
  assert.ok(lab("lab-long").prompt.length > 30_000, "the needle is in a long document");
  assert.equal((await run("lab-synthesis", "Intercropping raised yield [1][2], but in dry soils it fell because of water competition [3], so the sources disagree.")).passed, true);
  assert.equal((await run("lab-synthesis", "Intercropping helps [1][2].")).passed, false);
  const good = "function median(xs){const s=[...xs].sort((a,b)=>a-b);const m=Math.floor(s.length/2);return s.length%2?s[m]:(s[m-1]+s[m])/2;}";
  assert.equal((await run("lab-repair", good)).passed, true, "the fixed median passes");
  assert.equal((await run("lab-repair", "function median(xs){xs.sort();return xs[Math.floor(xs.length/2)];}")).passed, false, "the original bug fails");
});

const result = (model: string, score: number | null, tps: number, state = "done") => ({ model, state, reason: null, loadMs: 1000, gpuPercent: 100, loadedGB: 1, peakVramMB: 1, peakRamUsedMB: 1, ramIncreaseMB: 1, calls: [], score, byCategory: {}, medianTokensPerSec: tps, medianTtftMs: 50, errors: 0 }) as never;

await check("the recommendation keeps production unless a candidate clearly beats it, and never acts", () => {
  assert.match(recommend([result("base", 0.8, 8), result("small", 0.56, 141)], "base"), /^Keep base: no candidate beat it/);
  assert.match(recommend([result("base", 0.8, 8), result("big", 0.85, 12)], "base"), /^Keep base: big scored 5 points higher, inside one run's noise/);
  assert.match(recommend([result("base", 0.7, 8), result("big", 0.9, 12)], "base"), /^Recommend big over base \(\+20 points\).*your decision/);
  assert.match(recommend([result("big", null, 0, "skipped")], "base"), /No model finished/);
});

await check("the scorecard compares the same model with and without knowledge, and finds benched items handed out later", () => {
  const challenge = (id: string, passRate: number, knowledgeUsed: string[] = []) => ({ id, passRate, knowledgeUsed });
  const evaluation = (id: string, at: string, withKnowledge: boolean, score: number, results: unknown[], model = "qwen2.5-coder:14b") => ({ id, startedAt: at, withKnowledge, state: "done", model, score, results });
  fs.writeFileSync(
    process.env.EVALUATIONS_PATH!,
    JSON.stringify([
      evaluation("w0", "2026-11-01", false, 0.8, [challenge("race", 1), challenge("dedupe", 1)], "gpt-4o-mini"),
      evaluation("k1", "2026-11-02", true, 0.5, [challenge("race", 0, ["lesson:1"]), challenge("dedupe", 1, ["lesson:2"])]),
      evaluation("k2", "2026-11-03", true, 0.5, [challenge("race", 0, ["lesson:1"]), challenge("dedupe", 1, ["lesson:2"])]),
      evaluation("k3", "2026-11-04", true, 0.5, [challenge("race", 0, ["lesson:1"]), challenge("dedupe", 1, ["lesson:2"])])
    ])
  );
  KnowledgeImpact.refresh();
  let card = scorecard();
  assert.equal(card.model, "qwen2.5-coder:14b");
  assert.equal(card.latest.without, 0.8, "a run recorded under the old wrong name counts as the 14B");
  assert.match(card.verdict, /still makes answers worse: 0.5 with it against 0.8 without/);
  // A gap under 10 points is called noise, not a result.
  assert.deepEqual(card.regressions, ["race"]);
  assert.equal(card.harmfulExcluded.benched, 1);
  assert.equal(card.retrievalPrecision, 0.5, "one of the two evidenced items did not hurt");
  const later = new Date(Date.now() + 60_000).toISOString();
  const runs = JSON.parse(fs.readFileSync(process.env.EVALUATIONS_PATH!, "utf8"));
  runs.push(evaluation("k4", later, true, 1, [challenge("race", 1, ["lesson:1"]), challenge("dedupe", 1)]));
  runs.push(evaluation("w4", later, false, 0.8, [challenge("race", 1), challenge("dedupe", 1)]));
  fs.writeFileSync(process.env.EVALUATIONS_PATH!, JSON.stringify(runs));
  card = scorecard();
  assert.deepEqual(card.harmfulExcluded.handedOutAfterBenching, ["lesson:1"], "a benched item given out after benching is reported");
  assert.equal(card.sinceBenching?.withRuns, 1);
});

await check("routing by benchmark: a call goes to a faster model only on lab evidence for every skill it needs, counting the switch", async () => {
  const { chooseModel, evidenceFrom } = await import("../src/tools/TaskRouter.js");
  const call = (category: string, passed: boolean, ptps = 100) => ({ challenge: category, category, passed, detail: "", ttftMs: 10, tokensPerSec: 10, promptTokensPerSec: ptps, outputTokens: 10, wallMs: 10, error: null });
  const lab = (model: string, loadMs: number, tps: number, ptps: number, cats: Record<string, number>, errors = 0) => ({
    model, state: "done", reason: null, loadMs, gpuPercent: 100, loadedGB: 1, peakVramMB: 1, peakRamUsedMB: 1, ramIncreaseMB: 1, errors,
    calls: [...Object.entries(cats).map(([c, v]) => call(c, v === 1, ptps)), call("long-context", true, ptps)], score: 1, byCategory: cats, medianTokensPerSec: tps, medianTtftMs: 10
  });
  // The numbers measured on this PC on 22 November: 14b 88.5 s to load, 7.8 t/s; 3b 27.6 s, 141 t/s, no research.
  const evidence = evidenceFrom([{ id: "l1", startedAt: "2026-11-22", finishedAt: "2026-11-22", state: "done", numCtx: 16384, challenges: [], recommendation: null, results: [
    lab("big", 88_500, 7.8, 220, { structured: 1, "tool-use": 1, research: 1, reading: 1 }),
    lab("small", 27_571, 141, 4100, { structured: 1, "tool-use": 1, research: 0, reading: 1 }),
    lab("flaky", 1000, 300, 9000, { structured: 1, "tool-use": 1, research: 1, reading: 1 }, 2)
  ] } as never]);
  const tool = { needs: ["structured", "tool-use"] as const, answerTokens: 120 };
  const ask = (loaded: string[], task: { needs: readonly string[]; answerTokens?: number } = tool, promptChars = 12_000) => chooseModel({ task: task as never, promptChars, mainModel: "big", loaded, evidence });

  const warm = ask(["small"]);
  assert.equal(warm.model, "small", "the small model is loaded and passed every structured and tool-use challenge");
  assert.equal(warm.routed, true);
  assert.match(warm.reason, /passed every structured\/tool-use challenge.*already loaded/);
  assert.equal(ask([]).model, "small", "nothing loaded: the small model loads faster than the big one");
  const busy = ask(["big"]);
  assert.equal(busy.routed, false, "the big model is loaded: evicting it costs its reload, so it answers");
  assert.ok(busy.estimates.small > busy.estimates.big);
  const grounded = ask(["small"], { needs: ["structured", "research"] });
  assert.equal(grounded.routed, false, "the right shape is not enough: the small model failed research");
  assert.match(grounded.reason, /small did not pass every research challenge; flaky had errors/);
  assert.equal(ask(["small"], tool, 60_000).routed, false, "a prompt longer than any the lab measured stays on the main model");
  assert.equal(chooseModel({ task: tool as never, promptChars: 100, mainModel: "unmeasured", loaded: ["small"], evidence }).routed, false, "no baseline for the main model, no routing");

  // Lab skills are necessary, not sufficient: measured on the planner's real requests (23 Nov), the 3b got 7 of 13 right.
  const { taskScoresFrom } = await import("../src/tools/TaskRouter.js");
  const planner = { ...tool, measured: "planner" };
  const scores = taskScoresFrom({ task: "planner", rows: [{ model: "big", correct: 12, total: 13 }, { model: "small", correct: 7, total: 13 }] }, "planner");
  const measured = chooseModel({ task: planner as never, promptChars: 10_000, mainModel: "big", loaded: ["small"], evidence, taskScores: scores });
  assert.equal(measured.routed, false, "the small model did worse on the real task than the main model");
  assert.match(measured.reason, /small got 54% of "planner" right against 92% for big/);
  assert.equal(chooseModel({ task: planner as never, promptChars: 10_000, mainModel: "big", loaded: ["small"], evidence, taskScores: null }).routed, false, "a named task not yet measured is not routed");
  const asGood = taskScoresFrom({ task: "planner", rows: [{ model: "big", correct: 12, total: 13 }, { model: "small", correct: 12, total: 13 }] }, "planner");
  assert.equal(chooseModel({ task: planner as never, promptChars: 10_000, mainModel: "big", loaded: ["small"], evidence, taskScores: asGood }).model, "small", "as good on the task and loaded: it answers");
  assert.equal(taskScoresFrom({ task: "other", rows: [] }, "planner"), null, "another task's measurement is not evidence for this one");
});

await check("in Gaming Mode a build's model call waits until Resume; a direct question is refused at once", async () => {
  const { GameMode } = await import("../src/utils/GameMode.js");
  const { ModelRouter } = await import("../src/tools/ModelRouter.js");
  const { buildScope } = await import("../src/utils/BuildContext.js");
  GameMode.patch({ on: true, profile: "gaming-balanced" });
  await assert.rejects(() => ModelRouter.generate("hi", { provider: "ollama" }), /Game mode is on/);
  let settled = false;
  const waiting = buildScope.run({ buildId: "b1" } as never, () => ModelRouter.generate("hi", { provider: "ollama" })).then(
    () => (settled = true),
    () => (settled = true)
  );
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(settled, false, "the build's call is waiting, not failed");
  GameMode.off();
  void waiting;
});

await check("during a hold (Quiet) a background build's model call waits; it is not refused and does not run", async () => {
  const { GameMode } = await import("../src/utils/GameMode.js");
  const { ModelRouter } = await import("../src/tools/ModelRouter.js");
  const { buildScope, isBackgroundStart } = await import("../src/utils/BuildContext.js");
  assert.equal(isBackgroundStart("continuous:cont_1"), true);
  assert.equal(isBackgroundStart("reconstruct:rec_1"), true);
  assert.equal(isBackgroundStart("app"), false, "a build someone asked for is not background");
  assert.equal(isBackgroundStart(undefined), false);
  GameMode.patch({ on: false, hold: true, profile: "quiet" });
  let settled = false;
  const waiting = buildScope.run({ buildId: "bg1", background: true } as never, () => ModelRouter.generate("hi", { provider: "ollama" })).then(
    () => (settled = true),
    () => (settled = true)
  );
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(settled, false, "the background build waits out the hold");
  GameMode.off();
  void waiting;
});

console.log(`\nAll ${passed} model-lab checks passed.`);
process.exit(0);
