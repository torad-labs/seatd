import type { ProductWorld } from "./_acp-product-world.adapter.ts";

/*
 * The shell jobs a product test has `agy` start (`_acp-stop-scene.ts`). Each is a disposable loop that runs only
 * while its world's lease file exists, and says what it is in files named by its own pid under the world's jobs
 * folder, so two jobs of one command line are told apart: `<pid>.ready` once it runs, `<pid>.beat` as it goes on,
 * `<pid>.term` for each signal it was sent and noted, `<pid>.child` for a child it left behind. A test lets a job
 * go by writing `<pid>.release`.
 */

function quoted(text: string): string {
  return `'${text}'`;
}

/** The files a job of this world writes, each named by the job's own pid. */
function jobFile(world: ProductWorld, job: { readonly pid: number; readonly kind: string }): string {
  return `${world.jobsDir}/${job.pid}.${job.kind}`;
}

function loopOf(world: ProductWorld): string {
  const beat = `${quoted(`${world.jobsDir}/`)}$$.beat`;
  return `while [ -e ${quoted(world.lease)} ]; do echo . >> ${beat}; sleep 0.2; done`;
}

function readyOf(world: ProductWorld): string {
  return `echo ready > ${quoted(`${world.jobsDir}/`)}$$.ready`;
}

function releaseWaitOf(world: ProductWorld): string {
  const dir = quoted(`${world.jobsDir}/`);
  return `while [ ! -e ${dir}$$.release ] && [ -e ${quoted(world.lease)} ]; do sleep 0.05; done`;
}

/** A job that runs until it is signalled: the same text for every job of a world. */
function plainCommand(world: ProductWorld): string {
  return `${readyOf(world)}; ${loopOf(world)}`;
}

/** The signals a noting job says it was sent, with what a shell exits with for each. */
const NOTED_SIGNALS: readonly (readonly [string, string])[] = [
  ["TERM", "143"],
  ["HUP", "129"],
  ["INT", "130"],
];

/** The traps of a shell that notes by name, in `<pid>.term`, each signal it is sent, and ends. */
function notingTraps(world: ProductWorld): string {
  const noted = `${quoted(`${world.jobsDir}/`)}$$.term`;
  return NOTED_SIGNALS.map(([name, code]) => `trap "echo ${name} >> ${noted}; exit ${code}" ${name}`).join(
    "; ",
  );
}

/**
 * A job that says what ended it: sent SIGTERM, SIGHUP or SIGINT, it notes the signal by name in `<pid>.term` and
 * ends. One that ended with no note was killed outright or lost its lease; one that runs with no note was sent
 * nothing.
 */
function notingCommand(world: ProductWorld): string {
  return `${notingTraps(world)}; ${plainCommand(world)}`;
}

/** A job that runs on through SIGTERM, and notes each one it is sent in `<pid>.term`. */
function deafCommand(world: ProductWorld): string {
  return `trap "echo term >> ${quoted(`${world.jobsDir}/`)}$$.term" TERM; ${plainCommand(world)}`;
}

/**
 * A job that takes SIGTERM and ends late: it notes the signal in `<pid>.term` and ends only once `<pid>.release`
 * exists (or the lease is gone), so the time between its signal and its end is the test's to hold open.
 */
function lateCommand(world: ProductWorld): string {
  const dir = quoted(`${world.jobsDir}/`);
  return `trap "echo term > ${dir}$$.term; ${releaseWaitOf(world)}; exit 143" TERM; ${plainCommand(world)}`;
}

/**
 * A job whose shell leaves at once and whose child runs on in the shell's group: the child's pid is in
 * `<pid>.child`, and the group has no leader left. The child writes under the shell's pid, as every job does, and
 * notes each signal it is sent before it ends.
 */
function orphaningCommand(world: ProductWorld): string {
  const dir = quoted(`${world.jobsDir}/`);
  const child = `(${notingTraps(world)}; ${loopOf(world)})`;
  return `${child} & echo $! > ${dir}$$.child; ${readyOf(world)}; exit 0`;
}

/** A job that ends by itself with `code`, once `<pid>.release` exists. */
function finishingCommand(world: ProductWorld, code = 0): string {
  return `${readyOf(world)}; ${releaseWaitOf(world)}; exit ${code}`;
}

export { deafCommand, finishingCommand, jobFile, lateCommand, notingCommand, orphaningCommand, plainCommand };
