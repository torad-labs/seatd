import { expect, test } from "bun:test";
import {
  answerDrain,
  CODEX,
  FABLE,
  freshIdOf,
  GEMINI,
  initOf,
  launchArgsOn,
  OLD_ID,
  onSession,
  SET_FABLE,
  typed,
} from "./_pipe-clear-scene.ts";
import type { FakeProcess } from "./_pipe-host.ts";
import { SCOPE, until } from "./_pipe-scene.ts";
import { acceptSwitch } from "./_pipe-switch-scene.ts";

/*
 * What a launcher says to the translators it starts (`acp/acp-launcher-identity.policy.ts`). An `agy` translator is
 * told which process the launcher is, among its own flags, so that it can tell the launcher's death from its own
 * parent's and so that what it may take over is said by the launcher and not by an inherited environment. At a clear
 * the fresh translator is told the conversation it is begun in place of, and nobody else ever is: not the program a
 * failed clear rolls back to, which resumes its conversation, and not a later model switch. A Codex translator and
 * plain Claude are told nothing.
 */

const LAUNCHER = { pid: 4141, start: "9000001" };
const LAUNCHER_FLAG = "--agy-launcher=4141.9000001";
const SECOND = 2;
const THIRD = 3;

/** What the launcher said to a started program: its launcher flags, in order, and the word they follow. */
function saidTo(started: FakeProcess | undefined): {
  readonly flags: readonly string[];
  readonly after: string | undefined;
} {
  const argv = started?.argv ?? [];
  const flags = argv.filter((arg) => arg.startsWith("--agy-launcher") || arg.startsWith("--agy-succeeds"));
  const [firstFlag] = flags;
  let after: string | undefined;
  if (firstFlag !== undefined) {
    after = argv[argv.indexOf(firstFlag) - 1];
  }
  return { flags, after };
}

test("an `agy` translator is told its launcher right after its mode flag, and at a clear the conversation it succeeds; plain Claude is told nothing", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async ({ host, running, first }) => {
      expect(saidTo(first)).toEqual({ flags: [LAUNCHER_FLAG], after: "--agy" });
      first?.say(initOf(OLD_ID, GEMINI));

      host.send(`${typed("/clear")}\n`);
      await answerDrain(first);
      await until(() => host.started.length === SECOND, "a fresh program for the same model");
      const [, fresh] = host.started;
      expect(saidTo(fresh)).toEqual({
        flags: [LAUNCHER_FLAG, `--agy-succeeds=${OLD_ID}`],
        after: "--agy",
      });
      // The stood-in program's own arguments are as they were: what the launcher says is the translator's alone.
      const argv = fresh?.argv ?? [];
      const standIn = argv.findIndex((arg) => arg.startsWith("--stands-in-for"));
      expect(argv.indexOf(LAUNCHER_FLAG)).toBeLessThan(standIn);
      expect(argv.slice(standIn).filter((arg) => arg.startsWith("--agy-"))).toEqual([]);

      fresh?.say(initOf(freshIdOf(fresh) ?? "", GEMINI));
      host.send(`${SET_FABLE}\n`);
      await answerDrain(fresh);
      await until(() => host.started.length === THIRD, "switched to plain Claude");
      const [, , plain] = host.started;
      expect(plain?.argv).toContain(`--model=${FABLE}`);
      expect(saidTo(plain).flags).toEqual([]);
      await acceptSwitch(plain, "r-fable");
      plain?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { launcher: LAUNCHER },
  );
});

test("the program a failed clear rolls back to resumes its conversation and is told it succeeds none", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async ({ host, running, first }) => {
      first?.say(initOf(OLD_ID, GEMINI));
      host.send(`${typed("/clear")}\n`);
      await answerDrain(first);
      await until(() => host.started.length === THIRD, "rolled back");
      const [, failed, rolledBack] = host.started;
      expect(saidTo(failed).flags).toEqual([LAUNCHER_FLAG, `--agy-succeeds=${OLD_ID}`]);
      expect(rolledBack?.argv).toContain(`--resume=${OLD_ID}`);
      expect(saidTo(rolledBack)).toEqual({ flags: [LAUNCHER_FLAG], after: "--agy" });
      rolledBack?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    {
      launcher: LAUNCHER,
      onStart: (started: FakeProcess, index: number): void => {
        if (index === 1) {
          started.end({ code: 1, signal: undefined });
          return;
        }
        started.moveTo(SCOPE);
      },
    },
  );
});

test("a Codex translator is told nothing of the launcher, at its launch or at a clear", async () => {
  await onSession(
    launchArgsOn(CODEX),
    async ({ host, running, first }) => {
      expect(first?.argv).toContain("--codex");
      expect(saidTo(first).flags).toEqual([]);
      first?.say(initOf(OLD_ID, CODEX));
      host.send(`${typed("/clear")}\n`);
      await answerDrain(first);
      await until(() => host.started.length === SECOND, "a fresh program for the same model");
      const [, fresh] = host.started;
      expect(saidTo(fresh).flags).toEqual([]);
      fresh?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { launcher: LAUNCHER },
  );
});

test("a launcher its host does not answer for tells its translators nothing, at a clear too", async () => {
  await onSession(launchArgsOn(GEMINI), async ({ host, running, first }) => {
    expect(saidTo(first).flags).toEqual([]);
    first?.say(initOf(OLD_ID, GEMINI));
    host.send(`${typed("/clear")}\n`);
    await answerDrain(first);
    await until(() => host.started.length === SECOND, "a fresh program for the same model");
    const [, fresh] = host.started;
    expect(saidTo(fresh).flags).toEqual([]);
    fresh?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});
