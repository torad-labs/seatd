import { expect, test } from "bun:test";
import { cap } from "@seatd/program/capabilities";
import { on, program } from "@seatd/program/program";
import { compileProgram } from "@seatd/program/reactions";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { WAIT_FOR_CAPABILITY } from "@seatd/protocol/verb-channels";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { standIn } from "./_daemon-stand-in.ts";
import { launch } from "./program.service.ts";
import { pollDaemonStreamBatch, type StreamPollBatch } from "./stream-observer.adapter.ts";

const readOutcome = "Read";
const run = "inspection";
const timeoutMs = 10_000;
const first = cap.stream("primary", { source: "channels", events: ["ready"] });
const second = cap.stream("secondary", { source: "channels", events: ["finished"] });

function admit(store: WorkflowStore): void {
  const tool = cap.endpoint("checker", {
    kind: "pipe-tool",
    mode: "exclusive",
    endpoint: {
      template: {
        id: "checker",
        cwd: "/tmp",
        workspace: "isolated",
        argv: ["check"],
        adapter: "jsonl",
        io: "jsonl",
      },
      actions: ["read"],
      cleanupMs: timeoutMs,
      catalog: { adapter: "seatd:jsonl", revision: "1" },
    },
  });
  const caps = [tool, first, second];
  const requires = ["channels", second.id, first.id].map((producer, index) => ({
    id: `slot${index}`,
    producer,
    generation: 1,
    after: [],
  }));
  const plan = compileProgram(
    program({
      name: run,
      caps,
      initial: {},
      reducers: [],
      rules: [
        on({ id: "check", when: "program.started" }, ({ request }) => request("checker.read", {})),
        on({ id: "done", when: readOutcome }, ({ stop }) => stop("success")),
      ],
    }),
    {
      caps,
      requires,
      timeoutMs,
      action: "checker.read",
      contract: {
        scope: "observations",
        proof: "Read",
        limit: 1,
        effects: { "checker.read": { input: {}, outcomes: { [readOutcome]: {} } } },
      },
    },
  );
  reactions(store).admit({ ...launch({ plan, run, input: "sample" }, "reader"), version: 2 }, Date.now());
}

test(
  "stream names select their own channels; a shared transport cannot consume another port",
  async () => {
    using root = replayDirectory();
    const path = `${root.path}/events.sqlite`;
    const pending = new Set(["ready", "finished"]);
    using _edge = standIn(root.path, [WAIT_FOR_CAPABILITY], {
      undefined: ({ channel }: JsonObject) => {
        if (typeof channel !== "string") {
          return { ok: false, error: "BACKEND_DENIED", reason: "Not a channel" };
        }
        return { ok: true, result: { channel, signaled: pending.delete(channel) } };
      },
    });
    const limit = { deadline: Date.now() + timeoutMs, signal: new AbortController().signal };
    {
      using db = new WorkflowStore(path);
      admit(db);
      const store = new Endpoints(db);
      const journal = reactions(db);
      const batch = await pollDaemonStreamBatch(root.path, {
        run,
        capability: second,
        store,
        limit,
        shouldAutoSaveCursor: false,
      });
      expect(batch.observations).toMatchObject([{ kind: "event", eventKind: "finished" }]);
      expect(pending.has("ready")).toBe(true);
      const capture = { ...batch, journal, at: Date.now(), subject: "sample" };
      expect(store.commitStreamBatch(run, capture)).toBe(1);
      expect(store.commitStreamBatch(run, capture)).toBe(0);
      expect(journal.read(run).cut.frontier?.mailbox).toMatchObject([
        { fact: { producer: "secondary", version: 2, id: "slot1" } },
      ]);
    }
    using db = new WorkflowStore(path);
    const store = new Endpoints(db);
    expect(store.readStreamCursor(run, second.id)?.cursor).toBe(1);
    expect(store.readStreamCursor(run, first.id)).toBeUndefined();
    const unknown = cap.stream("unbound", { source: "other", events: ["ready"] });
    const gap = await pollDaemonStreamBatch(root.path, { run, capability: unknown, store, limit });
    expect(gap.observations).toMatchObject([{ kind: "gap", capId: "unbound" }]);
    expect(() =>
      store.commitStreamBatch(run, {
        ...gap,
        journal: reactions(db),
        at: Date.now(),
        subject: "sample",
      }),
    ).toThrow("declared stream");
    expect(store.readStreamCursor(run, "unbound")).toBeUndefined();
  },
  timeoutMs,
);

test(
  "a channel transfer interrupted before commit recovers as one gap before another receive",
  async () => {
    using root = replayDirectory();
    const path = `${root.path}/events.sqlite`;
    const pending = new Set(["finished"]);
    using _edge = standIn(root.path, [WAIT_FOR_CAPABILITY], {
      undefined: ({ channel }: JsonObject) => {
        if (typeof channel !== "string") {
          throw new Error("Expected a channel");
        }
        return { ok: true, result: { channel, signaled: pending.delete(channel) } };
      },
    });
    const options = {
      run,
      capability: second,
      limit: { deadline: Date.now() + timeoutMs, signal: new AbortController().signal },
      shouldAutoSaveCursor: false,
    };
    async function interruptedRead(): Promise<StreamPollBatch> {
      using db = new WorkflowStore(path);
      admit(db);
      return await pollDaemonStreamBatch(root.path, { ...options, store: new Endpoints(db) });
    }
    const late = await interruptedRead();
    expect(late.observations).toMatchObject([{ kind: "event", eventKind: "finished" }]);
    expect(pending.has("finished")).toBe(false);
    pending.add("finished");
    {
      using db = new WorkflowStore(path);
      const store = new Endpoints(db);
      const journal = reactions(db);
      const capture = { journal, at: Date.now(), subject: "sample" };
      expect(store.readStreamCursor(run, second.id)).toBeUndefined();
      const recovered = await pollDaemonStreamBatch(root.path, { ...options, store });
      expect(recovered.observations).toMatchObject([
        {
          kind: "gap",
          fromCursor: 0,
          toCursor: 1,
          reason: "Channel finished: delivery uncertain after interrupted waitFor",
        },
      ]);
      expect(pending.has("finished")).toBe(true);
      expect(store.commitStreamBatch(run, { ...capture, ...recovered })).toBe(1);
      expect(store.commitStreamBatch(run, { ...capture, ...late })).toBe(0);
    }
    using db = new WorkflowStore(path);
    const store = new Endpoints(db);
    expect(reactions(db).read(run).cut.frontier?.mailbox).toMatchObject([
      {
        fact: {
          producer: second.id,
          isPositive: false,
          reference: expect.stringContaining("delivery uncertain"),
        },
      },
    ]);
    expect(store.readStreamCursor(run, second.id)?.cursor).toBe(1);
    const next = await pollDaemonStreamBatch(root.path, { ...options, store });
    expect(next.observations).toMatchObject([{ kind: "event", eventKind: "finished", cursor: 2 }]);
  },
  timeoutMs,
);
