import { expect, test } from "bun:test";
import { AdapterPeer } from "./adapter-peer.service.ts";
import type {
  ActionOutcome,
  AdapterAction,
  AdapterDefinition,
  ProgramReader,
  ProgramRun,
} from "./pipe-adapter.types.ts";

const TESTS: AdapterDefinition = {
  catalog: {
    adapter: "tests",
    revision: "1",
    interfaces: ["progress@1"],
    evidenceKinds: ["protocol", "process"],
    facts: { progress: { type: "object", required: ["metric", "value"] } },
    actions: { run: { type: "object" }, stop: { type: "object" } },
  },
  open(run: ProgramRun): ProgramReader {
    let passed = 0;
    return {
      line(line: string): void {
        passed = Number(line.split(" ")[0]);
        if (line.endsWith("retry")) {
          run.write({ retry: passed });
          run.fact("progress", { metric: "retry", value: passed });
          throw new Error("no more of this line can be read");
        }
        run.fact("progress", { metric: "pass", value: passed }, { evidence: "process" });
      },
      act(action: AdapterAction): ActionOutcome | undefined {
        run.write(action.payload);
        if (action.name === "stop") {
          return { outcome: "refused", reason: "it cannot be stopped" };
        }
      },
      retire(): void {
        run.fact("progress", { metric: "step", value: passed });
      },
    };
  },
};

function peerOf(notes: string[] = []): AdapterPeer {
  return new AdapterPeer(TESTS, (words) => notes.push(words));
}

test("lines are whole whatever the chunks, and a line it cannot read costs only itself", async () => {
  const notes: string[] = [];
  const peer = peerOf(notes);
  await peer.answer({ sequence: 1, generation: 1, kind: "initialize" });
  const split = await peer.answer({
    sequence: 2,
    generation: 1,
    kind: "output",
    chunk: "4 pa",
    isFinal: false,
  });
  expect(split).toEqual({ sequence: 2, facts: [], input: [], outcome: "accepted" });
  const rest = await peer.answer({
    sequence: 3,
    generation: 1,
    kind: "output",
    chunk: "ss\r\nnoise\n5 pass",
    isFinal: false,
  });
  expect(rest.facts).toMatchObject([
    { id: "1.1", generation: 1, revision: "1", evidence: "process", payload: { metric: "pass", value: 4 } },
  ]);
  expect(notes).toHaveLength(1);
  const last = await peer.answer({ sequence: 4, generation: 1, kind: "output", chunk: "", isFinal: true });
  expect(last.facts.map((fact) => fact.payload)).toEqual([
    { metric: "pass", value: 5 },
    { metric: "step", value: 5 },
  ]);
});

test("a line that is given up on neither says nor writes what it had begun to", async () => {
  const notes: string[] = [];
  const peer = peerOf(notes);
  await peer.answer({ sequence: 1, generation: 1, kind: "initialize" });
  const read = await peer.answer({
    sequence: 2,
    generation: 1,
    kind: "output",
    chunk: "1 pass\n2 retry\n3 pass\n",
    isFinal: false,
  });
  expect(read).toMatchObject({ input: [], facts: [{ payload: { value: 1 } }, { payload: { value: 3 } }] });
  expect(read.facts).toHaveLength(2);
  expect(notes).toHaveLength(1);
});

test("a replaced program's last facts come first, once, and it is asked nothing more", async () => {
  const peer = peerOf();
  await peer.answer({ sequence: 1, generation: 1, kind: "initialize" });
  await peer.answer({ sequence: 2, generation: 1, kind: "output", chunk: "2 pass\n", isFinal: false });
  const replaced = await peer.answer({ sequence: 3, generation: 2, kind: "replace" });
  expect(replaced.facts).toMatchObject([{ generation: 1, payload: { metric: "step", value: 2 } }]);
  await expect(
    peer.answer({ sequence: 4, generation: 1, kind: "output", chunk: "3 pass\n" }),
  ).rejects.toThrow("not running");
});

test("an action is written as one line, and a refused one is not written at all", async () => {
  const peer = peerOf();
  await peer.answer({ sequence: 1, generation: 1, kind: "initialize" });
  const action = { id: "a", actor: "me", name: "run", payload: { suite: "unit" } };
  expect(await peer.answer({ sequence: 2, generation: 1, kind: "action", action })).toEqual({
    sequence: 2,
    facts: [],
    input: ['{"suite":"unit"}\n'],
    outcome: "accepted",
  });
  const stop = await peer.answer({
    sequence: 3,
    generation: 1,
    kind: "action",
    action: { ...action, name: "stop" },
  });
  expect(stop).toMatchObject({ input: [], outcome: "refused", reason: "it cannot be stopped" });
});

test("a catalog seatd would refuse is refused before the program starts", () => {
  const catalog = { ...TESTS.catalog, revision: "" };
  expect(() => new AdapterPeer({ ...TESTS, catalog }, () => undefined)).toThrow("catalog");
});
