import { describe, expect, test } from "@seatd/host/_seated-tests";
import type { TerminalSpec } from "#features/terminals/terminal.types.ts";
import type { LaunchedTerminal } from "#features/terminals/terminal-launcher.port.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { createBunTerminalLauncher } from "./terminal-launcher.adapter.ts";

/*
 * Real processes on real pseudo-terminals, through the launcher the holder runs, given no terminal evidence, as on a
 * host that has none. Linux's evidence has its own suite (adapters/procfs-terminal).
 */

const SIZE = { cols: 80, rows: 24 };
const RESIZED = { cols: 100, rows: 30 };
const SETTLE_MS = 5000;
const SEARCH_PATH = "/usr/bin:/bin";
const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

interface Watched {
  readonly launched: LaunchedTerminal;
  /** What the terminal read, and when its output ended, in the order they came. */
  readonly events: string[];
  text(): string;
  /** Settles once the output holds `needle`. */
  saw(needle: string): Promise<void>;
  /** Settles once the output has ended. */
  readonly ended: Promise<void>;
}

function specOf(script: string): TerminalSpec {
  return {
    argv: ["/bin/sh", "-c", script],
    cwd: "/tmp",
    env: Object.fromEntries([["PATH", SEARCH_PATH]]),
    size: SIZE,
    terminalName: "xterm-256color",
  };
}

async function launchWatched(spec: TerminalSpec): Promise<Watched> {
  const events: string[] = [];
  let output = "";
  const waiters: (() => void)[] = [];
  let settleEnded: () => void = (): void => undefined;
  const ended = new Promise<void>((settle: () => void): void => {
    settleEnded = settle;
  });
  const launched = await createBunTerminalLauncher({
    evidence: undefined,
    clock: createManualClock(0),
  }).launch(spec, {
    chunkRead: (chunk: Uint8Array): void => {
      output += textDecoder.decode(chunk);
      events.push("chunk");
      for (const wake of waiters.splice(0)) {
        wake();
      }
    },
    outputEnded: (): void => {
      events.push("ended");
      settleEnded();
    },
  });
  if (!launched.ok) {
    throw new Error(launched.error.reason);
  }
  const saw = async (needle: string): Promise<void> => {
    while (!output.includes(needle)) {
      await new Promise<void>((wake: () => void): void => {
        waiters.push(wake);
      });
    }
  };
  return { launched: launched.value, events, text: (): string => output, saw, ended };
}

describe("the bun-terminal launcher", () => {
  test(
    "a chunk written just before the process ends is read before the terminal's output ends",
    async () => {
      const watched = await launchWatched(specOf("printf last-words; exit 3"));
      const exit = await watched.launched.exited;
      await watched.ended;
      expect(exit).toEqual({ code: 3, signal: undefined });
      expect(watched.text()).toBe("last-words");
      expect(watched.events.at(-1)).toBe("ended");
    },
    SETTLE_MS,
  );

  test(
    "the process gets exactly the environment it is given, and nothing of the holder's",
    async () => {
      const watched = await launchWatched({
        ...specOf("/usr/bin/env"),
        argv: ["/usr/bin/env"],
        env: Object.fromEntries([["ONLY", "this"]]),
      });
      await watched.launched.exited;
      await watched.ended;
      expect(watched.text().trim()).toBe("ONLY=this");
    },
    SETTLE_MS,
  );

  test(
    "with no evidence, a launched terminal offers no input observation",
    async () => {
      const watched = await launchWatched(specOf("read line"));
      expect(watched.launched.observeInput).toBeUndefined();
      watched.launched.signal("SIGKILL");
      await watched.launched.exited;
    },
    SETTLE_MS,
  );

  test(
    "a write reaches the process as typed, and a resize is the size it reads",
    async () => {
      const watched = await launchWatched(specOf("read line; stty size; printf 'got:%s' \"$line\""));
      watched.launched.resize(RESIZED);
      watched.launched.write(textEncoder.encode("hello\r"));
      await watched.saw("got:hello");
      expect(watched.text()).toContain(`${RESIZED.rows} ${RESIZED.cols}`);
    },
    SETTLE_MS,
  );
});

describe("the bun-terminal launcher's ends", () => {
  test(
    "a signal reaches the process",
    async () => {
      const watched = await launchWatched(specOf("sleep 30"));
      watched.launched.signal("SIGTERM");
      expect(await watched.launched.exited).toEqual({ code: undefined, signal: "SIGTERM" });
    },
    SETTLE_MS,
  );

  test(
    "closing the terminal hangs its process up, as a real terminal's close does",
    async () => {
      const watched = await launchWatched(specOf("sleep 30"));
      watched.launched.close();
      expect(await watched.launched.exited).toEqual({ code: undefined, signal: "SIGHUP" });
    },
    SETTLE_MS,
  );

  test("a program that does not exist starts nothing, and the reason names it", async () => {
    const launched = await createBunTerminalLauncher({
      evidence: undefined,
      clock: createManualClock(0),
    }).launch(
      { ...specOf(""), argv: ["/no/such/program"] },
      {
        chunkRead: (): void => undefined,
        outputEnded: (): void => undefined,
      },
    );
    expect(launched).toMatchObject({
      ok: false,
      error: { reason: expect.stringContaining("/no/such/program") },
    });
  });

  test("a working folder that does not exist starts nothing, and the reason names it", async () => {
    const launched = await createBunTerminalLauncher({
      evidence: undefined,
      clock: createManualClock(0),
    }).launch(
      { ...specOf("true"), cwd: "/no/such/folder" },
      {
        chunkRead: (): void => undefined,
        outputEnded: (): void => undefined,
      },
    );
    expect(launched).toMatchObject({
      ok: false,
      error: { reason: expect.stringContaining("/no/such/folder") },
    });
  });
});

describe("the bun-terminal launcher's exact stop", () => {
  test(
    "an exact stop kills the process through its handle, and is delivered only once the process is seen to end by SIGKILL",
    async () => {
      const watched = await launchWatched(specOf("sleep 30"));
      expect(await watched.launched.stopExact?.()).toEqual({ ok: true, value: undefined });
      expect(await watched.launched.exited).toEqual({ code: undefined, signal: "SIGKILL" });
    },
    SETTLE_MS,
  );

  test(
    "an exact stop of a process that has ended is refused, and sends nothing to its pid",
    async () => {
      const watched = await launchWatched(specOf("exit 0"));
      expect(await watched.launched.exited).toEqual({ code: 0, signal: undefined });
      expect(await watched.launched.stopExact?.()).toEqual({
        ok: false,
        error: { reason: "the process has already ended" },
      });
    },
    SETTLE_MS,
  );

  test(
    "an exact stop reaches a process that ignores SIGTERM and SIGHUP",
    async () => {
      const watched = await launchWatched(
        specOf("trap '' TERM HUP; printf ready; while :; do sleep 1; done"),
      );
      await watched.saw("ready");
      expect(await watched.launched.stopExact?.()).toEqual({ ok: true, value: undefined });
      expect(await watched.launched.exited).toEqual({ code: undefined, signal: "SIGKILL" });
    },
    SETTLE_MS,
  );
});
