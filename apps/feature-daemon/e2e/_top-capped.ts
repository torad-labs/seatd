import { cliOn } from "./_rich-cli.ts";
import { bootGroupDaemon, type GroupDaemon, type ScopeFiles } from "./_rich-group-daemon.ts";

/*
 * A private daemon whose seats run under memory caps, for what `seatd top` draws of usage: two seats holding the
 * same memory in one group, one against a memoryHigh a few times what it uses and one against a memoryHigh many
 * times it, and the group under its own caps. Their scopes' cgroup files are the test's (_rich-group-daemon.ts), and
 * `burn` makes a seat's CPU time grow as a busy seat's would, so two readings of it differ.
 */

const MIB = 1_048_576;
const GIB = 1_073_741_824;
const GROUP = "team";
/** Each size, in the unit its name says. */
const SIZES = { heldMib: 96, tightMib: 512, looseGib: 3, groupHighGib: 6, groupMaxGib: 8 } as const;
const HELD: number = SIZES.heldMib * MIB;
const HIGHS = { tight: SIZES.tightMib * MIB, loose: SIZES.looseGib * GIB } as const;
const GROUP_CAPS = { memoryHigh: SIZES.groupHighGib * GIB, memoryMax: SIZES.groupMaxGib * GIB } as const;
/** Half a CPU: the microseconds of CPU time a busy seat adds each millisecond. */
const BURN_USEC_PER_MS = 500;
const BURN_EVERY_MS = 200;

interface CappedDaemon {
  readonly daemon: GroupDaemon;
  readonly group: string;
  readonly caps: typeof GROUP_CAPS;
  /** Grows the seat's CPU time as half a CPU would, until the returned stop is called. */
  burn(seat: keyof typeof HIGHS): () => void;
  close(): Promise<void>;
}

async function spawnIn(daemon: GroupDaemon, seat: string): Promise<number> {
  const request = { seat, provider: "sh", workDir: daemon.work, extraArgs: ["-c", "exec cat"], group: GROUP };
  const run = await cliOn(daemon).pipe(["spawn", "--json"], { input: JSON.stringify(request) });
  const reply = JSON.parse(run.out);
  if (reply.ok !== true) {
    throw new Error(`spawn ${seat} failed: ${run.out} ${run.err}`);
  }
  return reply.result.pid;
}

async function cappedDaemon(): Promise<CappedDaemon> {
  const daemon = await bootGroupDaemon();
  await daemon.setCaps(GROUP, GROUP_CAPS);
  daemon.use(GROUP, { memoryBytes: 2 * HELD, tasks: 2, cpuUserUsec: 0, cpuSystemUsec: 0 });
  const laid = new Map<string, ScopeFiles>();
  for (const seat of ["tight", "loose"] as const) {
    const pid = await spawnIn(daemon, seat);
    const files: ScopeFiles = {
      scope: daemon.scopeOf(seat),
      pid,
      group: GROUP,
      memoryBytes: HELD,
      memoryHigh: HIGHS[seat],
      tasks: 1,
      cpuUserUsec: 0,
      cpuSystemUsec: 0,
    };
    laid.set(seat, files);
    await daemon.layScope(files);
  }
  return {
    daemon,
    group: GROUP,
    caps: GROUP_CAPS,
    burn: (seat: keyof typeof HIGHS): (() => void) => {
      const timer = setInterval(() => {
        const files = laid.get(seat);
        if (files !== undefined) {
          const next = { ...files, cpuUserUsec: files.cpuUserUsec + BURN_USEC_PER_MS * BURN_EVERY_MS };
          laid.set(seat, next);
          void daemon.layScope(next).catch((error: unknown) => {
            process.stderr.write(`top-capped layScope failed: ${String(error)}\n`);
          });
        }
      }, BURN_EVERY_MS);
      return (): void => clearInterval(timer);
    },
    close: (): Promise<void> => daemon.close(),
  };
}

export type { CappedDaemon };
export { cappedDaemon };
