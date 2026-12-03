/**
 * Who owns the build history (data/builds.json): the process running builds renews a lease beside it. Pure and
 * free of side effects, so tests and tools can reason about it without loading BuildService, which recovers the
 * history when it loads.
 */
export interface HistoryLease {
  pid: number;
  beatAt: string;
}

/** A lease is fresh for this long after its last beat; the owner beats every LEASE_BEAT_MS. */
export const LEASE_FRESH_MS = 60_000;
export const LEASE_BEAT_MS = 20_000;

export const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, it just is not ours to signal.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The pid of another live process holding a fresh lease, or null: then this process may recover and write. */
export const liveOwner = (lease: HistoryLease | null, self = process.pid, nowMs = Date.now(), alive: (pid: number) => boolean = pidAlive): number | null => {
  if (!lease || typeof lease.pid !== "number" || lease.pid === self) return null;
  const beat = Date.parse(lease.beatAt);
  if (!Number.isFinite(beat) || nowMs - beat > LEASE_FRESH_MS) return null;
  return alive(lease.pid) ? lease.pid : null;
};
