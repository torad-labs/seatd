// Finds tests that cannot catch a bug a person would meet (`scripts/worth-check.ts` runs it).
//
//   asserts-nothing   it checks no outcome, so it passes whatever the code does.
//   echo              every value it expects is one it handed over itself, and it hands over no other: a method took
//                     its parameters, or a stand-in's answer came back.
//   counts-calls      it expects a number of calls on its own stand-in, which no person can see.
//   no-entrance       it never enters the product the way the world does: a request, a socket, a process, a command
//                     line. It calls code directly, so it stays green when the parts no longer fit together.
//
// A test is judged with every helper it reaches. Data that crosses a real entrance and comes back the same is what an
// integration test is for, so `echo` and `counts-calls` hold only for a test with no entrance.

import { EXTENSION, type Source, sourceOf, type Unit } from "./test-source.ts";

type Fault = "asserts-nothing" | "echo" | "counts-calls" | "no-entrance";

interface Finding {
  readonly file: string;
  readonly line: number;
  /** What is found: a test's fault, or what a message does. */
  readonly kind: string;
  readonly said: string;
}

const TEST_SOURCE = /\.test\.ts$|(?:^|\/)_[^/]+\.ts$/u;

/** What `name` stands for in `file`: its own declaration, or the one it imports. */
function unitsNamed(sources: ReadonlyMap<string, Source>, file: string, name: string): readonly Unit[] {
  const source = sources.get(file.replace(EXTENSION, ""));
  const own = source?.units.filter((unit) => unit.name === name && !unit.isTest) ?? [];
  if (own.length > 0) {
    return own;
  }
  const from = source?.imports.get(name);
  return sources.get(from ?? "")?.units.filter((unit) => unit.name === name) ?? [];
}

/** The test, and every helper it reaches. */
function reach(judged: Unit, sources: ReadonlyMap<string, Source>): readonly Unit[] {
  const seen = new Set<Unit>([judged]);
  // A set gives what is added to it while it is walked.
  for (const unit of seen) {
    for (const name of unit.refs) {
      for (const next of unitsNamed(sources, unit.file, name)) {
        seen.add(next);
      }
    }
  }
  return [...seen];
}

function isEcho(judged: Unit, reached: readonly Unit[]): boolean {
  const own = reached.filter((unit) => unit.file === judged.file);
  const given = new Set(own.flatMap((unit) => [...unit.given]));
  const wanted = new Set(judged.expected.flatMap((values) => [...values]));
  // One value an assertion: several are an order or a choice the product made.
  return (
    judged.expected.length > 0 &&
    judged.expected.every((values) => values.size === 1 && [...values].every((value) => given.has(value))) &&
    [...judged.given].every((value) => wanted.has(value))
  );
}

function faultOf(judged: Unit, reached: readonly Unit[]): Fault | undefined {
  if (!reached.some((unit) => unit.isAsserting)) {
    return "asserts-nothing";
  }
  if (reached.some((unit) => unit.hasEntrance)) {
    return undefined;
  }
  if (isEcho(judged, reached)) {
    return "echo";
  }
  if (judged.isCountingCalls) {
    return "counts-calls";
  }
  return "no-entrance";
}

const isTestSource = (path: string): boolean => TEST_SOURCE.test(path);

/** Every test of `texts`, the test sources by their path from the root, that has a fault. */
function worthlessTests(texts: ReadonlyMap<string, string>): Finding[] {
  const sources = new Map(
    [...texts].map(([file, text]): [string, Source] => [file.replace(EXTENSION, ""), sourceOf(file, text)]),
  );
  return [...sources.values()]
    .flatMap((source) => source.units)
    .filter((unit) => unit.isTest)
    .flatMap((judged) => {
      const kind = faultOf(judged, reach(judged, sources));
      if (kind === undefined) {
        return [];
      }
      return [{ file: judged.file, line: judged.line, kind, said: judged.name }];
    });
}

export type { Finding };
export { isTestSource, worthlessTests };
