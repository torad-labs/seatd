import {
  encodeDetach,
  encodeHello,
  encodeResize,
  encodeSignal,
  encodeSpawn,
  encodeWrite,
} from "@seatd/holder-protocol/holder-encoders";
import type { HolderMessage, SpawnFields } from "@seatd/holder-protocol/holder-messages.types";
import { HOLDER_PROTOCOL_VERSION } from "@seatd/holder-protocol/holder-protocol";
import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import {
  connect,
  controllerOf,
  freshHome,
  outputOf,
  type RunningHolder,
  startHolder,
  type TestController,
  WAIT_MS,
} from "./_holder-controller.ts";

/*
 * Doc 20 sections 3 and 4, end to end: a real holder, started by its `main.ts` on a root of its own, driven over its
 * real socket by a test controller, with real processes on real pseudo-terminals.
 */

/** A test waits for a few things in turn, each for at most `WAIT_MS`. */
const WAITS_PER_TEST = 3;
const TEST_MS: number = WAIT_MS * WAITS_PER_TEST;
/** A root folder name long enough that its holder.sock passes any platform's 107 or 103 bytes. */
const LONG_ROOT_BYTES = 100;
const RESIZED = { cols: 100, rows: 30 };
const MANY_PROCESSES = 12;
const KILL_AFTER_MS = 10_000;
const OWNER_ONLY_SOCKET_MODE = 0o600;
/** The permission bits of a mode, without its file-type bits. */
const PERMISSION_BITS = 0o777;
const textEncoder = new TextEncoder();

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function holderForTest(): Promise<RunningHolder> {
  const home = freshHome();
  const holder = await startHolder(home.root);
  cleanups.push(home.remove);
  cleanups.push(async (): Promise<number> => {
    holder.signal("SIGKILL");
    return await holder.exited;
  });
  return holder;
}

function spawnOf(request: number, script: string): SpawnFields {
  return {
    request,
    argv: ["/bin/sh", "-c", script],
    cwd: "/tmp",
    env: Object.fromEntries([["PATH", "/usr/bin:/bin"]]),
    cols: 80,
    rows: 24,
    terminalName: "xterm-256color",
    tag: { seat: `e2e-${request}` },
  };
}

/** Spawns and settles with the terminal's id once the holder answers `spawned`. */
async function spawned(controller: TestController, spawn: SpawnFields): Promise<number> {
  controller.send(encodeSpawn(spawn));
  const answer = await controller.waitFor(
    (message: HolderMessage): boolean => message.kind === "spawned" && message.request === spawn.request,
  );
  if (answer.kind !== "spawned") {
    throw new Error("the spawn was not answered spawned");
  }
  return answer.id;
}

function kindsOf(controller: TestController): HolderMessage["kind"][] {
  return controller.messages.map((message: HolderMessage): HolderMessage["kind"] => message.kind);
}

async function sawOutput(controller: TestController, id: number, needle: string): Promise<void> {
  await controller.waitFor((): boolean => outputOf(controller.messages, { id }).includes(needle));
}

function exitedOf(controller: TestController, id: number): Promise<HolderMessage> {
  return controller.waitFor(
    (message: HolderMessage): boolean => message.kind === "exited" && message.id === id,
  );
}

describe("a real holder", () => {
  test(
    "spawns a process on a real terminal, streams its output, takes a write, a resize and a signal, and reports the exit",
    async () => {
      const holder = await holderForTest();
      const controller = await controllerOf(holder);
      expect(kindsOf(controller)).toEqual(["welcome", "heldEnd"]);
      const id = await spawned(
        controller,
        spawnOf(1, "stty size; while read line; do printf 'got:%s;' \"$line\"; stty size; done"),
      );
      await sawOutput(controller, id, "24 80");
      controller.send(encodeWrite({ id, bytes: textEncoder.encode("hello\r") }));
      await sawOutput(controller, id, "got:hello;");
      controller.send(encodeResize({ id, ...RESIZED }));
      controller.send(encodeWrite({ id, bytes: textEncoder.encode("again\r") }));
      await sawOutput(controller, id, `${RESIZED.rows} ${RESIZED.cols}`);
      controller.send(encodeSignal({ id, signal: "SIGTERM" }));
      expect(await exitedOf(controller, id)).toEqual({
        kind: "exited",
        id,
        code: undefined,
        signal: "SIGTERM",
      });
    },
    TEST_MS,
  );

  test(
    "a chunk each process writes just before it exits reaches the controller before its exited",
    async () => {
      const holder = await holderForTest();
      const controller = await controllerOf(holder);
      const requests = Array.from(
        { length: MANY_PROCESSES },
        (_unused: unknown, index: number): number => index + 1,
      );
      const ids = await Promise.all(
        requests.map(
          (request: number): Promise<number> =>
            spawned(controller, spawnOf(request, `printf last-words-${request}`)),
        ),
      );
      await Promise.all(ids.map((id: number): Promise<HolderMessage> => exitedOf(controller, id)));
      for (const [index, id] of ids.entries()) {
        const exitedAt = controller.messages.findIndex(
          (message: HolderMessage): boolean => message.kind === "exited" && message.id === id,
        );
        expect(outputOf(controller.messages.slice(0, exitedAt), { id })).toBe(
          `last-words-${requests[index]}`,
        );
        expect(controller.messages[exitedAt]).toMatchObject({ code: 0 });
      }
    },
    TEST_MS,
  );
});

