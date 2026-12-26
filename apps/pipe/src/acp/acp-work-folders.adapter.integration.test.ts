import { afterAll, expect, test } from "bun:test";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { translatorFilesOf } from "./acp-files.adapter.ts";
import { workFoldersOf } from "./acp-work-folders.adapter.ts";

/*
 * The folders on disk a session is moved to: found as a person names them, by where they really are; trusted only when
 * Claude Code keeps that they are; and with the session's transcript in the project of the folder it moved to.
 */

const ROOT = `/tmp/seatd-work-folders-${crypto.randomUUID()}`;
const HOME = `${ROOT}/home`;

afterAll(async () => {
  await Bun.$`rm -rf ${ROOT}`.quiet();
});

function foldersIn(home: string): ReturnType<typeof workFoldersOf> {
  return workFoldersOf({
    home,
    configDir: `${home}/.claude`,
    moveSession: (): void => undefined,
    resolve: (path: string): Promise<string | undefined> => Promise.resolve(path),
  });
}

test("a folder is found from where the session works, from home, or whole, and by its real place", async () => {
  await Bun.$`mkdir -p ${HOME}/work/a ${HOME}/work/b && ln -s ${HOME}/work/b ${HOME}/work/link`.quiet();
  await Bun.write(`${HOME}/work/file.txt`, "");
  const { find } = foldersIn(HOME);
  const from = `${HOME}/work/a`;
  // The real place of the folder itself: on macOS /tmp is a link.
  const real = (await Bun.$`realpath ${HOME}/work/b`.text()).trim();
  for (const path of ["../b", "~/work/b", `${HOME}/work/b`, "../link", `${HOME}/work/link/`]) {
    expect(await find(path, from), path).toBe(real);
  }
  for (const path of ["b", "../file.txt", `${HOME}/work/gone`]) {
    expect(await find(path, from), path).toBeUndefined();
  }
});

test("a folder is trusted once the person said so in Claude Code, and one beside it is not", async () => {
  const home = `${ROOT}/trust`;
  await Bun.$`mkdir -p ${home}/known ${home}/unknown`.quiet();
  const projects = { [`${home}/known`]: { hasTrustDialogAccepted: true } };
  await Bun.write(`${home}/.claude.json`, JSON.stringify({ projects }));
  const { isTrusted } = foldersIn(home);
  expect([await isTrusted(`${home}/known`), await isTrusted(`${home}/unknown`)]).toEqual([true, false]);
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
