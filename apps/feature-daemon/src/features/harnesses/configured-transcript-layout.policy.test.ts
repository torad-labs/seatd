import { expect, test } from "bun:test";
import { builtInProfileOf, parseConfiguredProfiles } from "./configured-profile.policy.ts";
import type { RecordedStartForm } from "./harness.types.ts";

const TRANSCRIPTS = {
  format: "processRecords" as const,
  recordsDir: ".quill/sessions",
  projectsDir: ".quill/projects",
};

test("process record identity fields are configurable without adapter defaults", () => {
  const transcripts = { ...TRANSCRIPTS, pidField: "runnerPid", procStartField: "runnerStart" };
  const configured = parseConfiguredProfiles(
    JSON.stringify([{ provider: "quill", executable: "quill", transcripts }]),
  );
  if (!configured.ok) {
    throw new Error(configured.error);
  }
  expect(configured.value[0]?.transcripts).toEqual(transcripts);
  const plain = parseConfiguredProfiles(
    JSON.stringify([{ provider: "quill", executable: "quill", transcripts: TRANSCRIPTS }]),
  );
  if (!plain.ok) {
    throw new Error(plain.error);
  }
  expect(plain.value[0]?.transcripts).toEqual(TRANSCRIPTS);
});

test.each(["pidField", "procStartField"])("a process record refuses a non-text %s", (field) => {
  const result = parseConfiguredProfiles(
    JSON.stringify([{ provider: "quill", executable: "quill", transcripts: { ...TRANSCRIPTS, [field]: 0 } }]),
  );
  if (result.ok) {
    throw new Error("a non-text identity field was accepted");
  }
  expect(result.error).toContain(`transcripts.${field}`);
});

test("a process record and a session registry name the forms their program records a start in", () => {
  const forms = ["start", "utc-ctime-seconds"];
  const sessionRegistry = {
    roots: ["~/.quill/sessions"],
    sessionIdField: "sessionId",
    procStartForms: forms,
  };
  const configured = parseConfiguredProfiles(
    JSON.stringify([
      {
        provider: "quill",
        executable: "quill",
        transcripts: { ...TRANSCRIPTS, procStartField: "start", procStartForms: forms },
        sessionRegistry,
      },
    ]),
  );
  if (!configured.ok) {
    throw new Error(configured.error);
  }
  expect(configured.value[0]?.transcripts).toMatchObject({ procStartForms: forms });
  expect(configured.value[0]?.sessionRegistry).toMatchObject({ procStartForms: forms });
});

test.each([
  ["transcripts", { transcripts: { ...TRANSCRIPTS, procStartForms: ["ticks"] } }],
  ["sessionRegistry", { sessionRegistry: { roots: ["~/.quill"], sessionIdField: "id", procStartForms: [] } }],
])("%s refuses a start form the daemon cannot compare, or none", (section, fields) => {
  const result = parseConfiguredProfiles(
    JSON.stringify([{ provider: "quill", executable: "quill", ...fields }]),
  );
  if (result.ok) {
    throw new Error("an unknown start form was accepted");
  }
  expect(result.error).toContain(`${section}.procStartForms`);
});

test("the shipped Claude profile names the forms Claude Code writes its start in, on Linux and on macOS", () => {
  const claude = builtInProfileOf("claude");
  const forms: readonly RecordedStartForm[] = ["start", "utc-ctime-seconds"];
  expect(claude?.transcripts).toMatchObject({ procStartField: "procStart", procStartForms: forms });
  expect(claude?.sessionRegistry).toEqual({
    roots: ["~/.claude*/sessions"],
    sessionIdField: "sessionId",
    pidField: "pid",
    procStartField: "procStart",
    procStartForms: forms,
  });
});

const ENV_SIGIL = "$";
const GOOSE_PATH_TEMPLATE = `${ENV_SIGIL}{GOOSE_HOME:-~/.local/share/goose}/sessions/{workDirSlug}/{session}.jsonl`;

