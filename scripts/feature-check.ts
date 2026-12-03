/**
 * Check a built app's features against its brief, in a real browser, with the local model as the tester.
 *
 *   npx tsx scripts/feature-check.ts --project <folder with dist/> (--build <buildId> | --brief-file <file>)
 *                                    [--dist <folder>] [--store <folder>] [--budget 150]
 *
 * --build reads the brief of that build from data/builds.json (read only). The spec, the journeys that verified
 * and the report are kept in --store (default data/feature-checks/<project folder>), as a build's own check keeps
 * them. Exit 0 when every required feature is verified, 1 when not, 2 when it could not run.
 */
import fs from "fs";
import path from "path";

import { describeReport } from "../src/orchestrator/FeatureCheck.js";
import { runFeatureGate, storeFor } from "../src/orchestrator/FeatureGate.js";
import { VisualInspect } from "../src/orchestrator/VisualInspect.js";
import { ModelRouter } from "../src/tools/ModelRouter.js";

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

const project = arg("project");
if (!project) {
  console.error("--project <folder> is required");
  process.exit(2);
}
let brief = arg("brief-file") ? fs.readFileSync(arg("brief-file")!, "utf8") : "";
const buildId = arg("build");
if (buildId) {
  const raw = JSON.parse(fs.readFileSync(path.resolve("data", "builds.json"), "utf8")) as unknown;
  const list = (Array.isArray(raw) ? raw : ((raw as { builds?: unknown[] }).builds ?? [])) as Array<{ buildId: string; description: string }>;
  brief = list.find((b) => b.buildId === buildId)?.description ?? "";
}
if (!brief.trim()) {
  console.error("No brief: give --build <id> or --brief-file <file>");
  process.exit(2);
}

const started = Date.now();
const stamp = () => `${String(Math.round((Date.now() - started) / 1000)).padStart(4)}s`;
let calls = 0;
const dist = arg("dist") ? path.resolve(arg("dist")!) : path.join(path.resolve(project), "dist");
// The looks check, as a build runs it: phone width, contrast and pictures, for the look requirements.
const visual = process.argv.includes("--no-looks") ? null : await VisualInspect.inspect(dist).catch(() => null);
const looks = visual ? { passed: visual.passed, output: VisualInspect.describe(visual) } : null;
console.log(`${stamp()} looks check: ${looks ? (looks.passed ? "passed" : "failed") : "not run"}`);
const run = await runFeatureGate({
  projectRoot: path.resolve(project),
  distDir: dist,
  looks,
  store: arg("store") ? path.resolve(arg("store")!) : storeFor(project),
  brief,
  budget: arg("budget") ? Number(arg("budget")) : undefined,
  ask: async (prompt, options) => {
    calls++;
    return ModelRouter.generate(prompt, { maxTokens: options?.maxTokens });
  },
  log: (line) => console.log(`${stamp()} ${line}  (model calls so far: ${calls})`)
});
if (!run) {
  console.error("Could not check: no browser, or no requirements in the brief.");
  process.exit(2);
}
console.log(`\nSpec (${run.spec.source}, ${run.spec.requirements.length} requirements):`);
for (const r of run.spec.requirements) console.log(`  ${r.id} [${r.kind}/${r.severity}] ${r.text}\n      accept: ${r.accept}`);
console.log(`\n${describeReport(run.report)}`);
console.log(`\n${run.report.passed ? "PASSED" : "NOT PASSED"} in ${Math.round(run.report.durationMs / 1000)} s, ${calls} model calls${run.report.errors.length ? `; page errors: ${run.report.errors.join(" | ")}` : ""}`);
process.exit(run.report.passed ? 0 : 1);
