import { expect, test } from "bun:test";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { running } from "../../run/_fixtures.ts";
import { fence, settle } from "../../run/advance.machine.ts";
import type { Graph } from "../../run/graph.types.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

const frame: PipeStreamV2Frame = {
  v: 2,
  source: "pipe",
  child: 1,
  seq: 1,
  at: 1,
  kind: "output",
  descriptor: "stdout",
  text: "proof",
};

test("reopen after each commit preserves the fence, contiguous ingress and exactly one acceptance", () => {
  const dir = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-wf.XXXXXX"]).stdout.toString().trim();
  const path = `${dir}/workflows.sqlite`;
  const run = running("reopen");
  const [effect] = run.effects;
  if (effect === undefined || dir === "") {
    throw new Error("missing workflow fixture");
  }
  try {
    {
      using store = new WorkflowStore(path);
      store.create(run);
      store.update(run.id, (current) => {
        fence(current, effect.id);
      });
    }
    {
      using store = new WorkflowStore(path);
      expect(() =>
        store.update(run.id, (current) => {
          fence(current, effect.id);
        }),
      ).toThrow("fenced");
      const crash = (): never => {
        throw new Error("lost before acceptance");
      };
      expect(() => store.ingest(run.id, frame, { offset: 1, apply: crash })).toThrow("lost");
      expect(store.cursor(run.id, frame.source).seq).toBe(0);
      const apply = (current: Graph): void => {
        const pending = current.effects.at(0);
        if (pending === undefined) {
          throw new Error("missing recovered effect");
        }
        settle(current, pending, {
          at: 2,
          evidence: "pipe:1",
          result: { outcome: "accepted", output: { value: "ok" } },
        });
      };
      expect(store.ingest(run.id, frame, { offset: 1, apply })).toBe(true);
    }
    using reopened = new WorkflowStore(path);
    const replay = {
      offset: 1,
      apply: (): never => {
        throw new Error("duplicate application");
      },
    };
    expect(reopened.ingest(run.id, frame, replay)).toBe(false);
    expect(() => reopened.ingest(run.id, { ...frame, text: "other" }, replay)).toThrow("conflicting");
    expect(() => reopened.ingest(run.id, { ...frame, seq: 4 }, replay)).toThrow("non-contiguous");
    expect(reopened.read(run.id).accepted).toHaveLength(1);
    expect(reopened.read(run.id).status).toBe("end");
  } finally {
    Bun.spawnSync(["rm", "-rf", "--", dir]);
  }
});
