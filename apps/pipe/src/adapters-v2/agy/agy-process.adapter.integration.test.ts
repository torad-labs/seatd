import { afterAll, expect, test } from "bun:test";
import { isProcessRunning } from "../../acp/_acp-launch-witness-scene.ts";
import { endOwned, own, ownFolder } from "../../acp/_acp-owned-processes.ts";
import { createAgyChildren } from "../../acp/acp-agy-children.adapter.ts";
import { type AgyProcess, startAgyProcess } from "./agy-process.adapter.ts";

/*
 * A real process in `agy`'s place, for what `agy` can do to whoever runs it: close its input, end with words unread,
 * leave a command that holds its output open, and go on when it is asked to end.
 */

afterAll(endOwned);

const MESSAGES = 20;
const KEPT = "SEATD_TEST_KEEP";
const HOST_NAMED = "SEATD_TEST_CUSTOM_AUTH";
const CREDENTIALS: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  HOST_NAMED,
];

interface Started {
  readonly process: AgyProcess;
  /** The lines of its pipe. */
  readonly lines: readonly string[];
  /** What else it wrote. */
  readonly words: readonly string[];
}

/** Runs `script` as the `agy` of a conversation. */
async function agyThat(script: string, env: Readonly<Record<string, string>> = {}): Promise<Started> {
  const folder = `/tmp/agy-process-${crypto.randomUUID()}`;
  ownFolder(folder);
  const binary = `${folder}/agy`;
  await Bun.write(binary, `#!/bin/sh\n${script}\n`);
  await Bun.$`chmod 700 ${binary}`.quiet();
  const children = createAgyChildren((): void => undefined);
  own(() => children.endAll());
  const lines: string[] = [];
  const words: string[] = [];
  const process = startAgyProcess(
    {
      binary,
      cwd: folder,
      env: { ...Object.fromEntries([["PATH", Bun.env.PATH ?? "/usr/bin:/bin"]]), ...env },
      folders: [],
      children,
      onWords: (line: string): void => {
        words.push(line);
      },
    },
    {
      conversation: undefined,
      settings: {},
      onLine: (line: string): void => {
        lines.push(line);
      },
    },
  );
  return { process, lines, words };
}

test("messages to an agy that closed its input raise nothing, and its end is still seen", async () => {
  const { process } = await agyThat("exec 0<&-; sleep 1");
  for (let message = 0; message < MESSAGES; message += 1) {
    process.say("{}\n");
  }
  await process.exited;
  expect(process.say("{}\n")).toBe(false);
});

test("all agy wrote is read before its end is told: the lines of its pipe, and its last words apart from them", async () => {
  const { process, lines, words } = await agyThat(
    `echo 'not a line of the pipe'; echo '{"event":"result"}'; echo 'agy: signed out' >&2; echo 'AGY_ERROR: {}' >&2; exit 3`,
  );
  await process.exited;
  expect(lines.toSorted()).toEqual(["AGY_ERROR: {}", '{"event":"result"}']);
  expect(words.toSorted()).toEqual(["agy: signed out", "not a line of the pipe"]);
});

test("what a server agy runs writes to its error output is never taken for a line of the pipe", async () => {
  const { process, lines, words } = await agyThat(
    `echo '{"event":"result"}' >&2; echo 'AGY_ERROR: {}'; exit 3`,
  );
  await process.exited;
  expect(lines).toEqual([]);
  expect(words.toSorted()).toEqual(["AGY_ERROR: {}", '{"event":"result"}']);
});

test("the end of agy is seen though a command it left running holds its output open", async () => {
  const { process: agy, lines } = await agyThat(`sleep 600 & echo "{\\"pid\\":$!}"; exit 0`);
  await agy.exited;
  const { pid }: { readonly pid: number } = JSON.parse(lines.join(""));
  const isLeft = isProcessRunning(pid);
  process.kill(pid, "SIGKILL");
  expect(isLeft).toBe(true);
});

test("an agy that goes on when it is asked to end is killed", async () => {
  const { process, lines } = await agyThat(
    `trap '' TERM INT; echo "{\\"pid\\":$$}"; while :; do sleep 0.05; done`,
  );
  while (lines.length === 0) {
    await Bun.sleep(1);
  }
  const { pid }: { readonly pid: number } = JSON.parse(lines.join(""));
  process.close();
  await process.exited;
  expect(isProcessRunning(pid)).toBe(false);
});

test("agy is given the environment of its translator without the credentials of Claude", async () => {
  const env = Object.fromEntries([...CREDENTIALS, KEPT].map((name) => [name, "synthetic"]));
  env.CLAUDE_CODE_HOST_AUTH_ENV_VAR = HOST_NAMED;
  const { process, words } = await agyThat("env", env);
  await process.exited;
  const given = words.map((line) => line.split("=")[0]);
  expect(
    [...CREDENTIALS, "CLAUDE_CODE_HOST_AUTH_ENV_VAR", KEPT].filter((name) => given.includes(name)),
  ).toEqual([KEPT]);
});