test("a declarative profile configures sessionFiles transcripts, simple workingDirectory flags, and bypassArgs", () => {
  const configured = parseConfiguredProfiles(
    JSON.stringify([
      {
        provider: "goose",
        executable: "goose",
        sessions: {
          pin: ["--session", "{session}"],
          idFlags: ["--session"],
          resume: ["--resume", "{session}"],
        },
        transcripts: {
          format: "sessionFiles",
          path: GOOSE_PATH_TEMPLATE,
          extraKey: true,
        },
        workingDirectory: { flags: ["-C", "--cwd"] },
        bypassArgs: ["--yolo"],
      },
    ]),
  );
  if (!configured.ok) {
    throw new Error(configured.error);
  }
  const [goose] = configured.value;
  expect(goose?.transcripts).toEqual({
    format: "sessionFiles",
    path: GOOSE_PATH_TEMPLATE,
  });
  expect(goose?.bypassArgs).toEqual(["--yolo"]);
  expect(goose?.warnings).toEqual(["transcripts has an unknown key 'extraKey'; ignored"]);
  expect(
    goose?.workDirOf({ executable: "/usr/bin/goose", workDir: "/srv/root", args: ["--cwd", "app"] }),
  ).toBe("/srv/root/app");
  expect(goose?.workDirOf({ executable: "/usr/bin/goose", workDir: "/srv/root", args: ["-C/tmp/alt"] })).toBe(
    "/tmp/alt",
  );
});

test.each([
  { format: "sessionFiles", path: "~/.goose/sessions/static.jsonl" },
  { format: "sessionFiles", path: "~/.goose/../{session}.jsonl" },
  { format: "sessionFiles", path: "~/.goose/sessions/{session}.txt" },
])("sessionFiles refuses an unsafe or un-templated path %o", (transcripts) => {
  const result = parseConfiguredProfiles(
    JSON.stringify([{ provider: "goose", executable: "goose", transcripts }]),
  );
  expect(result.ok).toBe(false);
});

/** Quill's home from its launch environment, as `${QUILL_HOME:-~/.quill}`. */
const QUILL_HOME_TEMPLATE = ["$", "{QUILL_HOME:-~/.quill}"].join("");

/** Transcript layouts whose folders, as written, could leave the folders they name. */
const STRAY_FOLDERS: readonly Readonly<Record<string, unknown>>[] = [
  { ...TRANSCRIPTS, recordsDir: "~/.quill/../sessions" },
  { ...TRANSCRIPTS, projectsDir: `${QUILL_HOME_TEMPLATE}/./projects` },
  { ...TRANSCRIPTS, recordsDir: ".quill//sessions" },
  { ...TRANSCRIPTS, recordsDir: ".quill/sessions/" },
  { format: "dayFolders", roots: ["~/.quill/../rollouts"] },
  { format: "sessionFiles", path: "~/.goose/./{session}.jsonl" },
];

test.each(STRAY_FOLDERS)(
  "a transcript folder that could leave the folders it names is refused: %o",
  (transcripts) => {
    const result = parseConfiguredProfiles(
      JSON.stringify([{ provider: "quill", executable: "quill", transcripts }]),
    );
    if (result.ok) {
      throw new Error("a folder with an empty, '.' or '..' segment was accepted");
    }
    expect(result.error).toContain("segment");
  },
);

test("transcript folders may be templated from the home folder, the launch environment or the root", () => {
  const transcripts = {
    format: "processRecords" as const,
    recordsDir: `${QUILL_HOME_TEMPLATE}/sessions`,
    projectsDir: "/srv/quill/projects",
  };
  const configured = parseConfiguredProfiles(
    JSON.stringify([{ provider: "quill", executable: "quill", transcripts }]),
  );
  if (!configured.ok) {
    throw new Error(configured.error);
  }
  expect(configured.value[0]?.transcripts).toEqual(transcripts);
});
