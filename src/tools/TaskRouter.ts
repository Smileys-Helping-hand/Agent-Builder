/**
 * Which local model answers a small, checkable call: routing by benchmark.
 *
 * A call that says which skills its answer depends on, in the lab's terms
 * ("structured": a JSON object; "tool-use": one action and its arguments;
 * "research": grounded in the sources given) may go to a smaller, faster model,
 * but only on evidence from the Model Laboratory on this PC:
 *
 *   - the model passed every lab challenge of every skill the call needs, with no errors in its run;
 *   - the prompt is no longer than the longest prompt the lab saw it read correctly
 *     (the long-context challenge, about 9 000 tokens), so a bigger task stays put;
 *   - it is expected to answer sooner, counting what a switch costs. One model fits
 *     on the card at a time, so loading the small model evicts the main one, and
 *     the main one's reload (88 s for the 14b measured from this disk) is charged
 *     to the switch. In practice a call is routed when the small model is already
 *     loaded (Jarvis's 7b) or nothing is, never to bounce a busy 14b off the card.
 *
 * Anything else (code, plans, prose) is never routed. A caller whose routed answer
 * does not parse asks again without a task, which reaches the main model.
 *
 * MODEL_ROUTING=off turns it off. Results: data/model-perf.json records the model
 * that answered and the task; scripts/model-routing-eval.ts measures it.
 */
import fs from "fs";
import path from "path";

import type { LabRun, ModelResult } from "../learning/ModelLab.js";
import { loadedModels } from "../utils/Ollama.js";

/** The Model Laboratory's challenge categories a call can depend on. */
export type LabSkill = "structured" | "tool-use" | "long-context" | "research" | "reading" | "planning" | "coding" | "diagnosis" | "repair" | "game-dev" | "procedure";

/**
 * What a call needs, in lab terms: every skill its answer depends on (a research extraction is
 * "structured" AND "research": the right shape is not enough when the content is wrong), and
 * about how long its answer runs, for the time estimate.
 */
export interface TaskKind {
  needs: LabSkill[];
  answerTokens?: number;
  /**
   * The name this call was measured under on its own real prompts (scripts/model-routing-eval.ts). Lab skills are
   * necessary, not sufficient: llama3.2:3b passed every structured and tool-use challenge, then picked the right
   * planner action for 7 of 13 requests (it would build when asked to order a pizza) against 12 for the 14b. With a
   * name, a model is used only when it was measured on this task and did at least as well as the main model.
   */
  measured?: string;
}

/** Share of a task's real cases each model got right, from scripts/model-routing-eval.ts. */
export type TaskScores = Record<string, number>;

const CHARS_PER_TOKEN = 4;

export interface ModelEvidence {
  model: string;
  /** Share of this kind of challenge passed in the lab (1 = all). */
  passRate: Record<string, number>;
  errors: number;
  loadMs: number;
  tokensPerSec: number;
  promptTokensPerSec: number;
  /** The longest prompt it answered correctly in the lab, in tokens. */
  longestPromptTokens: number;
  measuredAt: string;
}

export interface RouteChoice {
  model: string;
  routed: boolean;
  reason: string;
  /** Expected milliseconds to the answer, per candidate considered. */
  estimates: Record<string, number>;
}

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
};

/** The newest finished result for each model across lab runs. */
export const evidenceFrom = (runs: LabRun[]): ModelEvidence[] => {
  const latest = new Map<string, ModelEvidence>();
  for (const run of runs) {
    for (const result of run.results as ModelResult[]) {
      if (result.state !== "done" || !result.calls.length || !result.loadMs || !result.medianTokensPerSec) continue;
      const promptRates = result.calls.map((c) => c.promptTokensPerSec).filter((v): v is number => typeof v === "number" && v > 0);
      // A prompt the model read correctly: the long-context challenge is ~9 000 tokens (36 000 characters).
      const longest = result.calls.find((c) => c.category === "long-context" && c.passed) ? 9000 : 2000;
      const at = run.finishedAt ?? run.startedAt;
      const prior = latest.get(result.model);
      if (prior && prior.measuredAt > at) continue;
      latest.set(result.model, {
        model: result.model,
        passRate: result.byCategory,
        errors: result.errors,
        loadMs: result.loadMs,
        tokensPerSec: result.medianTokensPerSec,
        promptTokensPerSec: median(promptRates) || 100,
        longestPromptTokens: longest,
        measuredAt: at
      });
    }
  }
  return [...latest.values()];
};

/**
 * The model for one call: a pure decision from the lab's evidence, what is loaded
 * now, and the size of the prompt. The main model is always a candidate.
 */
