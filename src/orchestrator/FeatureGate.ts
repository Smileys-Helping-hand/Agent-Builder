/**
 * FeatureGate: the "features" check of a build, and the files it keeps.
 *
 * For one project it keeps, under data/feature-checks/<project folder>/ (outside the project, so a build never edits
 * what it is checked against):
 *   spec.json      the checklist written from the customer's words (FeatureSpec), rewritten only when the words change;
 *   journeys.json  the browser journeys that verified a requirement, replayed on the next pass without the model;
 *   report.json    the last run: each requirement's status, method, evidence steps, and the coverage.
 *
 * The check passes only when every required feature was verified in a browser. Its weight is its own (Verifier:
 * "features"), apart from how the site looks or whether it compiles, so a clean build and a pretty page cannot
 * carry an app that does not do what it was asked.
 */
import fs from "fs";
import path from "path";

import { describeReport, keptJourneys, runFeatureCheck, type Ask, type FeatureReport, type Journey } from "./FeatureCheck.js";
import { briefHash, customerWords, writeSpec, type FeatureSpec } from "./FeatureSpec.js";
import type { CheckResult } from "./Verifier.js";

export const FEATURE_CHECKS_DIR = path.resolve(process.env.FEATURE_CHECKS_DIR ?? path.join("data", "feature-checks"));

export const storeFor = (projectRoot: string): string => path.join(FEATURE_CHECKS_DIR, path.basename(path.resolve(projectRoot)));

const readJson = <T>(file: string): T | null => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
};

const writeJson = (file: string, value: unknown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
};

/** The spec for this brief: the kept one while the customer's words are the same, else a new one. */
export const specFor = async (store: string, brief: string, ask: Ask): Promise<FeatureSpec> => {
  const file = path.join(store, "spec.json");
  const kept = readJson<FeatureSpec>(file);
  if (kept && kept.briefHash === briefHash(customerWords(brief)) && kept.requirements?.length) return kept;
  const spec = await writeSpec(brief, ask);
  writeJson(file, spec);
  return spec;
};

export interface GateRun {
  spec: FeatureSpec;
  report: FeatureReport;
  check: CheckResult;
}

/**
 * Check the built app in `<projectRoot>/dist` against its brief. Null when there is nothing to check with (no browser,
 * no requirements in the brief).
 */
export const runFeatureGate = async (options: {
  projectRoot: string;
  brief: string;
  ask: Ask;
  looks?: { passed: boolean; output: string } | null;
  store?: string;
  distDir?: string;
  budget?: number;
  log?: (line: string) => void;
}): Promise<GateRun | null> => {
  const store = options.store ?? storeFor(options.projectRoot);
  const spec = await specFor(store, options.brief, options.ask);
  if (spec.requirements.length === 0) return null;
  const journeysFile = path.join(store, "journeys.json");
  const journeys = readJson<Record<string, Journey>>(journeysFile) ?? {};
  const report = await runFeatureCheck({
    distDir: options.distDir ?? path.join(options.projectRoot, "dist"),
    brief: customerWords(options.brief),
    spec,
    ask: options.ask,
    journeys,
    looks: options.looks,
    budget: options.budget,
    log: options.log
  });
  if (!report) return null;
  writeJson(journeysFile, keptJourneys(spec, report, journeys));
  writeJson(path.join(store, "report.json"), { checkedAt: new Date().toISOString(), specSource: spec.source, ...report });
  return {
    spec,
    report,
    check: { name: "features", applicable: true, passed: report.passed, durationMs: report.durationMs, output: describeReport(report) }
  };
};

/** The check while the app cannot be tried yet (it does not build or run): not passed, and says why. */
export const waitingCheck = (why: string): CheckResult => ({
  name: "features",
  applicable: true,
  passed: false,
  durationMs: 0,
  output: `The features asked for have not been tried in a browser yet: ${why}. They are tried once it builds and runs.`
});
