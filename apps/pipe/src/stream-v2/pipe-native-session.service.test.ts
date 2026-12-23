import { expect, test } from "bun:test";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { factBodyFromAdapterFact } from "@seatd/protocol/pipe-stream-v2-facts";
import type { PipeChild } from "../pipe/pipe-run.types.ts";
import { createDrainTrigger, readStreamWithDrain } from "../pipe/pipe-stream-drain.service.ts";
import { createMemoryPipeJournal } from "./pipe-journal.memory.ts";
import { type FactRecord, nativeSession } from "./pipe-native-session.service.ts";

const SECOND = 2;
const RESULT = JSON.stringify({
  type: "result",
  subtype: "success",
  uuid: "271fd683-d1cd-4f1a-aecf-c8526ab09319",
  result: "done",
});
const encoder = new TextEncoder();

function program(...lines: readonly string[]): PipeChild & { readonly written: string[] } {
  const written: string[] = [];
  return {
    pid: 1,
    exited: Promise.resolve({ code: 0, signal: undefined }),
    signal: (): void => undefined,
    written,
    input: {
      write: (bytes: Uint8Array): Promise<void> => {
        written.push(new TextDecoder().decode(bytes));
        return Promise.resolve();
      },
      end: (): Promise<void> => Promise.resolve(),
    },
    output: {
      async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
        for (const line of lines) {
          yield encoder.encode(`${line}\n`);
        }
        await Promise.resolve();
      },
    },
  };
}

async function textOf(child: PipeChild): Promise<string> {
  const chunks = await Array.fromAsync(child.output ?? []);
  return chunks.map((bytes) => new TextDecoder().decode(bytes)).join("");
}

function observed(
  children: PipeChild[],
  stream?: FactRecord,
): {
  start(): PipeChild;
  readonly told: AdapterFact[];
  generation(): number | undefined;
} {
  const { start, programFacts } = nativeSession((): PipeChild => {
    const next = children.shift();
    if (next === undefined) {
      throw new Error("no program left");
    }
    return next;
  }, stream);
  const told: AdapterFact[] = [];
  programFacts?.onFacts((facts) => told.push(...facts));
  return {
    start: (): PipeChild => start([], { cwd: "/", env: {} }),
    told,
    generation: (): number | undefined => programFacts?.generation,
  };
}

test("a launch with no journal is read all the same, and its bytes pass unchanged", async () => {
  const child = program(RESULT, "not json");
  const launch = observed([child]);
  const passed = launch.start();
  const asked = '{"type":"user","uuid":"m","message":{"role":"user","content":"hi"}}\n';
  await passed.input?.write(encoder.encode(asked));
  expect(await textOf(passed)).toBe(`${RESULT}\nnot json\n`);
  expect(child.written).toEqual([asked]);
  expect(launch.told.map((fact) => fact.name)).toEqual([
    "input",
    "input",
    "turnOpened",
    "turnEnded",
    "input",
  ]);
});

test("a replacement's copy of its predecessor's result ends nothing", async () => {
  const launch = observed([program(RESULT), program(RESULT)]);
  await textOf(launch.start());
  const before = launch.told.length;
  await textOf(launch.start());
  expect(launch.generation()).toBe(SECOND);
  expect(launch.told).toHaveLength(before);
});

test("cut stdout retires the open permission and turn without consuming the next child's result", async () => {
  const journal = createMemoryPipeJournal({ source: "native" });
  const late = Promise.withResolvers<Uint8Array>();
  const permission =
    '{"type":"control_request","request_id":"q","request":{"subtype":"can_use_tool","tool_name":"Read","input":{}}}';
  const held = {
    ...program(),
    output: {
      async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
        yield encoder.encode(`{"type":"assistant"}\n${permission}\n${RESULT}`);
        yield await late.promise;
      },
    },
  };
  const launch = observed([held, program(RESULT)], {
    publish: (...args: Parameters<FactRecord["publish"]>): boolean => journal.append(...args).ok,
    publishAdapterFacts: (facts: readonly AdapterFact[], meta?: { readonly child?: number }): boolean =>
      facts.every((fact) => journal.append(factBodyFromAdapterFact(fact), meta).ok),
  });
  const { output } = launch.start();
  if (output === undefined) {
    throw new Error("missing native stdout");
  }
  const drain = createDrainTrigger();
  await readStreamWithDrain(output, {
    drain,
    onChunk: () => {
      expect(journal.snapshotAt()).toMatchObject({
        turns: [{ id: "1:turn:1" }],
        prompts: [{ id: "1:prompt:1" }],
      });
      drain.trigger(0);
      return Promise.resolve();
    },
  });
  expect(journal.snapshotAt()).toMatchObject({ turns: [], prompts: [] });
  await textOf(launch.start());
  late.resolve(encoder.encode('\n{"type":"assistant"}\n'));
  expect(await Array.fromAsync(output)).toEqual([]);
  expect(launch.told).toMatchObject([
    { generation: 1, name: "turnOpened" },
    { generation: 1, name: "promptOpened" },
    { generation: 1, name: "promptSettled", payload: { outcome: "lost" } },
    { generation: 1, name: "turnEnded", payload: { status: "replaced", reply: null } },
    { generation: SECOND, name: "turnOpened" },
    { generation: SECOND, name: "turnEnded", payload: { status: "succeeded", reply: "done" } },
  ]);
});

test("facts the journal does not take are said to be missing once, and are still counted", async () => {
  const gaps: string[] = [];
  const stream: FactRecord = {
    publishAdapterFacts: (): boolean => false,
    publish: (frame: Parameters<FactRecord["publish"]>[0]): boolean => {
      gaps.push(JSON.stringify(frame));
      return true;
    },
  };
  const launch = observed([program('{"type":"assistant"}', RESULT)], stream);
  await textOf(launch.start());
  expect(gaps).toEqual([expect.stringContaining("adapter-stopped")]);
  expect(launch.told.map((fact) => fact.name)).toEqual(["turnOpened", "turnEnded"]);
});