export const chooseModel = (input: { task: TaskKind; promptChars: number; mainModel: string; loaded: string[]; evidence: ModelEvidence[]; taskScores?: TaskScores | null }): RouteChoice => {
  const { task, promptChars, mainModel, loaded, evidence, taskScores } = input;
  const main = evidence.find((e) => e.model === mainModel);
  if (!main) return { model: mainModel, routed: false, reason: `no lab result for the main model ${mainModel}, nothing to compare against`, estimates: {} };
  const mainScore = task.measured ? taskScores?.[mainModel] : undefined;
  if (task.measured && mainScore === undefined) return { model: mainModel, routed: false, reason: `"${task.measured}" has not been measured with ${mainModel} yet`, estimates: {} };
  const promptTokens = Math.ceil(promptChars / CHARS_PER_TOKEN);
  const outTokens = task.answerTokens ?? 200;
  const mainLoaded = loaded.includes(mainModel);
  const estimate = (e: ModelEvidence) => {
    const isLoaded = loaded.includes(e.model);
    let ms = (isLoaded ? 0 : e.loadMs) + (promptTokens / e.promptTokensPerSec) * 1000 + (outTokens / e.tokensPerSec) * 1000;
    // Evicting a loaded main model means loading it again for the next build call.
    if (e.model !== mainModel && mainLoaded) ms += main.loadMs;
    return Math.round(ms);
  };
  const estimates: Record<string, number> = { [mainModel]: estimate(main) };
  const rejected: string[] = [];
  let best: ModelEvidence = main;
  for (const e of evidence) {
    if (e.model === mainModel) continue;
    const missed = task.needs.filter((skill) => (e.passRate[skill] ?? 0) < 1);
    if (missed.length) {
      rejected.push(`${e.model} did not pass every ${missed.join("/")} challenge`);
      continue;
    }
    if (e.errors > 0) {
      rejected.push(`${e.model} had errors in its lab run`);
      continue;
    }
    if (promptTokens > e.longestPromptTokens) {
      rejected.push(`${e.model}: a ${promptTokens}-token prompt is longer than any it was measured on`);
      continue;
    }
    if (task.measured) {
      const score = taskScores?.[e.model];
      if (score === undefined) {
        rejected.push(`${e.model} was not measured on "${task.measured}"`);
        continue;
      }
      if (score < mainScore!) {
        rejected.push(`${e.model} got ${Math.round(score * 100)}% of "${task.measured}" right against ${Math.round(mainScore! * 100)}% for ${mainModel}`);
        continue;
      }
    }
    estimates[e.model] = estimate(e);
    if (estimates[e.model] < estimates[best.model]) best = e;
  }
  if (best.model === mainModel) {
    return { model: mainModel, routed: false, reason: `the main model is expected soonest (${estimates[mainModel]} ms)${rejected.length ? `; ${rejected.join("; ")}` : ""}`, estimates };
  }
  return {
    model: best.model,
    routed: true,
    reason: `${best.model} passed every ${task.needs.join("/")} challenge in the lab${task.measured ? `, got ${Math.round(taskScores![best.model] * 100)}% of "${task.measured}" right (${mainModel}: ${Math.round(mainScore! * 100)}%)` : ""} and is expected in ${estimates[best.model]} ms against ${estimates[mainModel]} ms for ${mainModel}${loaded.includes(best.model) ? " (already loaded)" : ""}`,
    estimates
  };
};

const LAB_FILE = () => path.resolve(process.env.MODEL_LAB_PATH ?? "data/agent/model-lab.json");
let cache: { mtimeMs: number; evidence: ModelEvidence[] } | null = null;

const labEvidence = (): ModelEvidence[] => {
  try {
    const stat = fs.statSync(LAB_FILE());
    if (cache && cache.mtimeMs === stat.mtimeMs) return cache.evidence;
    const evidence = evidenceFrom(JSON.parse(fs.readFileSync(LAB_FILE(), "utf8")) as LabRun[]);
    cache = { mtimeMs: stat.mtimeMs, evidence };
    return evidence;
  } catch {
    return [];
  }
};

const TASK_FILE = () => path.resolve(process.env.ROUTING_EVAL_PATH ?? "data/agent/routing-eval.json");

/** A task's measured scores ({task, rows: [{model, correct, total}]}), or null when it was not measured. */
export const taskScoresFrom = (saved: { task?: string; rows?: Array<{ model: string; correct: number; total: number }> } | null, task: string): TaskScores | null => {
  if (!saved || saved.task !== task || !Array.isArray(saved.rows)) return null;
  return Object.fromEntries(saved.rows.filter((r) => r.total > 0).map((r) => [r.model, r.correct / r.total]));
};

const measuredScores = (task: string): TaskScores | null => {
  try {
    return taskScoresFrom(JSON.parse(fs.readFileSync(TASK_FILE(), "utf8")), task);
  } catch {
    return null;
  }
};

export const routingEnabled = () => (process.env.MODEL_ROUTING ?? "bench").toLowerCase() !== "off";

/** Route one local call, or null to leave it on the main model. */
export const routeTask = async (task: TaskKind, promptChars: number, mainModel: string): Promise<RouteChoice | null> => {
  if (!routingEnabled()) return null;
  const evidence = labEvidence();
  if (!evidence.length) return null;
  const loaded = (await loadedModels()).map((m) => m.name);
  return chooseModel({ task, promptChars, mainModel, loaded, evidence, taskScores: task.measured ? measuredScores(task.measured) : null });
};
