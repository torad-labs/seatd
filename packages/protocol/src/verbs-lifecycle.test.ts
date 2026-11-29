import { describe } from "bun:test";
import { accepts, type Row, refusal, runRows } from "./_verb-argument-rows.ts";
import { VERB_TABLE } from "./verbs.ts";

/** An extra argument of the wrong type, which the parser refuses. */
const A_NUMBER = 7;

const bareDeclare = {
  seat: "builder-a",
  provider: "claude",
  workDir: "/srv/work",
  model: undefined,
  effort: undefined,
  extraArgs: undefined,
  ifAbsent: undefined,
  harnessSessionId: undefined,
  endpoint: undefined,
};

const declareRows: readonly Row[] = [
  { name: "no args at all is a missing seat", args: undefined, expected: refusal("missing seat") },
  { name: "an absent provider", args: { seat: "builder-a" }, expected: refusal("missing provider") },
  {
    name: "an absent workDir, which declare requires where spawn defaults it",
    args: { seat: "builder-a", provider: "claude" },
    expected: refusal("missing workDir"),
  },
  {
    name: "a workDir that is not a string",
    args: { seat: "builder-a", provider: "claude", workDir: 7 },
    expected: refusal("missing workDir"),
  },
  {
    name: "a seat, a provider and a workDir are all it takes",
    args: { seat: "builder-a", provider: "claude", workDir: "/srv/work" },
    expected: accepts(bareDeclare),
  },
  {
    name: "a relative workDir passes here, because whether it is absolute is the daemon's to judge",
    args: { seat: "builder-a", provider: "claude", workDir: "work" },
    expected: accepts({ ...bareDeclare, workDir: "work" }),
  },
  {
    name: "a model and an effort are carried through",
    args: { seat: "builder-a", provider: "claude", workDir: "/srv/work", model: "opus", effort: "low" },
    expected: accepts({ ...bareDeclare, model: "opus", effort: "low" }),
  },
  {
    name: "extra arguments are carried through",
    args: { seat: "builder-a", provider: "claude", workDir: "/srv/work", extraArgs: ["--verbose"] },
    expected: accepts({ ...bareDeclare, extraArgs: ["--verbose"] }),
  },
  {
    name: "an empty list of extra arguments is kept apart from none, so it can clear what is stored",
    args: { seat: "builder-a", provider: "claude", workDir: "/srv/work", extraArgs: [] },
    expected: accepts({ ...bareDeclare, extraArgs: [] }),
  },
  {
    name: "ifAbsent carries both boolean values through",
    args: { seat: "builder-a", provider: "claude", workDir: "/srv/work", ifAbsent: true },
    expected: accepts({ ...bareDeclare, ifAbsent: true }),
  },
  {
    name: "ifAbsent false is distinct from an absent guard",
    args: { seat: "builder-a", provider: "claude", workDir: "/srv/work", ifAbsent: false },
    expected: accepts({ ...bareDeclare, ifAbsent: false }),
  },
  {
    name: "ifAbsent that is not a boolean is refused rather than treated as false",
    args: { seat: "builder-a", provider: "claude", workDir: "/srv/work", ifAbsent: "true" },
    expected: refusal("ifAbsent must be a boolean"),
  },
  {
    name: "extra arguments that are not an array are refused, so the stored ones are not kept by mistake",
    args: { seat: "builder-a", provider: "claude", workDir: "/srv/work", extraArgs: "--verbose" },
    expected: refusal("extraArgs must be an array of strings"),
  },
  {
    name: "extra arguments set to null are not given, as a key set to null is anywhere in a frame",
    args: { seat: "builder-a", provider: "claude", workDir: "/srv/work", extraArgs: null },
    expected: accepts(bareDeclare),
  },
  {
    name: "a model that is not a string is refused",
    args: { seat: "builder-a", provider: "claude", workDir: "/srv/work", model: 7 },
    expected: refusal("model must be a string"),
  },
  {
    name: "an effort that is not a string is refused",
    args: { seat: "builder-a", provider: "claude", workDir: "/srv/work", effort: true },
    expected: refusal("effort must be a string"),
  },
  {
    name: "an endpoint that is not a string is refused",
    args: { seat: "builder-a", provider: "local", workDir: "/srv/work", endpoint: { port: 8080 } },
    expected: refusal("endpoint must be a string"),
  },
  {
    name: "optional fields set to null are not given",
    args: {
      seat: "builder-a",
      provider: "claude",
      workDir: "/srv/work",
      model: null,
      effort: null,
      ifAbsent: null,
      harnessSessionId: null,
      endpoint: null,
    },
    expected: accepts(bareDeclare),
  },
  {
    name: "an extra argument that is not a string is refused",
    args: { seat: "builder-a", provider: "claude", workDir: "/srv/work", extraArgs: ["--ok", A_NUMBER] },
    expected: refusal("extraArgs must contain only strings"),
  },
  {
    name: "the seat is read before the provider and the workDir",
    args: { workDir: "/srv/work" },
    expected: refusal("missing seat"),
  },
  {
    name: "a harness session id is carried through, for resume to continue",
    args: { seat: "builder-a", provider: "claude", workDir: "/srv/work", harnessSessionId: "sess-1" },
    expected: accepts({ ...bareDeclare, harnessSessionId: "sess-1" }),
  },
  {
    name: "a harness session id with a control character is refused",
    args: { seat: "builder-a", provider: "claude", workDir: "/srv/work", harnessSessionId: "sess\n1" },
    expected: refusal("session id contains control characters"),
  },
  {
    name: "a harness session id that is not a string is refused, so the stored one is not kept by mistake",
    args: { seat: "builder-a", provider: "claude", workDir: "/srv/work", harnessSessionId: 7 },
    expected: refusal("harnessSessionId must be a string"),
  },
  {
    name: "an endpoint is carried through, and whether it is loopback is the daemon's to judge",
    args: { seat: "builder-a", provider: "local", workDir: "/srv/work", endpoint: "http://10.0.0.5:80" },
    expected: accepts({ ...bareDeclare, provider: "local", endpoint: "http://10.0.0.5:80" }),
  },
];

