import { expect, test } from "bun:test";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import type { PipeChild } from "../pipe/pipe-run.types.ts";
import { type FactRecord, observeDesktop } from "./pipe-desktop-observer.service.ts";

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
  const { start, programFacts } = observeDesktop((): PipeChild => {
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

test("facts the journal does not take are said to be missing once, and are still counted", async () => {
  const gaps: string[] = [];
  const stream: FactRecord = {
    actions: { owner: "launcher" },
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
