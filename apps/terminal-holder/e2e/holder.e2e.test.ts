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
  within,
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
    "a resized terminal keeps its output, size and live process across a controller detach",
    async () => {
      const holder = await holderForTest();
      const first = await controllerOf(holder);
      expect(kindsOf(first)).toEqual(["welcome", "heldEnd"]);
      const id = await spawned(
        first,
        spawnOf(1, "stty size; while read line; do stty size; printf 'got:%s;' \"$line\"; done"),
      );
      await sawOutput(first, id, "24 80");
      first.send(encodeWrite({ id, bytes: textEncoder.encode("one\r") }));
      await sawOutput(first, id, "got:one;");
      first.send(encodeResize({ id, ...RESIZED }));
      first.send(encodeWrite({ id, bytes: textEncoder.encode("again\r") }));
      // The marker comes after stty, so the byte count is stable before detach.
      await sawOutput(first, id, "got:again;");
      const seen = outputOf(first.messages, { id });
      expect(seen).toContain(`${RESIZED.rows} ${RESIZED.cols}`);
      first.send(encodeDetach());
      await first.closed;

      const next = await controllerOf(holder);
      const terminal = next.messages.find((message: HolderMessage): boolean => message.kind === "terminal");
      expect(terminal).toMatchObject({
        id,
        tag: { seat: "e2e-1" },
        exit: undefined,
        offset: textEncoder.encode(seen).byteLength,
        replay: { isTruncated: false },
        ...RESIZED,
      });
      expect(outputOf(next.messages, { id, kind: "replayData" })).toBe(seen);
      next.send(encodeWrite({ id, bytes: textEncoder.encode("two\r") }));
      await sawOutput(next, id, "got:two;");
      expect(outputOf(next.messages, { id })).toContain(`${RESIZED.rows} ${RESIZED.cols}`);
      next.send(encodeSignal({ id, signal: "SIGTERM" }));
      expect(await exitedOf(next, id)).toEqual({ kind: "exited", id, code: undefined, signal: "SIGTERM" });
    },
    TEST_MS,
  );
});

describe("a real holder with concurrent exits", () => {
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

describe("a real holder's controllers", () => {
  test(
    "a held child cannot displace the replacement controller but can run its own holder",
    async () => {
      const holder = await holderForTest();
      const nested = freshHome();
      cleanups.push(nested.remove);
      const first = await controllerOf(holder);
      const id = await spawned(first, {
        ...spawnOf(1, ""),
        argv: [process.execPath, `${import.meta.dir}/_held-controller.ts`, holder.root, nested.root],
      });
      await sawOutput(first, id, "held-ready");
      const current = await controllerOf(holder);
      await within(first.closed, "the replacement to supersede the first controller");
      expect(current.messages).toContainEqual(expect.objectContaining({ kind: "terminal", id }));
      current.send(encodeWrite({ id, bytes: textEncoder.encode("attempt\r") }));
      await sawOutput(current, id, "takeover-refused");
      current.send(encodeWrite({ id, bytes: textEncoder.encode("continue\r") }));
      await sawOutput(current, id, "nested-output");
      expect(await exitedOf(current, id)).toMatchObject({ code: 0 });
      expect(kindsOf(current)).not.toContain("superseded");
    },
    TEST_MS,
  );

  test(
    "a token alone cannot take over and an unsigned signal cannot act as the controller",
    async () => {
      const holder = await holderForTest();
      const current = await controllerOf(holder);
      const legacy = await connect(holder.socketPath);
      legacy.unsigned(
        encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token: await holder.token(), capabilities: [] }),
      );
      await within(legacy.closed, "token-only takeover refused");
      expect(kindsOf(current)).toEqual(["welcome", "heldEnd"]);
      const id = await spawned(current, spawnOf(1, "exec cat"));
      current.unsigned(encodeSignal({ id, signal: "SIGKILL" }));
      await within(current.closed, "unsigned request refused");
      const next = await controllerOf(holder);
      expect(next.messages.find((message: HolderMessage) => message.kind === "terminal")).toMatchObject({
        id,
        pid: expect.any(Number),
      });
      next.send(encodeSignal({ id, signal: "SIGKILL" }));
      await exitedOf(next, id);
    },
    TEST_MS,
  );
  test(
    "a failed spawn leaves nothing to hand over and only a valid controller can supersede the old one",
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
      await controller.waitFor((message: HolderMessage): boolean => message.kind === "superseded");
      await controller.closed;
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
      expect(kindsOf(next)).toEqual(["welcome", "heldEnd"]);
    },
    TEST_MS,
  );
});

describe("a real holder's socket", () => {
  test(
    "a second holder cannot take over the owner-only socket or disrupt its listener",
    async () => {
      const holder = await holderForTest();
      const stats = await Bun.file(holder.socketPath).stat();
      expect(stats.isSocket()).toBe(true);
      // Distinct bits make the low three octal digits the remainder; the rules refuse bitwise operators.
      expect(stats.mode % (PERMISSION_BITS + 1)).toBe(OWNER_ONLY_SOCKET_MODE);
      const second = await startHolder(holder.root);
      expect(await second.exited).toBe(1);
      expect(second.logs()).toContain("another process holds the lease");
      const first = await controllerOf(holder);
      expect(kindsOf(first)).toEqual(["welcome", "heldEnd"]);
      first.send(encodeDetach());
      await first.closed;
    },
    TEST_MS,
  );
});

describe("a real holder's life", () => {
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
