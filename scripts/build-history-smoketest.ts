/**
 * The build history's owner lease: a process that loads BuildService while another live process is running builds
 * only reads the history. It does not mark live builds interrupted, does not write the file, and does not delete
 * the owner's half-written save. With no live owner (a crash, a reboot) recovery still happens.
 * Regression for 23 Nov: a measuring script imported the planner, which imports BuildService, and two running
 * builds were written back as "interrupted".
 *
 *   npm run test:build-history
 *
 * Each case loads BuildService in its own process (it recovers when the module loads), against a temp history.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Nothing in this process may load BuildService against the real history; every case runs in a child with its own.
process.env.BUILDS_DB_PATH = path.join(os.tmpdir(), "ab-history-never-used.json");
const root = path.resolve(".");
const tsx = path.join(root, "node_modules", "tsx", "dist", "cli.mjs");
const service = pathToFileURL(path.join(root, "src", "orchestrator", "BuildService.ts")).href;

let passed = 0;
const check = async (name: string, fn: () => unknown | Promise<unknown>) => {
  await fn();
  passed++;
  console.log(`[PASS] ${name}`);
};

const running = (id: string) => ({ buildId: id, projectName: id, description: "", startedAt: "2026-12-03T10:00:00.000Z", state: "running", events: [{ at: "2026-12-03T10:05:00.000Z", kind: "pass", message: "Pass 1 started" }], iterationDetail: [] });

/** A fresh history folder with these records (and lease, and leftover temp files). */
const history = (records: unknown[], lease: unknown | null, temps: string[] = []) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-history-"));
  const store = path.join(dir, "builds.json");
  fs.writeFileSync(store, JSON.stringify(records, null, 1));
  if (lease) fs.writeFileSync(`${store}.owner`, JSON.stringify(lease));
  for (const temp of temps) fs.writeFileSync(path.join(dir, temp), "half-written");
  return { dir, store, hash: () => crypto.createHash("sha256").update(fs.readFileSync(store)).digest("hex") };
};

/** Load BuildService in a new process against this history; what it then reports for each build. */
const loadIn = (store: string): Record<string, string> => {
  const probe = path.join(path.dirname(store), "probe.mts");
  fs.writeFileSync(probe, `const { BuildService } = await import(${JSON.stringify(service)});\nconsole.log("STATES " + JSON.stringify(Object.fromEntries(BuildService.list().map((b) => [b.buildId, b.state]))));\nprocess.exit(0);\n`);
  const run = spawnSync(process.execPath, [tsx, probe], { cwd: root, env: { ...process.env, BUILDS_DB_PATH: store }, encoding: "utf8", timeout: 120_000 });
  const line = `${run.stdout}`.split(/\r?\n/).find((l) => l.startsWith("STATES "));
  assert.ok(line, `the probe ran: ${run.stderr?.slice(0, 500)}`);
  return JSON.parse(line!.slice(7));
};

/** A live process standing in for the builder that owns the history. */
const builder: ChildProcess = spawn(process.execPath, ["-e", "setTimeout(() => {}, 300000)"], { stdio: "ignore" });
const now = () => new Date().toISOString();

try {
  await check("liveOwner: a fresh lease held by another live process is an owner; stale, dead or our own is not", async () => {
    // From the side-effect-free module: loading BuildService here would recover the real data/builds.json.
    const { liveOwner } = await import("../src/orchestrator/HistoryLease.js");
    const t = Date.parse("2026-12-03T12:00:00.000Z");
    const alive = (pid: number) => pid === 4242;
    assert.equal(liveOwner({ pid: 4242, beatAt: "2026-12-03T11:59:40.000Z" }, 1, t, alive), 4242);
    assert.equal(liveOwner({ pid: 4242, beatAt: "2026-12-03T11:58:00.000Z" }, 1, t, alive), null, "no beat for two minutes: stale (a crash, a reboot)");
    assert.equal(liveOwner({ pid: 5151, beatAt: "2026-12-03T11:59:40.000Z" }, 1, t, alive), null, "the process is gone");
    assert.equal(liveOwner({ pid: 1, beatAt: "2026-12-03T11:59:40.000Z" }, 1, t, () => true), null, "our own lease");
    assert.equal(liveOwner(null, 1, t, alive), null);
  });

  await check("loaded while the builder runs: live builds stay running, the file is not written, its save in progress is not deleted", () => {
    const ownerTemp = `builds.json.${builder.pid}.tmp`;
    const h = history([running("build_live_1"), running("build_live_2"), { ...running("build_done"), state: "completed" }], { pid: builder.pid, beatAt: now() }, [ownerTemp]);
    const before = h.hash();
    const states = loadIn(h.store);
    assert.deepEqual(states, { build_live_1: "running", build_live_2: "running", build_done: "completed" });
    assert.equal(h.hash(), before, "the shared history was not rewritten");
    assert.ok(fs.existsSync(path.join(h.dir, ownerTemp)), "the live builder's half-written save is still there");
  });

  await check("after a crash or reboot (stale lease): running builds are recovered as interrupted, and the dead writer's temp file goes", () => {
    const h = history([running("build_cut_off")], { pid: builder.pid, beatAt: "2026-12-01T09:00:00.000Z" }, ["builds.json.999999.tmp"]);
    const states = loadIn(h.store);
    assert.deepEqual(states, { build_cut_off: "interrupted" });
    const saved = JSON.parse(fs.readFileSync(h.store, "utf8")) as Array<{ state: string; events: Array<{ message: string }> }>;
    assert.equal(saved[0].state, "interrupted", "written so the app shows it");
    assert.match(saved[0].events.at(-1)!.message, /restarted while this build was running/);
    assert.ok(!fs.existsSync(path.join(h.dir, "builds.json.999999.tmp")));
  });

  await check("no lease at all (a history from before leases): recovered as before", () => {
    const h = history([running("build_old")], null);
    assert.deepEqual(loadIn(h.store), { build_old: "interrupted" });
  });

  await check("the lease names a live process that stopped beating (a hung builder): still recovered after 60 s", () => {
    const h = history([running("build_hung")], { pid: builder.pid, beatAt: new Date(Date.now() - 90_000).toISOString() });
    assert.deepEqual(loadIn(h.store), { build_hung: "interrupted" });
  });
} finally {
  builder.kill();
}

console.log(`\nAll ${passed} build-history checks passed.`);
process.exit(0);
