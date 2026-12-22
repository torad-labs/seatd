import { expect, test } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import {
  MANAGED_CAPABILITY,
  MANAGED_LAUNCH_GROUP_CAPABILITY,
  MANAGED_UNKNOWN_LAUNCH,
} from "@seatd/protocol/managed-pipes";
import { SEAT_GROUPS_CAPABILITY } from "@seatd/protocol/seat-placement";
import type { WorkflowNode } from "@seatd/workflow/plan";
import { publish, replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { planOf, WAIT } from "./_fixtures.ts";
import { advance, resolveCase } from "./advance.machine.ts";
import { Coordinator } from "./coordinator.service.ts";
import { newRun, stopRun } from "./graph.machine.ts";
import type { Graph } from "./graph.types.ts";
import { migrate } from "./migration.policy.ts";

const LIMIT_MS = 30_000;
const PASSES = 4;
const TOKEN_LENGTH = 64;
const RUN = "placed";
const GROUP = "batch";
const OLDER: readonly string[] = [...new Set(Object.values(MANAGED_CAPABILITY)), SEAT_GROUPS_CAPABILITY];
const CURRENT: readonly string[] = [...OLDER, MANAGED_LAUNCH_GROUP_CAPABILITY];

/** What the stand-in says to a launch; undefined hangs up, so the reply is lost. */
type OnLaunch = (args: JsonObject) => JsonValue | undefined;

function send(socket: Bun.Socket<FrameDecoder>, payload: JsonValue): void {
  const frame = encodeFrame(payload);
  if (!frame.ok || socket.write(frame.value) !== frame.value.length) {
    throw new Error("the stand-in could not answer");
  }
}

/** A daemon's socket: it reserves and releases, knows no launch by its key, and answers one as the test says. */
function standIn(
  root: string,
  capabilities: readonly string[],
  onLaunch: OnLaunch,
): Disposable & { readonly asked: JsonObject[] } {
  const asked: JsonObject[] = [];
  const answers: Readonly<Record<string, OnLaunch>> = {
    reserve: ({ bundle = "", ids = [] }: JsonObject) => ({
      ok: true,
      result: { bundle, ids, released: false },
    }),
    release: ({ bundle = "" }: JsonObject) => ({
      ok: true,
      result: { bundle, ids: ["any"], released: true },
    }),
    inspect: () => ({ ok: false, error: "BACKEND_DENIED", reason: MANAGED_UNKNOWN_LAUNCH }),
    launch: onLaunch,
  };
  publish(`${root}/host.token`, "a".repeat(TOKEN_LENGTH));
  const listener = Bun.listen<FrameDecoder>({
    unix: `${root}/seatd.sock`,
    socket: {
      open(socket: Bun.Socket<FrameDecoder>): void {
        socket.data = new FrameDecoder();
      },
      data(socket: Bun.Socket<FrameDecoder>, bytes: Uint8Array): void {
        for (const frame of socket.data.push(bytes).frames) {
          if (frame.kind !== "payload" || !isJsonObjectValue(frame.payload)) {
            throw new Error("the coordinator sent no request");
          }
          const { args } = frame.payload;
          if (isJsonObjectValue(args)) {
            asked.push(args);
            const reply = answers[String(args.op)]?.(args);
            if (reply === undefined) {
              socket.terminate();
            } else {
              send(socket, reply);
            }
          } else {
            const hello = { authenticated: true, protocolVersion: 1, writeEnc: ["latin1", "base64"] };
            send(socket, { ok: true, result: { ...hello, capabilities } });
          }
        }
      },
    },
  });
  return {
    asked,
    [Symbol.dispose](): void {
      listener.stop(true);
    },
  };
}

const BUILD = {
  ...WAIT,
  kind: "agent",
  session: "worker",
  prompt: "build",
  deadlineMs: LIMIT_MS,
  edges: [{ outcome: "accepted", target: "done" }],
} as const;

/** A stored run. Without a group its plan is one stored before plans could name one. */
function stored(root: string, group: string | undefined, nodes: Record<string, WorkflowNode> = {}): void {
  const plan = planOf({ work: BUILD, ...nodes });
  const at = Date.now();
  const run = newRun({ ...plan, ...(group !== undefined && { group }) }, { id: RUN, at });
  advance(run, at);
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  store.create(run);
}

/** One pass of a coordinator that starts from what is stored and stops after it. */
async function pass(root: string): Promise<{ readonly run: Graph; readonly fault: string | undefined }> {
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const coordinator = new Coordinator(store, root);
  coordinator.tick();
  await Promise.all(coordinator.tasks);
  await coordinator.stop();
  return { run: store.read(RUN), fault: coordinator.faults.get(RUN) };
}

async function passes(root: string, left = PASSES): Promise<Graph> {
  const { run } = await pass(root);
  if (left === 1) {
    return run;
  }
  return await passes(root, left - 1);
}

const ops = (asked: readonly JsonObject[]): readonly unknown[] => asked.map(({ op }) => op);

test.each([GROUP, undefined])(
  "a launch whose reply was lost is asked for again just as it was, with the group %p",
  async (group) => {
    using dir = replayDirectory();
    stored(dir.path, group);
    using daemon = standIn(dir.path, CURRENT, () => undefined);
    await pass(dir.path);
    await pass(dir.path);
    const launches = daemon.asked.filter(({ op }) => op === "launch");
    expect(launches).toHaveLength(2);
    expect(launches[1]).toStrictEqual(launches[0]);
    expect(launches[0]?.group).toBe(group);
    expect(Object.hasOwn(launches[0] ?? {}, "group")).toBe(group !== undefined);
  },
);

test("a daemon that reads no group on a launch ends the run with that reason, and is asked for no session", async () => {
  using dir = replayDirectory();
  stored(dir.path, GROUP);
  using daemon = standIn(dir.path, OLDER, () => undefined);
  const run = await passes(dir.path);
  expect(run).toMatchObject({
    status: "abort",
    reason: `no session can start in group "${GROUP}": daemon does not advertise ${MANAGED_LAUNCH_GROUP_CAPABILITY}`,
    effects: [{ cleanup: "settled" }],
  });
  // Its reservation is given back, and nothing more is asked for the run.
  expect(ops(daemon.asked)).toEqual(["reserve", "inspect", "release"]);
});

test("the same daemon still takes a run that names no group", async () => {
  using dir = replayDirectory();
  stored(dir.path, undefined);
  using daemon = standIn(dir.path, OLDER, () => undefined);
  const { run } = await pass(dir.path);
  expect(run.status).toBe("running");
  expect(ops(daemon.asked)).toEqual(["reserve", "launch"]);
});

test("a name the daemon says is no group's ends the run with the daemon's words", async () => {
  using dir = replayDirectory();
  stored(dir.path, "Batch");
  const reason = 'group "Batch" is not lower-case letters';
  using daemon = standIn(dir.path, CURRENT, () => ({ ok: false, error: "MALFORMED", reason }));
  const run = await passes(dir.path);
  expect(run).toMatchObject({ status: "abort", reason: `no session can start in group "Batch": ${reason}` });
  expect(ops(daemon.asked).filter((op) => op === "launch")).toHaveLength(1);
});

test("a refusal that may pass is asked again, and the run goes on", async () => {
  using dir = replayDirectory();
  stored(dir.path, GROUP);
  const refusal = { ok: false, error: "BACKEND_DENIED", reason: "managed seat or session unavailable" };
  using daemon = standIn(dir.path, CURRENT, () => refusal);
  const first = await pass(dir.path);
  expect(first).toMatchObject({ run: { status: "running" }, fault: refusal.reason });
  await pass(dir.path);
  expect(ops(daemon.asked).filter((op) => op === "launch")).toHaveLength(2);
});

test("a run cancelled while its launch was being refused stays cancelled", async () => {
  using dir = replayDirectory();
  stored(dir.path, GROUP);
  using _daemon = standIn(dir.path, CURRENT, () => {
    using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
    store.update(RUN, (run) => stopRun(run, { status: "cancelled", reason: "cancelled by host" }));
    return { ok: false, error: "MALFORMED", reason: "invalid managed pipe request" };
  });
  expect(await passes(dir.path)).toMatchObject({ status: "cancelled", reason: "cancelled by host" });
});

test("a run moved to a plan with another group starts its next session in that one", async () => {
  using dir = replayDirectory();
  const edges = [{ outcome: "accepted", target: "build" }];
  const work = { ...WAIT, kind: "human", role: "lead", protects: [], deadlineMs: LIMIT_MS, edges } as const;
  stored(dir.path, GROUP, { work, build: BUILD });
  {
    using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
    store.update(RUN, (run) => {
      const at = Date.now();
      migrate(run, { ...run.plan, group: "other" }, { at, digest: run.digest });
      const result = { outcome: "accepted", output: {} };
      resolveCase(run, run.cases[0]?.id ?? "", { actor: { kind: "host" }, result, at });
    });
  }
  using daemon = standIn(dir.path, CURRENT, () => undefined);
  await pass(dir.path);
  expect(daemon.asked.find(({ op }) => op === "launch")?.group).toBe("other");
});
