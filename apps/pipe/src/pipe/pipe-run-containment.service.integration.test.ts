import { describe, expect, test } from "bun:test";
import { signalNumbersOf } from "@seatd/host/signal-numbers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { PipeReportEvent } from "@seatd/protocol/verb-pipe-seat";
import {
  argvFor,
  CALLER_ENV,
  inScene,
  PROGRAM,
  PROGRAM_ARGS,
  PROGRAM_EXIT,
  SCOPE,
  SEAT,
  SEAT_TOKEN,
  until,
  WRAPPER,
} from "./_pipe-scene.ts";
import { fakeStartMark, MARK_ARGV } from "./_pipe-start-mark.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * `seatd-pipe` and the seat's containment (32-pipe-seats.md section 2, .dev/plans/macos-support milestone 07): a
 * program started through a wrapper is given its caller's input only once the host's membership places it in its
 * containment, and a wrapper that failed is told from a program that ended; a program started with no wrapper is in
 * its containment from its first instruction, so nothing waits and its exit is its own; and a signal's exit is the
 * host's number for it.
 */

/** What a wrapper exits with when it could not make the containment, as `systemd-run` does. */
const SCOPE_FAILED_EXIT = 1;
/** How many waits a wrapper spends on a slow host before it moves into the containment. */
const SLOW_MOVES = 4;
const SLOW_MOVE_MS = 10;
const SIGNAL_EXIT_BASE = 128;
const SIGTERM_NUMBER = 15;
/** A variable the host's containment sets for its program, which a plan with no wrapper hands it itself. */
const CONTAINMENT_VARIABLE = "SEAT_CONTAINMENT_ID";
/** A plan with no wrapper: the program itself, in its containment from its first instruction, and its variables. */
const UNWRAPPED_PLAN: JsonValue = {
  ok: true,
  result: {
    seat: SEAT,
    token: SEAT_TOKEN,
    argv: [PROGRAM, ...PROGRAM_ARGS],
    env: Object.fromEntries([
      ["SEATD_SEAT", SEAT],
      ["SEATD_SEAT_TOKEN", SEAT_TOKEN],
      [CONTAINMENT_VARIABLE, SCOPE],
    ]),
    scope: SCOPE,
  },
};
/** Exits a program may meet at once: success, the code a wrapper fails with, and the program's own. */
const AT_ONCE_EXITS: readonly { readonly code: number }[] = [
  { code: 0 },
  { code: SCOPE_FAILED_EXIT },
  { code: PROGRAM_EXIT },
];

// The host package verifies the full tables against the OS. Exercise the launcher's exit and report
// with a differently numbered signal, a Linux alias and a macOS-only signal.
const PLATFORM_SIGNALS = [
  { platform: "linux", signal: "SIGUSR1", exit: 138 },
  { platform: "darwin", signal: "SIGUSR1", exit: 158 },
  { platform: "linux", signal: "SIGUNUSED", exit: 159 },
  { platform: "darwin", signal: "SIGINFO", exit: 157 },
] as const;

describe("a program started through a wrapper", () => {
  test("is reported started only once the scope holds it, and its exit is its caller's", async () => {
    await inScene({}, async ({ daemon, host, deps }) => {
      let reportsBeforeScope: readonly PipeReportEvent[] | undefined;
      host.onStart((process) => {
        const moveLater = async (): Promise<void> => {
          await Bun.sleep(SLOW_MOVES * SLOW_MOVE_MS);
          reportsBeforeScope = [...daemon.reports()];
          process.moveTo(SCOPE);
        };
        void moveLater().catch((error: unknown) => {
          reportError(error);
        });
      });
      const running = runPipe(argvFor(daemon.root), deps);
      await until(() => daemon.reports().length === 1, "the start report");
      expect(reportsBeforeScope).toEqual([]);
      const [seated] = host.started;
      expect(seated?.argv).toEqual([...WRAPPER, PROGRAM, ...PROGRAM_ARGS]);
      expect(daemon.reports()).toEqual([{ kind: "started", pid: seated?.pid ?? 0 }]);
      seated?.end({ code: PROGRAM_EXIT, signal: undefined });
      expect(await running).toBe(PROGRAM_EXIT);
      expect(daemon.reports().at(-1)).toMatchObject({ kind: "exited", code: PROGRAM_EXIT });
    });
  });
});

describe("a program started through a wrapper and never seen in its containment", () => {
  test("runs without a seat, on input nothing read, when its wrapper could not make its containment", async () => {
    await inScene({}, async ({ daemon, host, deps, lines }) => {
      const mark = fakeStartMark("absent");
      host.onStart((process, index) => {
        if (index === 0) {
          process.end({ code: SCOPE_FAILED_EXIT, signal: undefined });
        }
      });
      const running = runPipe(argvFor(daemon.root), { ...deps, startMark: mark.startMark });
      await until(() => host.started.length === 2, "the program started again without a seat");
      const [, unseated] = host.started;
      const program = [PROGRAM, ...PROGRAM_ARGS];
      expect(host.started.map(({ argv }) => argv)).toEqual([[...WRAPPER, ...MARK_ARGV, ...program], program]);
      expect(unseated?.env).toEqual(CALLER_ENV);
      expect(daemon.reports()).toEqual([
        { kind: "failed", reason: `${WRAPPER[0]} exited 1 before the program reached its scope` },
      ]);
      unseated?.end({ code: PROGRAM_EXIT, signal: undefined });
      expect(await running).toBe(PROGRAM_EXIT);
      expect(lines.at(-1)).toEndWith("the program runs without a seat");
      expect(mark.isCleared()).toBe(true);
    });
  });
  test("an early exit without proof of a missed start is final, including a signal with an absent mark", async () => {
    for (const [label, mark, code, signal, expected] of [
      ["unavailable", undefined, SCOPE_FAILED_EXIT, undefined, SCOPE_FAILED_EXIT],
      ["unknown", fakeStartMark("unknown"), SCOPE_FAILED_EXIT, undefined, SCOPE_FAILED_EXIT],
      ["terminated", fakeStartMark("absent"), undefined, "SIGTERM", SIGNAL_EXIT_BASE + SIGTERM_NUMBER],
    ] as const) {
      await inScene({}, async ({ daemon, host, deps }) => {
        host.onStart((process) => {
          process.end({ code, signal });
        });
        const given = mark && { startMark: mark.startMark };
        expect(await runPipe(argvFor(daemon.root), { ...deps, ...given }), label).toBe(expected);
        expect(host.started, label).toHaveLength(1);
        expect(
          daemon.reports().map((report) => report.kind),
          label,
        ).toEqual(["failed"]);
      });
    }
  });
});

