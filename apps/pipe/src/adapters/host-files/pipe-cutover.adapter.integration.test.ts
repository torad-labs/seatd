import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { createFlockPathLease } from "@seatd/host/darwin/flock-path-lease.adapter";
import { createAbstractPathLease } from "@seatd/host/linux/abstract-path-lease.adapter";
import type { PathLease } from "@seatd/host/path-lease.port";
import { signalNumbersOf } from "@seatd/host/signal-numbers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { CATALOG } from "../../adapters-v2/claude-catalog.policy.ts";
import { createRelay, type Insertion } from "../../pipe/pipe-relay.service.ts";
import type { PipeChild } from "../../pipe/pipe-run.types.ts";
import { SYSTEM_TIMER } from "../../pipe/pipe-timer.service.ts";
import { submitSocketAction } from "../../stream-v2/_stream-v2-input.ts";
import { catalogBody } from "../../stream-v2/pipe-launch-profile.adapter.ts";
import { nativeSession } from "../../stream-v2/pipe-native-session.service.ts";
import { openPipeStreamV2 } from "../../stream-v2/pipe-stream-v2.service.ts";
import { launchJournal } from "./pipe-action-ledger.adapter.ts";
import { boundIdentity } from "./pipe-sources.adapter.ts";

function openStream(directory: string): ReturnType<typeof openPipeStreamV2> {
  const pathLease = ofThisPlatform({
    darwin: createFlockPathLease,
    linux: (): PathLease => createAbstractPathLease({ prefix: "cutover-test-" }),
  })();
  const signals = ofThisPlatform({ darwin: signalNumbersOf("darwin"), linux: signalNumbersOf("linux") });
  return openPipeStreamV2({
    directory,
    folder: "asked",
    err(message: string): never {
      throw new Error(message);
    },
    catalog: catalogBody(CATALOG),
    cwd: "/",
    argv: ["/bin/cat"],
    signals,
    pathLease,
    timer: SYSTEM_TIMER,
  });
}

const START = { cwd: "/", env: {}, isRelayed: true };
const ROLLBACK = 3;

test("only a committed replacement owns controls and a late commit cannot take them back", async () => {
  const root = mkdtempSync(`${realpathSync("/tmp")}/candidate-`);
  const dir = `${root}/stream`;
  const stream = openStream(dir);
  const start = (isCandidate: boolean): PipeChild => stream.start(["/bin/cat"], { ...START, isCandidate });
  const children: PipeChild[] = [];
  try {
    const first = start(false);
    children.push(first);
    const prior = stream.actions.destination();
    await first.input?.end();
    await first.exited;
    const rejected = start(true);
    children.push(rejected);
    expect(stream.actions.destination().token === prior.token).toBe(true);
    expect(launchJournal(dir).load()?.value.registration?.generation).toBe(1);
    expect(boundIdentity(dir)).toMatchObject({ driverGeneration: 1, child: 2 });
    const interrupt = {
      id: "stop",
      kind: "interrupt",
      class: "control",
      payload: {},
      sender: prior.owner,
      source: prior.source,
      expectedGeneration: 2,
    };
    const request = { token: prior.token, action: interrupt };
    const receipt = await submitSocketAction(`${dir}/actions.sock`, request);
    expect(receipt).not.toMatchObject({ outcome: "accepted" });
    await rejected.input?.end();
    expect((await rejected.exited).code).toBe(0);
    const rollback = start(true);
    children.push(rollback);
    rollback.commitDriver?.();
    rejected.commitDriver?.();
    expect(stream.actions.destination().token === prior.token).toBe(false);
    expect(launchJournal(dir).load()?.value.registration?.generation).toBe(ROLLBACK);
    expect(stream.journal.identity().driverGeneration).toBe(ROLLBACK);
  } finally {
    for (const child of children) {
      child.signal("SIGTERM");
    }
    await Promise.all(children.map((child) => child.exited));
    await stream.close(0);
    rmSync(root, { recursive: true, force: true });
  }
});

test("only physically eligible daemon lines reserve IDs, and retry identity survives a switch", async () => {
  const root = mkdtempSync(`${realpathSync("/tmp")}/retry-`);
  const stream = openStream(`${root}/stream`);
  const bytes: string[] = [];
  let held: string | undefined;
  const relay = createRelay(
    {
      write(part: Uint8Array): void {
        bytes.push(new TextDecoder().decode(part));
      },
      end: (): void => undefined,
    },
    {
      controlPrefixes: [],
      onControlLine: () => "pass",
      whyUserLinesWait: () => held,
      onUserLine: () => undefined,
    },
  );
  const end = Promise.withResolvers<void>();
  const pump = relay.pump(
    (async function* (): AsyncGenerator<Uint8Array> {
      yield new TextEncoder().encode("init\n");
      await end.promise;
    })(),
  );
  const line = JSON.stringify({ type: "user", uuid: "first", message: { role: "user", content: "hi" } });
  const offer = { id: "delivery", isCurrent: () => true, insert: relay.insertDaemon };
  const send = (text: string): Promise<Insertion> => stream.actions.putDaemonLine({ ...offer, line: text });
  let child = stream.start(["/bin/cat"], START);
  try {
    await relay.waitForFirstLine();
    const waiting = send(line);
    held = "switch pending";
    expect(await waiting).toEqual({ handedBack: held });
    expect(stream.journal.after(0).some((frame) => frame.kind === "action")).toBe(false);
    held = undefined;
    expect(await send(line)).toBe("written");
    await child.input?.end();
    await child.exited;
    child = stream.start(["/bin/cat"], { ...START, isCandidate: true });
    held = "switch pending";
    expect(await send(line)).toBe("written");
    held = undefined;
    child.commitDriver?.();
    expect(await send(line)).toBe("written");
    expect(await send("different")).toEqual({ handedBack: "id_conflict" });
    expect(bytes.join("")).toBe(`init\n${line}\n`);
  } finally {
    end.resolve();
    await pump;
    await child.input?.end();
    await child.exited;
    await stream.close(0);
    rmSync(root, { recursive: true, force: true });
  }
});