describe("a real holder that cannot start a process", () => {
  test(
    "a spawn the system refuses answers spawnFailed with the reason, and starts nothing",
    async () => {
      const holder = await holderForTest();
      const controller = await controllerOf(holder);
      controller.send(encodeSpawn({ ...spawnOf(1, ""), argv: ["/no/such/program"] }));
      const answer = await controller.waitFor(
        (message: HolderMessage): boolean => message.kind === "spawnFailed",
      );
      expect(answer).toMatchObject({ request: 1, reason: expect.stringContaining("/no/such/program") });
      const next = await controllerOf(holder);
      expect(kindsOf(next)).toEqual(["welcome", "heldEnd"]);
    },
    TEST_MS,
  );
});

describe("a real holder's controllers", () => {
  test(
    "a terminal is kept across a detach and handed to the next controller with its replay",
    async () => {
      const holder = await holderForTest();
      const first = await controllerOf(holder);
      const id = await spawned(
        first,
        spawnOf(1, "printf ready; while read line; do printf 'got:%s;' \"$line\"; done"),
      );
      first.send(encodeWrite({ id, bytes: textEncoder.encode("one\r") }));
      await sawOutput(first, id, "got:one;");
      first.send(encodeDetach());
      await first.closed;

      const next = await controllerOf(holder);
      const terminal = next.messages.find((message: HolderMessage): boolean => message.kind === "terminal");
      const seen = outputOf(first.messages, { id });
      expect(terminal).toMatchObject({
        id,
        tag: { seat: "e2e-1" },
        exit: undefined,
        replay: { isTruncated: false },
      });
      expect(terminal).toMatchObject({ offset: textEncoder.encode(seen).byteLength });
      expect(outputOf(next.messages, { id, kind: "replayData" })).toBe(seen);
      next.send(encodeWrite({ id, bytes: textEncoder.encode("two\r") }));
      await sawOutput(next, id, "got:two;");
    },
    TEST_MS,
  );

  test(
    "a newer controller supersedes the older, and a wrong token is refused",
    async () => {
      const holder = await holderForTest();
      const older = await controllerOf(holder);
      await controllerOf(holder);
      await older.waitFor((message: HolderMessage): boolean => message.kind === "superseded");
      await older.closed;
      const stranger = await connect(holder.socketPath);
      stranger.send(
        encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token: "not-the-token", capabilities: [] }),
      );
      expect(
        await stranger.waitFor((message: HolderMessage): boolean => message.kind === "refused"),
      ).toMatchObject({
        reason: expect.stringContaining("holder.token"),
      });
      await stranger.closed;
    },
    TEST_MS,
  );
});

describe("a real holder's socket", () => {
  test(
    "its socket is owner-only once it listens, whatever umask started it",
    async () => {
      const holder = await holderForTest();
      const stats = await Bun.file(holder.socketPath).stat();
      expect(stats.isSocket()).toBe(true);
      // Distinct bits make the low three octal digits the remainder; the rules refuse bitwise operators.
      expect(stats.mode % (PERMISSION_BITS + 1)).toBe(OWNER_ONLY_SOCKET_MODE);
    },
    TEST_MS,
  );
});

describe("a real holder's life", () => {
  test(
    "a second holder for the same root exits 1",
    async () => {
      const holder = await holderForTest();
      const second = await startHolder(holder.root);
      expect(await second.exited).toBe(1);
      expect(second.logs()).toContain("another process holds the lease");
    },
    TEST_MS,
  );

  test(
    "a root too long for its socket stops the start with one line naming the path and the host's limit",
    async () => {
      const home = freshHome();
      cleanups.push(home.remove);
      const root = `${home.root}/${"r".repeat(LONG_ROOT_BYTES)}`;
      const holder = await startHolder(root);
      expect(await holder.exited).toBe(1);
      const refusals = holder
        .logs()
        .split("\n")
        .filter((line) => line.includes("the holder cannot start"));
      expect(refusals).toHaveLength(1);
      expect(refusals[0]).toContain(`${root}/holder.sock`);
      expect(refusals[0]).toContain("this host binds");
    },
    TEST_MS,
  );

  test(
    "on SIGTERM it says stopping, closes every terminal, reports each exit, and exits 0",
    async () => {
      const holder = await holderForTest();
      const controller = await controllerOf(holder);
      const ids = [
        await spawned(controller, spawnOf(1, "sleep 60")),
        await spawned(controller, spawnOf(2, "sleep 60")),
      ];
      holder.signal("SIGTERM");
      expect(
        await controller.waitFor((message: HolderMessage): boolean => message.kind === "stopping"),
      ).toEqual({
        kind: "stopping",
        deadlineMs: KILL_AFTER_MS,
      });
      for (const id of ids) {
        expect(await exitedOf(controller, id)).toMatchObject({ id, signal: "SIGHUP" });
      }
      await controller.closed;
      expect(await holder.exited).toBe(0);
    },
    TEST_MS,
  );
});
