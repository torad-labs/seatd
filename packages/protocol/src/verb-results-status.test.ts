import { describe } from "bun:test";
import { accepts, type Row, refusal, runRows, without } from "./_verb-result-rows.ts";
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

const statusRows: readonly Row[] = [
  {
    name: "activity status is additive and carries the time and source of the observation",
    result: {
      ...fullStatus,
      activity: { state: "waiting", source: "profile", observedAt: 3000, lastOutputAt: null },
    },
    expected: accepts({
      ...readStatus,
      activity: { state: "waiting", source: "profile", observedAt: 3000, lastOutputAt: undefined },
    }),
  },
  {
    name: "future activity states and sources read as unknown without losing the status",
    result: {
      ...fullStatus,
      activity: { state: "paused", source: "remote", observedAt: 3000, lastOutputAt: 2000 },
    },
    expected: accepts({
      ...readStatus,
      activity: { state: "unknown", source: "unknown", observedAt: 3000, lastOutputAt: 2000 },
    }),
  },
  {
    name: "a malformed activity observation is refused",
    result: {
      ...fullStatus,
      activity: { state: "working", source: "output", observedAt: "now", lastOutputAt: null },
    },
    expected: refusal("reply has no observedAt"),
  },
  {
    name: "the document's own example reads, nulls and all",
    result: fullStatus,
    expected: accepts(readStatus),
  },
  {
    name: "a seat with no screen, no labeled episode and no declaration names each as none",
    result: {
      ...fullStatus,
      screen: null,
      screenSource: "none",
      episode: null,
      episodeSource: "none",
      declaration: null,
      declarationSource: "none",
      lastAssistant: { text: "No status available for builder-a.", source: "none" },
    },
    expected: accepts({
      ...readStatus,
      screen: undefined,
      screenSource: "none",
      episode: undefined,
      episodeSource: "none",
      declaration: undefined,
      declarationSource: "none",
      lastAssistant: { text: "No status available for builder-a.", source: "none" },
    }),
  },
  ...(["screen", "episode", "declaration"] as const).map((section) => ({
    name: `a reply with no ${section} section at all, which the daemon always sends, if only as null`,
    result: without(fullStatus, section),
    expected: refusal(`reply has no ${section}`),
  })),
  {
    name: "a screen output never reached carries isIncomplete, which a whole screen leaves out",
    result: { ...fullStatus, screen: { hash: "9f2c", isIncomplete: true } },
    expected: accepts({ ...readStatus, screen: { hash: "9f2c", isIncomplete: true } }),
  },
  {
    name: "an isIncomplete that is false reads as a whole screen",
    result: { ...fullStatus, screen: { hash: "9f2c", isIncomplete: false } },
    expected: accepts(readStatus),
  },
  {
    name: "an isIncomplete that is not a boolean is refused, never read as a whole screen",
    result: { ...fullStatus, screen: { hash: "9f2c", isIncomplete: "true" } },
    expected: refusal("isIncomplete must be a boolean"),
  },
  {
    name: "a declaration the daemon holds but cannot read is a null section whose source says damaged",
    result: { ...fullStatus, declaration: null, declarationSource: "damaged" },
    expected: accepts({ ...readStatus, declaration: undefined, declarationSource: "damaged" }),
  },
  {
    name: "a declaration source this build does not know reads as unknown",
    result: { ...fullStatus, declarationSource: "corrupt" },
    expected: accepts({ ...readStatus, declarationSource: "unknown" }),
  },
  {
    name: "an exited process carries its code and signal",
    result: { ...fullStatus, process: { pid: 1234, hasExited: true, exitCode: 137, signal: "SIGKILL" } },
    expected: accepts({
      ...readStatus,
      process: { pid: 1234, hasExited: true, exitCode: 137, signal: "SIGKILL" },
    }),
  },
  {
    name: "a declared model is carried",
    result: {
      ...fullStatus,
      declaration: { provider: "local", workDir: "/home/m/x", model: "m1", effort: "low" },
    },
    expected: accepts({
      ...readStatus,
      declaration: { provider: "local", workDir: "/home/m/x", model: "m1", effort: "low" },
    }),
  },
  {
    name: "the assistant text falls back to the screen when the transcript has none",
    result: { ...fullStatus, lastAssistant: { text: "$ ls", source: "screen" } },
    expected: accepts({ ...readStatus, lastAssistant: { text: "$ ls", source: "screen" } }),
  },
  {
    name: "an operational episode has no label",
    result: { ...fullStatus, episode: { label: null, startedAt: 5 } },
    expected: accepts({ ...readStatus, episode: { label: undefined, startedAt: 5 } }),
  },
  {
    name: "a reply with no seat",
    result: without(fullStatus, "seat"),
    expected: refusal("reply has no seat"),
  },
  {
    name: "a reply with no process, which a successful status always has",
    result: { ...fullStatus, process: null },
    expected: refusal("reply has no process"),
  },
  {
    name: "a process that does not say whether it exited",
    result: { ...fullStatus, process: { pid: 1, exitCode: null, signal: null } },
    expected: refusal("reply has no hasExited"),
  },
  ...(["pid", "exitCode", "signal"] as const).map((key) => ({
    name: `a process with no ${key} at all, which the daemon always sends, if only as null`,
    result: { ...fullStatus, process: without(fullStatus.process, key) },
    expected: refusal(`reply has no ${key}`),
  })),
  {
    name: "a signal that is not a string is not read as no signal",
    result: { ...fullStatus, process: { ...fullStatus.process, hasExited: true, signal: 9 } },
    expected: refusal("reply has no signal"),
  },
  {
    name: "a process source other than process reads as unknown",
    result: { ...fullStatus, processSource: "none" },
    expected: accepts({ ...readStatus, processSource: "unknown" }),
  },
  {
    name: "a screen source this build does not know reads as unknown",
    result: { ...fullStatus, screenSource: "frame" },
    expected: accepts({ ...readStatus, screenSource: "unknown" }),
  },
  {
    name: "an episode source this build does not know reads as unknown",
    result: { ...fullStatus, episodeSource: "journal" },
    expected: accepts({ ...readStatus, episodeSource: "unknown" }),
  },
  {
    name: "a screen section that is not an object",
    result: { ...fullStatus, screen: "9f2c" },
    expected: refusal("reply screen is not an object"),
  },
  {
    name: "a screen with no hash",
    result: { ...fullStatus, screen: {} },
    expected: refusal("reply has no hash"),
  },
  {
    name: "an episode with no start time",
    result: { ...fullStatus, episode: { label: "ep-7" } },
    expected: refusal("reply has no startedAt"),
  },
  {
    name: "an episode with no label at all, which the daemon sends as null for an operational one",
    result: { ...fullStatus, episode: { startedAt: 5 } },
    expected: refusal("reply has no label"),
  },
  {
    name: "a declaration with no provider",
    result: { ...fullStatus, declaration: { workDir: "/x", model: null, effort: "high" } },
    expected: refusal("reply has no provider"),
  },
  {
    name: "a declaration with no model at all, which the daemon sends as null when none is declared",
    result: { ...fullStatus, declaration: { provider: "claude", workDir: "/x", effort: "high" } },
    expected: refusal("reply has no model"),
  },
  {
    name: "a model that is not a string is not read as no model",
    result: { ...fullStatus, declaration: { provider: "claude", workDir: "/x", model: 4, effort: "high" } },
    expected: refusal("reply has no model"),
  },
  {
    name: "a reply with no lastAssistant",
    result: { ...fullStatus, lastAssistant: null },
    expected: refusal("reply has no lastAssistant"),
  },
  {
    name: "a reply that leaves lastAssistant out",
    result: without(fullStatus, "lastAssistant"),
    expected: refusal("reply has no lastAssistant"),
  },
  {
    name: "an assistant source this build does not know reads as unknown",
    result: { ...fullStatus, lastAssistant: { text: "x", source: "memory" } },
    expected: accepts({ ...readStatus, lastAssistant: { text: "x", source: "unknown" } }),
  },
  {
    name: "a reply with an extra field at its end and at the end of a section, and a value no build knows, reads whole",
    result: {
      ...fullStatus,
      processSource: "supervisor",
      screenSource: "tmux",
      episodeSource: "ledger",
      declarationSource: "remote",
      lastAssistant: { text: "x", source: "memory", confidence: 0.4 },
      process: { ...fullStatus.process, cpuMillis: 12 },
      addedLater: { anything: ["at", "all"] },
    },
    expected: accepts({
      ...readStatus,
      processSource: "unknown",
      screenSource: "unknown",
      episodeSource: "unknown",
      declarationSource: "unknown",
      lastAssistant: { text: "x", source: "unknown" },
    }),
  },
  ...(
    [
      ["processSource", "reply has no valid processSource"],
      ["screenSource", "reply has no valid screenSource"],
      ["episodeSource", "reply has no valid episodeSource"],
      ["declarationSource", "reply has no valid declarationSource"],
    ] as const
  ).flatMap(([key, reason]) => [
    {
      name: `${key} left out is a reply this build cannot read, where a value it does not know is not`,
      result: without(fullStatus, key),
      expected: refusal(reason),
    },
    {
      name: `${key} that is not a string is a reply this build cannot read`,
      result: { ...fullStatus, [key]: 7 },
      expected: refusal(reason),
    },
    {
      name: `${key} that is null is a reply this build cannot read`,
      result: { ...fullStatus, [key]: null },
      expected: refusal(reason),
    },
  ]),
  {
    name: "an assistant source that is not a string is a reply this build cannot read",
    result: { ...fullStatus, lastAssistant: { text: "x", source: ["memory"] } },
    expected: refusal("reply has no valid source"),
  },
];

describe("status", () => {
  runRows(readStatusResult, statusRows);
});
