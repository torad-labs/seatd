// How much of the machine the check takes: the test workers, and the static steps that run between the install and
// the tests. Both were constants written for a check host with 4 GiB -- four workers, two steps -- and on any modern
// machine the constants, not the machine, were what bound them.
//
// Only the CPUs are read. Memory does not bind: a whole run peaks at a little over 2 GiB across every worker, and
// the heaviest static step, tsc over the workspace, at 2.7 GiB. Reading memory would mean `node:os`, which
// dependency-cruiser keeps to the native build's load average, and a reading this does not need is no reason to
// widen that rule. Bun reports a CPU quota as the CPU count, so a run capped by a seatd group or a systemd scope is
// sized to its cap without being told.
//
// The machine's load is not read either. A first version fell back to the old figures above three quarters of the
// CPUs, and the shared build boxes sit there all day -- at load 15 to 38 while 99% idle, since load average is not
// CPU demand -- so it turned "the machine is busy" into "your check takes twice as long" and gave back the whole
// gain. A run that must stand aside says so with its CPU cap, or with SEATD_TEST_WORKERS.
//
// See CONTRIBUTING.md.

/** The workers to run on a machine with few cores: the figure this was for every machine. */
const LEAST_WORKERS = 4;
/**
 * The most to run at once. Measured on a 16-core host, the suite takes 388-415 s on 4 workers, 195-211 s on 8,
 * 141-153 s on 12 and 131 s on 16, so 8 is where it is twice as fast.
 *
 * It is a cautious cap, not a safety line. Over eleven runs at 8 workers there was one failure, and over six at 4
 * there was also one -- `apps/web/e2e/seat-inspector-journey.e2e.test.ts` timing out after 30 s waiting for an
 * element, on a 99%-idle box at 4 workers as readily as at 12. That journey is a standing flake of its own, and more
 * workers do not cause it. Past 8 the gain is small enough that there is no call to find out what else changes.
 */
const MOST_WORKERS = 8;
/** The CPUs left for everything else on the machine: other agents, the editor, the daemon under test. */
const SPARE_CPUS = 4;
/** The static steps to run at once on a machine with few cores: the figure this was for every machine. */
const LEAST_STATIC_STEPS = 2;
/** The most: there are seven static steps, and the two tsc programs are the only heavy pair. */
const MOST_STATIC_STEPS = 6;
/** The CPUs one static step is given: tsc over the whole workspace holds 2.7 GiB and keeps a core busy. */
const CPUS_PER_STATIC_STEP = 2;

/** `count` held between `least` and `most`. */
function held(count: number, least: number, most: number): number {
  return Math.max(least, Math.min(most, count));
}

/**
 * How many workers the suite runs on: the asked-for count when one is set and is a whole number of them, else the
 * host's CPUs less a few.
 */
export function workerCountOf(host: { readonly asked: string | undefined; readonly cpus: number }): number {
  const asked = Number(host.asked);
  if (Number.isInteger(asked) && asked > 0) {
    return asked;
  }
  return held(host.cpus - SPARE_CPUS, LEAST_WORKERS, MOST_WORKERS);
}

/** How many static steps run at once: one per couple of the host's CPUs, which stand for its memory as well. */
export function staticStepsAtOnceOn(cpus: number): number {
  return held(Math.floor(cpus / CPUS_PER_STATIC_STEP), LEAST_STATIC_STEPS, MOST_STATIC_STEPS);
}
