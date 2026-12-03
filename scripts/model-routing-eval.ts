/**
 * Measure routing by benchmark on real calls: Jarvis's planner (one request in words → one builder action),
 * answered by each candidate model, scored against the action a person would expect, and timed cold and warm.
 * Then what TaskRouter would choose in each loading state, and what that costs or saves.
 *
 *   npx tsx scripts/model-routing-eval.ts [model ...]      (default: the main model, qwen2.5-coder:7b, llama3.2:3b)
 *
 * Talks to Ollama directly, beside whatever else is using it: the times compared are Ollama's own counters
 * (reading the prompt, writing the answer), which leave out time queued behind other work. The wall time,
 * queue and reloads included, is reported too. Results: data/agent/routing-eval.json.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Agent, fetch as undiciFetch } from "undici";

// Loaded by name, as src/utils/Sqlite.ts does: the installed @types/node predates node:sqlite (Node 22.13+).
const sqliteModule = "node:sqlite";
const { DatabaseSync } = (await import(sqliteModule)) as { DatabaseSync: new (file: string, options?: { readOnly?: boolean }) => { exec(sql: string): void; close(): void } };

// The planner's prompt lists the builder's real builds, topics and courses, but loading those stores in a second
// process runs their restart recovery: the build history marks running builds "interrupted", and study lessons
// being written go back to "planned" (23 Nov: it marked two live builds, which the server then wrote back). So this
// reads copies: the build history copied, the knowledge database backed up through SQLite (it is live, with a WAL).
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ab-routing-eval-"));
fs.copyFileSync(path.resolve(process.env.BUILDS_DB_PATH ?? "data/builds.json"), path.join(scratch, "builds.json"));
const knowledge = new DatabaseSync(path.resolve(process.env.KNOWLEDGE_DB_PATH ?? "data/knowledge.db"), { readOnly: true });
knowledge.exec(`VACUUM INTO '${path.join(scratch, "knowledge.db").replace(/'/g, "''")}'`);
knowledge.close();
process.env.BUILDS_DB_PATH = path.join(scratch, "builds.json");
process.env.KNOWLEDGE_DB_PATH = path.join(scratch, "knowledge.db");

const { PLAN_TASK, parsePlan, planPrompt } = await import("../src/server/builderAsk.js");
const { chooseModel, evidenceFrom, taskScoresFrom } = await import("../src/tools/TaskRouter.js");
const { ensureOllama, OLLAMA_URL } = await import("../src/utils/Ollama.js");
const { ollamaOptions } = await import("../src/tools/ModelRouter.js");

const MAIN = process.env.OLLAMA_MODEL ?? "qwen2.5-coder:14b";
const models = process.argv.slice(2).length ? process.argv.slice(2) : [MAIN, "qwen2.5-coder:7b", "llama3.2:3b"];

/** Requests as Jarvis passes them on, and the action(s) that would be right. */
const CASES: Array<{ text: string; expect: string[] }> = [
  { text: "Build me a booking website for a hair salon in Durban", expect: ["build"] },
  { text: "Make a small game where a frog jumps across lily pads", expect: ["build"] },
  { text: "Draw a pixel-art sprite of a red fox", expect: ["art.draw"] },
  { text: "Make a short video of waves at sunset", expect: ["media.generate"] },
  { text: "Research how solar batteries degrade over time", expect: ["research.start"] },
  { text: "What builds have you got?", expect: ["builds"] },
  { text: "Which model are you running on and how much is on the GPU?", expect: ["model.status"] },
  { text: "How busy is the CPU and RAM right now?", expect: ["hardware"] },
  { text: "Tell me about yourself, what have you been up to?", expect: ["agent.chat", "agent.profile"] },
  { text: "That last lesson was really helpful", expect: ["rl.feedback"] },
  { text: "What do you know about React server components?", expect: ["knowledge.search"] },
  { text: "Show me my research topics", expect: ["research.topics"] },
  { text: "Order me a pizza", expect: ["none"] }
];

