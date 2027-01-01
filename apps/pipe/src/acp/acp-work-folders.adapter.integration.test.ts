import { afterAll, expect, test } from "bun:test";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { translatorFilesOf } from "./acp-files.adapter.ts";

/*
 * The folders on disk a session is moved to: found as a person names them, by where they really are; trusted only when
 * Claude Code keeps that they are; and with the session's transcript in the project of the folder it moved to.
 */

const ROOT = `/tmp/seatd-work-folders-${crypto.randomUUID()}`;
const HOME = `${ROOT}/home`;

afterAll(async () => {
  await Bun.$`rm -rf ${ROOT}`.quiet();
});

test("what is said after a move is added to the transcript where it was moved, lines on their way with it", async () => {
  const configDir = `${ROOT}/config`;
  const env = Object.fromEntries([
    ["CLAUDE_CONFIG_DIR", configDir],
    ["HOME", HOME],
  ]);
  const files = translatorFilesOf("/work/a", { env, agyState: createTranslatorAgyState(HOME) });
  const transcript = files.openTranscript("s-1");
  await transcript.appendLine("before");
  const onItsWay = transcript.appendLine("on its way");
  files.moveSession("s-1", "/work/b");
  await onItsWay;
  await transcript.appendLine("after");
  expect(files.cwd).toBe("/work/b");
  expect(await Bun.file(`${configDir}/projects/-work-b/s-1.jsonl`).text()).toBe(
    "before\non its way\nafter\n",
  );
  expect(await Bun.file(`${configDir}/projects/-work-a/s-1.jsonl`).exists()).toBe(false);
});