describe("declare", () => {
  runRows(VERB_TABLE.declare.parseArguments, declareRows);
});

describe("undeclare, stop and status", () => {
  for (const verb of ["undeclare", "stop", "status"] as const) {
    runRows(VERB_TABLE[verb].parseArguments, [
      { name: `${verb} with an absent seat`, args: {}, expected: refusal("missing seat") },
      { name: `${verb} with a seat`, args: { seat: "builder-a" }, expected: accepts({ seat: "builder-a" }) },
    ]);
  }
});

const bareStart = {
  seat: "builder-a",
  provider: undefined,
  workDir: undefined,
  model: undefined,
  effort: undefined,
  extraArgs: undefined,
  resumeSessionId: undefined,
};

const startRows: readonly Row[] = [
  { name: "no args at all is a missing seat", args: undefined, expected: refusal("missing seat") },
  {
    name: "a seat alone is enough, so a stored declaration can supply the rest",
    args: { seat: "builder-a" },
    expected: accepts(bareStart),
  },
  {
    name: "every field is carried through",
    args: {
      seat: "builder-a",
      provider: "codex",
      workDir: "/srv/work",
      model: "gpt",
      effort: "high",
      extraArgs: ["--a"],
      resumeSessionId: "sess-1",
    },
    expected: accepts({
      seat: "builder-a",
      provider: "codex",
      workDir: "/srv/work",
      model: "gpt",
      effort: "high",
      extraArgs: ["--a"],
      resumeSessionId: "sess-1",
    }),
  },
  ...(["provider", "workDir", "model", "effort", "resumeSessionId"] as const).map((key) => ({
    name: `a ${key} that is not a string is refused rather than read as not given`,
    args: { seat: "builder-a", [key]: 5 },
    expected: refusal(`${key} must be a string`),
  })),
  {
    name: "extra arguments that are not an array are refused",
    args: { seat: "builder-a", extraArgs: "--a" },
    expected: refusal("extraArgs must be an array of strings"),
  },
  {
    name: "fields set to null are not given",
    args: {
      seat: "builder-a",
      provider: null,
      workDir: null,
      model: null,
      effort: null,
      extraArgs: null,
      resumeSessionId: null,
    },
    expected: accepts(bareStart),
  },
  {
    name: "an empty list of extra arguments is kept apart from none",
    args: { seat: "builder-a", extraArgs: [] },
    expected: accepts({ ...bareStart, extraArgs: [] }),
  },
  {
    name: "an extra argument that is not a string is refused",
    args: { seat: "builder-a", extraArgs: [A_NUMBER] },
    expected: refusal("extraArgs must contain only strings"),
  },
  {
    name: "a blank session id passes, because a refusal for it depends on the provider",
    args: { seat: "builder-a", resumeSessionId: "" },
    expected: accepts({ ...bareStart, resumeSessionId: "" }),
  },
  {
    name: "a session id with a newline is refused",
    args: { seat: "builder-a", resumeSessionId: "sess\n1" },
    expected: refusal("session id contains control characters"),
  },
  {
    name: "a session id with a null byte is refused",
    args: { seat: "builder-a", resumeSessionId: "sess\u00001" },
    expected: refusal("session id contains control characters"),
  },
  {
    name: "a session id with DEL is refused",
    args: { seat: "builder-a", resumeSessionId: "sess\u007F1" },
    expected: refusal("session id contains control characters"),
  },
  {
    name: "a session id with a space or a non-ASCII letter is not a control character",
    args: { seat: "builder-a", resumeSessionId: "sess é 1" },
    expected: accepts({ ...bareStart, resumeSessionId: "sess é 1" }),
  },
];

describe("start", () => {
  runRows(VERB_TABLE.start.parseArguments, startRows);
});

describe("resume and restart", () => {
  for (const verb of ["resume", "restart"] as const) {
    runRows(VERB_TABLE[verb].parseArguments, [
      { name: `${verb} with an absent seat`, args: {}, expected: refusal("missing seat") },
      {
        name: `${verb} with a seat alone`,
        args: { seat: "builder-a" },
        expected: accepts({ seat: "builder-a", sessionId: undefined }),
      },
      {
        name: `${verb} carries a session id`,
        args: { seat: "builder-a", sessionId: "sess-1" },
        expected: accepts({ seat: "builder-a", sessionId: "sess-1" }),
      },
      {
        name: `${verb} refuses a session id of the wrong type, rather than falling back to the stored one`,
        args: { seat: "builder-a", sessionId: 7 },
        expected: refusal("sessionId must be a string"),
      },
      {
        name: `${verb} reads a null session id as not given`,
        args: { seat: "builder-a", sessionId: null },
        expected: accepts({ seat: "builder-a", sessionId: undefined }),
      },
      {
        name: `${verb} refuses a session id with a control character`,
        args: { seat: "builder-a", sessionId: "a\tb" },
        expected: refusal("session id contains control characters"),
      },
    ]);
  }
});