// Queued behind a build, Ollama sends no headers until it starts on this call: wait as long as the builder does.
const patient = new Agent({ headersTimeout: 30 * 60_000, bodyTimeout: 30 * 60_000, connectTimeout: 30_000 });
const ollama = async <T>(route: string, body?: unknown): Promise<T> => {
  const response = await undiciFetch(`${OLLAMA_URL}${route}`, { dispatcher: patient, method: body ? "POST" : "GET", headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  if (!response.ok) throw new Error(`Ollama ${response.status}: ${(await response.text()).slice(0, 200)}`);
  return (await response.json()) as T;
};
const unloadAll = async () => {
  const ps = await ollama<{ models?: Array<{ name: string }> }>("/api/ps");
  for (const m of ps.models ?? []) await ollama("/api/generate", { model: m.name, keep_alive: 0 });
  await new Promise((resolve) => setTimeout(resolve, 2000));
};
// The same options the builder sends (num_ctx etc.), so the load measured is the load a build would pay.
const answer = async (model: string, prompt: string) => {
  const started = Date.now();
  const body = await ollama<{ response: string; load_duration?: number; prompt_eval_count?: number; prompt_eval_duration?: number; eval_duration?: number }>("/api/generate", { model, prompt, stream: false, keep_alive: "10m", options: ollamaOptions(model) });
  const ms = (ns?: number) => Math.round((ns ?? 0) / 1e6);
  // What the answer itself cost the card (reading + writing), apart from loading and queueing.
  return { text: body.response, wallMs: Date.now() - started, loadMs: ms(body.load_duration), answerMs: ms(body.prompt_eval_duration) + ms(body.eval_duration), promptTokens: body.prompt_eval_count ?? 0 };
};

if (!(await ensureOllama(60_000))) throw new Error("The model server did not start.");
const prompts = CASES.map((c) => planPrompt(c.text));
console.log(`Planner prompt: about ${Math.round(prompts[0].length / 4)} tokens (${prompts[0].length} characters); ${CASES.length} requests; models: ${models.join(", ")}\n`);

interface Row { model: string; total: number; coldLoadMs: number; correct: number; parsed: number; medianAnswerMs: number; medianWallMs: number; reloads: number; misses: string[] }
const rows: Row[] = [];
for (const model of models) {
  await unloadAll();
  let coldLoadMs = 0;
  const walls: number[] = [];
  const answers: number[] = [];
  let reloads = 0;
  let correct = 0;
  let parsed = 0;
  const misses: string[] = [];
  for (const [i, c] of CASES.entries()) {
    const a = await answer(model, prompts[i]);
    if (i === 0) coldLoadMs = a.loadMs;
    else {
      walls.push(a.wallMs);
      answers.push(a.answerMs);
      // Another job took the card in between and this call paid to load the model again.
      if (a.loadMs > 1000) reloads++;
    }
    const plan = parsePlan(a.text);
    if (plan) parsed++;
    if (plan && c.expect.includes(plan.action)) correct++;
    else misses.push(`"${c.text}" → ${plan ? plan.action : "unparseable"}`);
  }
  const mid = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)];
  const row = { model, total: CASES.length, coldLoadMs, correct, parsed, medianAnswerMs: mid(answers), medianWallMs: mid(walls), reloads, misses };
  rows.push(row);
  console.log(`${model.padEnd(20)} right ${correct}/${CASES.length}  parsed ${parsed}/${CASES.length}  cold load ${(coldLoadMs / 1000).toFixed(1)} s  answer median ${(row.medianAnswerMs / 1000).toFixed(2)} s  (wall, queue and reloads included: ${(row.medianWallMs / 1000).toFixed(1)} s; reloaded ${reloads}x after other work)`);
  for (const miss of misses) console.log(`    miss: ${miss}`);
}
await unloadAll();

// What the router does with this evidence, in each loading state, for a planner-sized prompt.
const labFile = path.resolve(process.env.MODEL_LAB_PATH ?? "data/agent/model-lab.json");
const evidence = evidenceFrom(JSON.parse(fs.readFileSync(labFile, "utf8")));
// What this run measured is the router's evidence for the planner from now on (saved below).
const taskScores = taskScoresFrom({ task: "planner", rows }, "planner");
const states: Array<{ label: string; loaded: string[] }> = [
  { label: "main model loaded (a build is writing)", loaded: [MAIN] },
  { label: "Jarvis's 7b loaded", loaded: ["qwen2.5-coder:7b"] },
  { label: "llama3.2:3b loaded", loaded: ["llama3.2:3b"] },
  { label: "nothing loaded", loaded: [] }
];
console.log("\nThe router's choice for a planner call:");
const decisions = states.map((s) => {
  const choice = chooseModel({ task: PLAN_TASK, promptChars: prompts[0].length, mainModel: MAIN, loaded: s.loaded, evidence, taskScores });
  const row = rows.find((r) => r.model === choice.model);
  const mainRow = rows.find((r) => r.model === MAIN);
  console.log(`  ${s.label.padEnd(40)} → ${choice.model}${choice.routed ? " (routed)" : ""}${row ? `, measured ${row.correct}/${CASES.length} right` : ""}${row && mainRow && choice.routed ? ` against ${mainRow.correct}/${CASES.length} for ${MAIN}` : ""}`);
  return { state: s.label, ...choice };
});

const out = path.resolve("data/agent/routing-eval.json");
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify({ task: "planner", at: new Date().toISOString(), main: MAIN, promptChars: prompts[0].length, cases: CASES, rows, decisions }, null, 2));
console.log(`\nSaved ${out}`);
// The copied database is still open in this process on Windows; the temp folder is left to the OS if it will not go.
try {
  fs.rmSync(scratch, { recursive: true, force: true });
} catch {
  /* left for the OS's temp cleanup */
}
process.exit(0);