for (const { fails, result, outcome } of [
  { fails: true, result: { status: "rejected", reason: new Error("write failed") }, outcome: "uncertain" },
  { fails: false, result: { status: "fulfilled", value: undefined }, outcome: "entered" },
] as const) {
  test(`an early echo cannot prove entry without a successful write (write fails: ${fails})`, async () => {
    const root = mkdtempSync(`${realpathSync("/tmp")}/echo-`);
    const dir = `${root}/stream`;
    const stream = openStream(dir);
    const complete = Promise.withResolvers<void>();
    const launch = nativeSession((argv, options): PipeChild => {
      const child = stream.start(argv, options);
      const { input } = child;
      if (input === undefined) {
        throw new Error("missing child input");
      }
      return {
        ...child,
        input: {
          async write(bytes: Uint8Array): Promise<void> {
            await input.write(bytes);
            await complete.promise;
            if (fails) {
              throw new Error("write failed");
            }
          },
          end: () => input.end(),
        },
      };
    }, stream);
    const child = launch.start(["/bin/cat"], { ...START, isStdoutRelayed: true });
    const reader = child.output?.[Symbol.asyncIterator]();
    const { token, owner: sender } = stream.actions.destination();
    const lookup = (id: string): ReturnType<typeof submitSocketAction> =>
      submitSocketAction(`${dir}/actions.sock`, { token, lookup: { sender, id } });
    try {
      const message = { type: "user", uuid: "mine", message: { role: "user", content: "hi" } };
      const frames = [
        { ...message, uuid: "sub", isSidechain: true },
        { ...message, uuid: "past", isReplay: true },
        message,
      ];
      const wire = frames.map((line) => `${JSON.stringify(line)}\n`).join("");
      const sending = child.input?.write(new TextEncoder().encode(wire));
      const echo = await reader?.next();
      expect(new TextDecoder().decode(echo?.value)).toBe(wire);
      expect(await lookup("mine")).toMatchObject({ outcome: "uncertain" });
      expect(await lookup("sub")).toEqual({ error: "missing" });
      expect(await lookup("past")).toEqual({ error: "missing" });
      complete.resolve();
      expect(await Promise.allSettled([sending])).toEqual([result]);
      expect(await lookup("mine")).toMatchObject({ outcome });
    } finally {
      complete.resolve();
      await child.input?.end();
      await reader?.next();
      await child.exited;
      await stream.close(0);
      rmSync(root, { recursive: true, force: true });
    }
  });
}

function settlements(stream: ReturnType<typeof openStream>): JsonObject[] {
  const facts = stream.journal.after(0).filter((frame) => frame.kind === "fact");
  return facts.filter((frame) => frame.fact === "promptSettled").map((frame) => frame.payload);
}

test("native answers settle only their own cards, once, before the child cancels them", async () => {
  const root = mkdtempSync(`${realpathSync("/tmp")}/cards-`);
  const stream = openStream(`${root}/stream`);
  const child = nativeSession(stream.start, stream).start(["/bin/cat"], { ...START, isStdoutRelayed: true });
  const reader = child.output?.[Symbol.asyncIterator]();
  const line = async (frame: object): Promise<void> => {
    const wire = ` ${JSON.stringify(frame)}\r\n`;
    await child.input?.write(new TextEncoder().encode(wire));
    const next = await reader?.next();
    expect(new TextDecoder().decode(next?.value)).toBe(wire);
  };
  function answer(id: string, call: string, behavior: string): Promise<void> {
    return line({
      type: "control_response",
      response: {
        subtype: "success",
        ...Object.fromEntries([["request_id", id]]),
        response: {
          ...Object.fromEntries([["toolUseID", call]]),
          behavior,
          updatedInput: { answers: { choice: "yes" } },
        },
      },
    });
  }
  function ask(id: string, tool: string): Promise<void> {
    return line({
      type: "control_request",
      ...Object.fromEntries([["request_id", id]]),
      request: {
        subtype: "can_use_tool",
        ...Object.fromEntries([
          ["tool_use_id", id],
          ["tool_name", tool],
        ]),
        input: {},
      },
    });
  }
  try {
    await ask("first", "AskUserQuestion");
    await ask("second", "Read");
    await answer("first", "second", "allow");
    expect(settlements(stream)).toEqual([]);
    await answer("first", "first", "allow");
    await answer("first", "first", "deny");
    await answer("second", "second", "deny");
    await line({ type: "control_cancel_request", ...Object.fromEntries([["request_id", "first"]]) });
    expect(settlements(stream)).toMatchObject([
      { native: "first", outcome: "answered" },
      { native: "second", outcome: "denied" },
    ]);
  } finally {
    await child.input?.end();
    await reader?.next();
    await child.exited;
    await stream.close(0);
    rmSync(root, { recursive: true, force: true });
  }
});
