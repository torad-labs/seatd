import { expect, test } from "bun:test";
import { argvFor, GROUP, inScene, PROGRAM, PROGRAM_ARGS, until, WRAPPER } from "./_pipe-scene.ts";
import { fakeStartMark, MARK_ARGV } from "./_pipe-start-mark.ts";
import { cliArgv, switchPlan, wireHost } from "./_pipe-switch-scene.ts";
import { INITIALIZE, PLAIN_ARGS, SET_TRANSLATOR } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * The CPUs of a seat's group (`pipe-group-cpus.policy.ts`), through the whole launcher: the command that sets them runs
 * inside the containment, after the start mark, and becomes the program; and so it does for a program a model switch
 * starts in the first one's place.
 */

const CPUS_ARGV: readonly string[] = ["/usr/libexec/hold-to", "12-15"];

/** The launcher's deps on a host whose client config names CPUs for the scene's group alone. */
function namingCpus<Deps extends object>(
  deps: Deps,
): Deps & {
  groupCpusCommand(group: string): Promise<readonly string[] | undefined>;
} {
  return {
    ...deps,
    groupCpusCommand: (group: string): Promise<readonly string[] | undefined> => {
      if (group === GROUP) {
        return Promise.resolve(CPUS_ARGV);
      }
      return Promise.resolve(undefined);
    },
  };
}

test("a program in a group with CPUs named starts on them, once inside its containment", async () => {
  await inScene({}, async ({ daemon, host, deps }) => {
    host.onStart((process) => {
      process.end({ code: 0, signal: undefined });
    });
    const { startMark } = fakeStartMark("left");
    expect(await runPipe(argvFor(daemon.root), { ...namingCpus(deps), startMark })).toBe(0);
    expect(host.started.map(({ argv }) => argv)).toEqual([
      [...WRAPPER, ...MARK_ARGV, ...CPUS_ARGV, PROGRAM, ...PROGRAM_ARGS],
    ]);
  });
});

test("a program in another group, or in none, starts as it was planned", async () => {
  const planned = [...WRAPPER, PROGRAM, ...PROGRAM_ARGS];
  const program = ["--", PROGRAM, ...PROGRAM_ARGS];
  await inScene({}, async ({ daemon, host, deps }) => {
    host.onStart((process) => {
      process.end({ code: 0, signal: undefined });
    });
    const seat = ["--root", daemon.root, "--name", "other"];
    await runPipe([...seat, "--group", "elsewhere", ...program], namingCpus(deps));
    await runPipe([...seat, ...program], namingCpus(deps));
    expect(host.started.map(({ argv }) => argv)).toEqual([planned, planned]);
  });
});

test("a program a model switch starts is on the group's CPUs too", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), namingCpus(deps));
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => host.started.length === 2, "swapped");
    const [first, translator] = host.started;
    const held = [...WRAPPER, ...CPUS_ARGV];
    expect(first?.argv.slice(0, held.length + 1)).toEqual([...held, PROGRAM]);
    expect(translator?.argv.slice(0, held.length)).toEqual(held);
    expect(translator?.argv).not.toEqual(first?.argv);
    translator?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});
