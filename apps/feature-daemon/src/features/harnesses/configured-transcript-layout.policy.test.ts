import { expect, test } from "bun:test";
import { builtInProfileOf, parseConfiguredProfiles } from "./configured-profile.policy.ts";
import type { RecordedStartForm } from "./harness.types.ts";

const TRANSCRIPTS = {
  format: "processRecords" as const,
  recordsDir: ".quill/sessions",
  projectsDir: ".quill/projects",
};

test("a malformed process identity names the field, not a generic unreadable record", () => {
  for (const field of ["pidField", "procStartField"]) {
    const transcripts = { ...TRANSCRIPTS, [field]: 0 };
    const result = parseConfiguredProfiles(
      JSON.stringify([{ provider: "quill", executable: "quill", transcripts }]),
    );
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(`transcripts.${field}`) });
  }
});

test("neither a registry nor a transcript may configure an empty or unknown set of start forms", () => {
  const provider = { provider: "quill", executable: "quill" };
  for (const procStartForms of [[], ["ticks"]]) {
    const transcripts = { ...TRANSCRIPTS, procStartForms };
    const sessionRegistry = { roots: ["~/.quill"], sessionIdField: "id", procStartForms };
    expect(parseConfiguredProfiles(JSON.stringify([{ ...provider, transcripts }]))).toMatchObject({
      ok: false,
      error: expect.stringContaining("transcripts.procStartForms"),
    });
    expect(parseConfiguredProfiles(JSON.stringify([{ ...provider, sessionRegistry }]))).toMatchObject({
      ok: false,
      error: expect.stringContaining("sessionRegistry.procStartForms"),
    });
  }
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

test("a session filename requires both the session slot and the JSONL suffix", () => {
  for (const filename of ["static.jsonl", "{session}.txt", "static.txt"]) {
    const transcripts = { format: "sessionFiles", path: `~/.goose/sessions/${filename}` };
    const result = parseConfiguredProfiles(
      JSON.stringify([{ provider: "goose", executable: "goose", transcripts }]),
    );
    expect(result, filename).toMatchObject({
      ok: false,
      error: expect.stringContaining("transcripts.path must end with '.jsonl' and hold {session}"),
    });
  }
});

/** Quill's home from its launch environment, as `${QUILL_HOME:-~/.quill}`. */
const QUILL_HOME_TEMPLATE = ["$", "{QUILL_HOME:-~/.quill}"].join("");

test("empty and dot segments are invalid in every transcript root, before template expansion", () => {
  for (const segment of ["", ".", ".."]) {
    const root = `${QUILL_HOME_TEMPLATE}/${segment}/sessions`;
    for (const transcripts of [
      { ...TRANSCRIPTS, recordsDir: root },
      { ...TRANSCRIPTS, projectsDir: root },
      { format: "dayFolders", roots: [root] },
      { format: "sessionFiles", path: `${root}/{session}.jsonl` },
    ]) {
      const profile = { provider: "quill", executable: "quill", transcripts };
      expect(parseConfiguredProfiles(JSON.stringify([profile])), root).toMatchObject({
        ok: false,
        error: expect.stringContaining("segment"),
      });
    }
  }
});

test("process records can use custom identity fields and templated or absolute roots", () => {
  const transcripts = {
    format: "processRecords" as const,
    recordsDir: `${QUILL_HOME_TEMPLATE}/sessions`,
    pidField: "runnerPid",
    procStartField: "runnerStart",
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
