import { expect, test } from "bun:test";
import { accepts, refusal, requiredFieldViolations, without } from "./_verb-result-rows.ts";
import { readStatusResult } from "./verb-results-status.ts";

const fullStatus = {
  seat: "builder-a",
  process: { pid: 1234, hasExited: false, exitCode: null, signal: null },
  processSource: "process",
  screen: { hash: "9f2c" },
  screenSource: "screen",
  episode: { label: "ep-7", startedAt: 1_760_700_000_000 },
  episodeSource: "episode",
  declaration: { provider: "claude", workDir: "/home/m/x", model: null, effort: "high" },
  declarationSource: "declaration",
  lastAssistant: { text: "done with the parser", source: "transcript" },
};
const readStatus = {
  seat: "builder-a",
  process: { pid: 1234, hasExited: false, exitCode: undefined, signal: undefined },
  processSource: "process",
  screen: { hash: "9f2c" },
  screenSource: "screen",
  episode: { label: "ep-7", startedAt: 1_760_700_000_000 },
  episodeSource: "episode",
  declaration: { provider: "claude", workDir: "/home/m/x", model: undefined, effort: "high" },
  declarationSource: "declaration",
  lastAssistant: { text: "done with the parser", source: "transcript" },
};

test("an optional activity preserves the observation but rejects a malformed timestamp", () => {
  expect<unknown>(
    readStatusResult({
      ...fullStatus,
      activity: { state: "waiting", source: "profile", observedAt: 3000, lastOutputAt: null },
    }),
  ).toEqual(
    accepts({
      ...readStatus,
      activity: { state: "waiting", source: "profile", observedAt: 3000, lastOutputAt: undefined },
    }),
  );
  expect<unknown>(
    readStatusResult({
      ...fullStatus,
      activity: { state: "working", source: "output", observedAt: "now", lastOutputAt: null },
    }),
  ).toEqual(refusal("reply has no observedAt"));
  expect<unknown>(
    readStatusResult({
      ...fullStatus,
      activity: {
        state: "working",
        source: "process",
        observedAt: 7500,
        lastOutputAt: 3000,
        silenceMs: 4500,
      },
      lastOutputAt: 3000,
      silenceMs: 4500,
    }),
  ).toEqual(
    accepts({
      ...readStatus,
      activity: {
        state: "working",
        source: "process",
        observedAt: 7500,
        lastOutputAt: 3000,
        silenceMs: 4500,
      },
      lastOutputAt: 3000,
      silenceMs: 4500,
    }),
  );
  expect<unknown>(
    readStatusResult({
      ...fullStatus,
      activity: {
        state: "working",
        source: "process",
        observedAt: 7500,
        lastOutputAt: 3000,
        silenceMs: "4500",
      },
    }),
  ).toEqual(refusal("reply activity has invalid silenceMs"));
});

test("a newer status keeps its sections and times while unfamiliar sources and states read as unknown", () => {
  const activity = { state: "paused", source: "remote", observedAt: 3000, lastOutputAt: 2000 };
  expect<unknown>(
    readStatusResult({
      ...fullStatus,
      activity,
      processSource: "none",
      screenSource: "tmux",
      episodeSource: "ledger",
      declarationSource: "remote",
      lastAssistant: { text: "x", source: "memory", confidence: 0.4 },
      process: { ...fullStatus.process, cpuMillis: 12 },
      addedLater: { anything: ["at", "all"] },
    }),
  ).toEqual(
    accepts({
      ...readStatus,
      activity: { ...activity, source: "unknown", state: "unknown" },
      processSource: "unknown",
      screenSource: "unknown",
      episodeSource: "unknown",
      declarationSource: "unknown",
      lastAssistant: { text: "x", source: "unknown" },
    }),
  );
});

test("an absent section still requires its source and distinguishes a damaged declaration from none", () => {
  expect<unknown>(
    readStatusResult({
      ...fullStatus,
      screen: null,
      screenSource: "none",
      episode: null,
      episodeSource: "none",
      declaration: null,
      declarationSource: "none",
      lastAssistant: { text: "No status available for builder-a.", source: "none" },
    }),
  ).toEqual(
    accepts({
      ...readStatus,
      screen: undefined,
      screenSource: "none",
      episode: undefined,
      episodeSource: "none",
      declaration: undefined,
      declarationSource: "none",
      lastAssistant: { text: "No status available for builder-a.", source: "none" },
    }),
  );
  expect<unknown>(
    readStatusResult({ ...fullStatus, declaration: null, declarationSource: "damaged" }),
  ).toEqual(accepts({ ...readStatus, declaration: undefined, declarationSource: "damaged" }));
  expect<unknown>(readStatusResult(without({ ...fullStatus, screen: null }, "screenSource"))).toEqual(
    refusal("reply has no valid screenSource"),
  );
});

test("an exited process retains its model but does not accept a numeric signal", () => {
  expect<unknown>(
    readStatusResult({
      ...fullStatus,
      process: { pid: 1234, hasExited: true, exitCode: 137, signal: "SIGKILL" },
      declaration: { provider: "local", workDir: "/home/m/x", model: "m1", effort: "low" },
      episode: { label: null, startedAt: 5 },
    }),
  ).toEqual(
    accepts({
      ...readStatus,
      process: { pid: 1234, hasExited: true, exitCode: 137, signal: "SIGKILL" },
      declaration: { provider: "local", workDir: "/home/m/x", model: "m1", effort: "low" },
      episode: { label: undefined, startedAt: 5 },
    }),
  );
  expect<unknown>(
    readStatusResult({ ...fullStatus, process: { ...fullStatus.process, hasExited: true, signal: 9 } }),
  ).toEqual(refusal("reply has no signal"));
});

test("a status needs all sections, valid sources and complete fields even where null is permitted", () => {
  const enumerated = ["processSource", "screenSource", "episodeSource", "declarationSource"];
  expect(requiredFieldViolations(readStatusResult, fullStatus, { enumerated })).toEqual([]);
  for (const key of enumerated) {
    expect<unknown>(readStatusResult({ ...fullStatus, [key]: null }), key).toEqual(
      refusal(`reply has no valid ${key}`),
    );
  }
  expect<unknown>(
    readStatusResult({ ...fullStatus, lastAssistant: { text: "x", source: ["memory"] } }),
  ).toEqual(refusal("reply has no valid source"));
  for (const section of ["process", "screen", "episode", "declaration", "lastAssistant"] as const) {
    expect<unknown>(readStatusResult({ ...fullStatus, [section]: "invalid" }), section).toEqual(
      refusal(`reply ${section} is not an object`),
    );
    expect(
      requiredFieldViolations(
        (fields) => readStatusResult({ ...fullStatus, [section]: fields }),
        fullStatus[section],
        { enumerated: ["source"] },
      ),
      section,
    ).toEqual([]);
  }
  for (const key of ["process", "lastAssistant"]) {
    expect<unknown>(readStatusResult({ ...fullStatus, [key]: null }), key).toEqual(
      refusal(`reply has no ${key}`),
    );
  }
});

test("only true signals incomplete output and a malformed marker fails the read", () => {
  const screen = { hash: "9f2c", isIncomplete: true };
  expect<unknown>(readStatusResult({ ...fullStatus, screen })).toEqual(accepts({ ...readStatus, screen }));
  expect<unknown>(readStatusResult({ ...fullStatus, screen: { ...screen, isIncomplete: false } })).toEqual(
    accepts(readStatus),
  );
  expect<unknown>(readStatusResult({ ...fullStatus, screen: { ...screen, isIncomplete: "true" } })).toEqual(
    refusal("isIncomplete must be a boolean"),
  );
});