test("an immediate exit is final for both a marked and an unwrapped program, but only the latter reports started", async () => {
  const plain = [PROGRAM, ...PROGRAM_ARGS];
  for (const { code } of AT_ONCE_EXITS) {
    const label = `exit ${code}`;
    const mark = fakeStartMark("left");
    for (const [script, settings, argv] of [
      [{}, { startMark: mark.startMark }, [...WRAPPER, ...MARK_ARGV, ...plain]],
      [{ pipeSpawn: UNWRAPPED_PLAN }, {}, plain],
    ] as const) {
      await inScene(script, async ({ daemon, host, deps }) => {
        host.onStart((process) => {
          process.end({ code, signal: undefined });
        });
        expect(await runPipe(argvFor(daemon.root), { ...deps, ...settings }), label).toBe(code);
        expect(
          host.started.map((process) => process.argv),
          label,
        ).toEqual([[...argv]]);
        const [seated] = host.started;
        let reports: PipeReportEvent[] = [
          { kind: "failed", reason: "the program ended before it was seen in its scope" },
        ];
        if ("pipeSpawn" in script) {
          reports = [
            { kind: "started", pid: seated?.pid ?? 0 },
            { kind: "exited", code, signal: undefined },
          ];
        }
        expect(daemon.reports(), label).toEqual(reports);
      });
    }
    expect(mark.isCleared(), label).toBe(true);
  }
});

describe("a host that cannot say where the program is", () => {
  test("has it reported started after a few looks, for seatd to judge by its own", async () => {
    await inScene({}, async ({ daemon, host, deps }) => {
      host.onStart((process) => {
        process.unreadable();
      });
      const running = runPipe(argvFor(daemon.root), deps);
      await until(() => daemon.reports().length === 1, "the start report");
      const [seated] = host.started;
      expect(daemon.reports()).toEqual([{ kind: "started", pid: seated?.pid ?? 0 }]);
      expect(host.started).toHaveLength(1);
      seated?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    });
  });

  test("has its program not run at all either when it had failed by itself just before", async () => {
    await inScene({}, async ({ daemon, host, deps }) => {
      let stop: ((signal: string) => void) | undefined;
      const onSignal = (forward: (signal: string) => void): (() => void) => {
        stop = forward;
        return (): void => undefined;
      };
      const { startMark } = fakeStartMark("absent");
      host.holdLooks();
      const running = runPipe(argvFor(daemon.root), { ...deps, startMark, onSignal });
      await until(() => host.started.length === 1, "the wrapper started");
      host.started[0]?.end({ code: SCOPE_FAILED_EXIT, signal: undefined });
      stop?.("SIGTERM");
      host.releaseLooks();
      expect(await running).toBe(SIGNAL_EXIT_BASE + SIGTERM_NUMBER);
      expect(host.started).toHaveLength(1);
    });
  });
});

describe("a program started with no wrapper", () => {
  test("is given its caller's input from the start, never waiting to see it in its containment", async () => {
    await inScene({ pipeSpawn: UNWRAPPED_PLAN }, async ({ daemon, host, deps }) => {
      // A launcher that looked for the program in its containment would look for good: the host never places it.
      host.holdLooks();
      host.send("the caller's initialize\n");
      const running = runPipe(argvFor(daemon.root), deps);
      await until(
        () => host.started[0]?.read?.join("") === "the caller's initialize\n",
        "the caller's line carried",
      );
      await until(() => daemon.reports().length === 1, "the start report");
      const [seated] = host.started;
      expect(daemon.reports()).toEqual([{ kind: "started", pid: seated?.pid ?? 0 }]);
      expect(seated?.env[CONTAINMENT_VARIABLE]).toBe(SCOPE);
      host.close();
      seated?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    });
  });
});

test("a signal's end exits the launcher with that platform's number for it and is reported by name", async () => {
  for (const { platform, signal, exit } of PLATFORM_SIGNALS) {
    const label = `${signal} on ${platform}`;
    await inScene({ pipeSpawn: UNWRAPPED_PLAN }, async ({ daemon, host, deps }) => {
      const running = runPipe(argvFor(daemon.root), { ...deps, signals: signalNumbersOf(platform) });
      await until(() => daemon.reports().length === 1, `the start report before ${label}`);
      host.started[0]?.end({ code: undefined, signal });
      expect(await running, label).toBe(exit);
      expect(daemon.reports().at(-1), label).toEqual({ kind: "exited", code: undefined, signal });
    });
  }
});
