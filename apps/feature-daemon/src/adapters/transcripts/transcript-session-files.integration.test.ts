import { expect, test } from "bun:test";
import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type { TranscriptLayout } from "#features/harnesses/harness.types.ts";
import { hostObserver } from "./_process-scope-fixtures.ts";
import { seatNamed, withHome, writeTranscript } from "./_transcript-adapter-fixtures.ts";
import { findSessionFile, isSessionFilesCandidate } from "./session-files-layout.adapter.ts";
import { createTranscriptAdapter } from "./transcript.adapter.ts";
import { slugifyWorkDir } from "./transcript.policy.ts";
import { resolveTranscriptLayout } from "./transcript-layout.adapter.ts";

/*
 * A `sessionFiles` layout read with the values a seat's launch environment gives it (16-provider-profiles.md,
 * Transcripts): what a launch value may bring into the path, and how a path names the file the kernel names.
 */

const ENV_SIGIL = "$";
const TEMPLATE = `${ENV_SIGIL}{GOOSE_HOME:-~/.goose}/projects/{workDirSlug}/{session}.jsonl`;
const LAYOUT: TranscriptLayout = { format: "sessionFiles", path: TEMPLATE };
const WORK_DIR = "/home/m/goose-work";
const SESSION = "sess-goose-1";

/** A launch environment whose GOOSE_HOME is `gooseHome`. */
function gooseEnv(gooseHome: string): Readonly<Record<string, string>> {
  return Object.fromEntries([["GOOSE_HOME", gooseHome]]);
}

/** Where the seat's transcript is found, its launch environment's GOOSE_HOME being `gooseHome`. */
function locatedWith(homeDir: string, gooseHome: string): string | undefined {
  const adapter = createTranscriptAdapter({
    homeDir,
    processObserver: hostObserver(),
    layoutOf: () => LAYOUT,
    getDeclaration: () => ({ provider: "goose", workDir: WORK_DIR, harnessSessionId: SESSION }),
    getLaunchEnv: () => gooseEnv(gooseHome),
  });
  return adapter.locate(seatNamed("goose-a"))?.path;
}

/** The seat's transcript under `gooseHome`, written. */
function transcriptUnder(gooseHome: string): string {
  const file = join(gooseHome, "projects", slugifyWorkDir(WORK_DIR), `${SESSION}.jsonl`);
  writeTranscript(file, [{ role: "user", parts: [{ text: "inspect repo" }] }]);
  return file;
}

test("a launch value with a trailing slash names the file with one slash between folders", () => {
  withHome((homeDir) => {
    const gooseHome = join(homeDir, ".goose-custom");
    const file = transcriptUnder(gooseHome);
    expect(locatedWith(homeDir, `${gooseHome}/`)).toBe(file);
    expect(resolveTranscriptLayout(LAYOUT, { homeDir, env: gooseEnv(`${gooseHome}//`) })).toEqual({
      format: "sessionFiles",
      path: `${gooseHome}/projects/{workDirSlug}/{session}.jsonl`,
    });
  });
});

test("a launch value with a '.' or '..' segment, or a placeholder or wildcard of its own, names no transcript", () => {
  withHome((homeDir) => {
    const gooseHome = join(homeDir, ".goose-custom");
    transcriptUnder(gooseHome);
    expect(locatedWith(homeDir, `${join(homeDir, "elsewhere")}/../.goose-custom`)).toBeUndefined();
    expect(locatedWith(homeDir, `${gooseHome}/.`)).toBeUndefined();
    for (const smuggled of ["{workDir}", "{session}", "*"]) {
      expect(resolveTranscriptLayout(LAYOUT, { homeDir, env: gooseEnv(`${gooseHome}/${smuggled}`) })).toBe(
        undefined,
      );
    }
  });
});

test("a workDir whose name holds a placeholder's text is expanded once, and a session id of '.' or '..' names no file", () => {
  const layout: TranscriptLayout = { format: "sessionFiles", path: "{workDir}/.goose/{session}.jsonl" };
  const workDir = "/nonexistent/w{session}";
  expect(findSessionFile(layout, { homeDir: "/home/m", workDir, sessionId: SESSION })).toBe(
    `/nonexistent/w{session}/.goose/${SESSION}.jsonl`,
  );
  for (const sessionId of [".", ".."]) {
    expect(findSessionFile(layout, { homeDir: "/home/m", workDir, sessionId })).toBeUndefined();
  }
});

test("a file the kernel names by its real path is a candidate of a template written through a symlink", () => {
  withHome((homeDir) => {
    const real = join(realpathSync(homeDir), "real-goose");
    mkdirSync(real, { recursive: true });
    const linked = join(homeDir, "linked-goose");
    symlinkSync(real, linked);
    const layout = resolveTranscriptLayout(LAYOUT, { homeDir, env: gooseEnv(linked) });
    if (layout?.format !== "sessionFiles") {
      throw new Error("the template resolved to no sessionFiles layout");
    }
    const kernelPath = join(real, "projects", slugifyWorkDir(WORK_DIR), `${SESSION}.jsonl`);
    expect(isSessionFilesCandidate(layout, homeDir, kernelPath)).toBe(true);
    expect(isSessionFilesCandidate(layout, homeDir, join(homeDir, "other", `${SESSION}.jsonl`))).toBe(false);
  });
});
