import { afterAll, expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
} from "../acp/_acp-fake.ts";
import { endOwned, own } from "../acp/_acp-owned-processes.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { AcpAnswer, JsonRecord, TranscriptStore } from "../acp/acp.types.ts";
import { createTranscriptStore } from "../acp/acp-files.adapter.ts";
import { isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import { runAcpSession } from "../acp/acp-session.service.ts";
import { createSessionRecordStore } from "../acp/acp-session-record.adapter.ts";
import { ownedRecord } from "../codex/codex-process-io.adapter.ts";
import { runCodexSession } from "../codex/codex-session.service.ts";

// Ends the sessions a test the runner gave up on left, which its own `finally` never reached.
afterAll(endOwned);

type Harness = "agy" | "codex";

interface Running {
  readonly input: ReturnType<typeof createLineStream>;
  readonly emitted: JsonRecord[];
  readonly path: string;
  readonly codexExited: Promise<string>;
  finishTurn(): void;
  close(): Promise<void>;
}

function agentWithHeldTurn(finishTurn: Promise<void>): ReturnType<typeof createFakeAgy> {
  return createFakeAgy(async (method, _params, self): Promise<AcpAnswer> => {
    if (method === "session/new" || method === "session/load" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "thread/start" || method === "thread/resume") {
      return { kind: "result", result: { thread: { id: "record-thread" } } };
    }
    if (method === "session/prompt" || method === "turn/start") {
      await finishTurn;
      if (method === "turn/start") {
        self.emit({
          jsonrpc: "2.0",
          method: "turn/completed",
          params: { turn: { id: "turn-one", status: "completed" } },
        });
        return { kind: "result", result: { turn: { id: "turn-one" } } };
      }
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

function transcriptAt(root: string, id: string): TranscriptStore {
  return createTranscriptStore(`${root}/${id}.jsonl`, {
    roots: {
      agyState: {
        readTranscript: () => Promise.resolve(undefined),
        readFullTranscriptTail: () => Promise.resolve(undefined),
      },
      backupRoot: undefined,
    },
    sessionsDir: undefined,
    log: () => undefined,
  });
}

function started(harness: Harness, root: string, resume?: string): Running {
  const finishTurn = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<string>();
  const agent = agentWithHeldTurn(finishTurn.promise);
  const argv: string[] = [];
  if (resume !== undefined) {
    argv.push("--resume", resume);
  }
  const world = createSessionHarness({ agy: agent, argv });
  const path = `${root}/${harness}.json`;
  const record = createSessionRecordStore({
    path,
    cwd: root,
    version: "fixture",
    hostSessionId: undefined,
    canNamePeerSocket: false,
  });
  const input = createLineStream();
  const deps = { ...world.deps, openTranscript: (id: string): TranscriptStore => transcriptAt(root, id) };
  let running: Promise<void>;
  if (harness === "codex") {
    running = runCodexSession(
      {
        ...deps,
        openSessionRecord: () => ownedRecord(record),
        startCodex: () =>
          Promise.resolve({
            connection: {
              ...agent.connection,
              close: (): void => {
                agent.connection.close();
                exited.resolve("exited");
              },
            },
            reason: "",
          }),
      },
      input.iterable,
    );
  } else {
    running = runAcpSession({ ...deps, openSessionRecord: () => record }, input.iterable);
  }
  // Owned as it starts: a test the runner gives up on still has its held turn released and its input ended, so the
  // session unwinds instead of running on into the next test.
  own(() => {
    finishTurn.resolve();
    input.end();
  });
  return {
    input,
    emitted: world.emitted,
    path,
    codexExited: exited.promise,
    finishTurn: finishTurn.resolve,
    close: async (): Promise<void> => {
      finishTurn.resolve();
      input.end();
      await running;
    },
  };
}

async function control(
  session: Running,
  id: string,
  request: Parameters<typeof controlLine>[1],
): Promise<void> {
  session.input.push(controlLine(id, request));
  await waitUntil(() => findControlReply(session.emitted, id) !== undefined);
  if (stringField(recordField(findControlReply(session.emitted, id), "response"), "subtype") !== "success") {
    throw new Error(`Desktop control failed: ${id}`);
  }
}

async function recordOf(session: Running): Promise<JsonRecord> {
  const value: unknown = await Bun.file(session.path).json();
  if (!isJsonRecord(value)) {
    throw new Error("expected a live session record");
  }
  return value;
}

test.each(["agy", "codex"] as const)(
  "%s writes pre-open and live titles, and the other translator restores the last one",
  async (harness) => {
    const root = `/tmp/seatd-title-bridge-${crypto.randomUUID()}`;
    const session = started(harness, root);
    try {
      await control(session, "rename-pre", { subtype: "rename_session", title: "Before open" });
      expect(await recordOf(session)).toMatchObject({ name: "Before open", nameSource: "user" });
      expect(session.emitted.some((line) => line.subtype === "init")).toBe(false);
      await control(session, "init", { subtype: "initialize" });
      const opened = await recordOf(session);
      expect(opened).toMatchObject({ name: "Before open", nameSource: "user" });
      const sessionId = stringField(opened, "sessionId");
      if (sessionId === undefined) {
        throw new Error("expected a resumable Desktop session id");
      }
      expect(await Bun.file(`${root}/${sessionId}.jsonl`).text()).toContain('"customTitle":"Before open"');

      await control(session, "rename-live", { subtype: "rename_session", title: "After open" });
      const named: JsonRecord = await recordOf(session);
      expect(named).toMatchObject({ name: "After open", nameSource: "user", nameSince: expect.any(Number) });
      session.input.push({
        type: "user",
        uuid: "title-test-turn",
        message: { role: "user", content: "Run a turn" },
      });
      await waitUntil(async () => (await recordOf(session)).status === "busy", "the busy record");
      expect(await recordOf(session)).toMatchObject({
        status: "busy",
        name: "After open",
        nameSince: named.nameSince,
      });
      session.finishTurn();
      await waitUntil(async () => (await recordOf(session)).status === "idle", "the idle record");
      expect(await recordOf(session)).toMatchObject({ name: "After open", nameSince: named.nameSince });
      await session.close();

      let other: Harness = "codex";
      if (harness === "codex") {
        other = "agy";
      }
      const resumed = started(other, root, sessionId);
      try {
        await control(resumed, "resume", { subtype: "initialize" });
        expect(await recordOf(resumed)).toMatchObject({
          name: "After open",
          nameSource: "user",
          nameSince: named.nameSince,
        });
      } finally {
        await resumed.close();
      }
    } finally {
      await session.close();
      await Bun.$`rm -rf ${root}`.quiet();
    }
  },
);

test("Codex closes the app-server when a pre-open title cannot move to the canonical transcript", async () => {
  const root = `/tmp/seatd-title-bridge-${crypto.randomUUID()}`;
  const session = started("codex", root);
  try {
    await control(session, "rename-pre", { subtype: "rename_session", title: "Before open" });
    await Bun.$`mkdir ${root}/record-thread.jsonl`.quiet();
    session.input.push(controlLine("init", { subtype: "initialize" }));
    await waitUntil(() => findControlReply(session.emitted, "init") !== undefined);
    expect(findControlReply(session.emitted, "init")).toMatchObject({ response: { subtype: "error" } });
    expect(await Promise.race([session.codexExited, Promise.resolve("open")])).toBe("exited");
    expect(await recordOf(session)).toHaveProperty("name", "Before open");
  } finally {
    await session.close();
    await Bun.$`rm -rf ${root}`.quiet();
  }
});
