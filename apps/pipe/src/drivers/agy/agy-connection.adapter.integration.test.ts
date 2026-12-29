import { afterAll, expect, test } from "bun:test";
import { messageOf } from "@seatd/protocol/thrown-error";
import { endOwned, own, ownFolder } from "../../acp/_acp-owned-processes.ts";
import { runtimeEnvOf } from "../../acp/_acp-reconnect-scene.ts";
import { createAgyChildren } from "../../acp/acp-agy-children.adapter.ts";
import { createTranslatorAgyState } from "../../acp/acp-agy-state.adapter.ts";
import { createConnectionWitnesses } from "../../acp/acp-connection-witnesses.adapter.ts";
import { launchBindingsOf } from "../../acp/acp-launch-bindings.adapter.ts";
import type { AgyConnection, AgyPrompt } from "../../acp/agy-connection.types.ts";
import { createAgyConnection } from "./agy-connection.adapter.ts";
import { agyRosterReader } from "./agy-roster.adapter.ts";

/*
 * What a session is told of an `agy` that ended, by a real process in its place: that it was killed, whatever it wrote
 * before, and never the words of a process that ran before it.
 */

afterAll(endOwned);

const SIGN_IN_WARNING = "echo 'Authentication required. Please visit the URL to log in' >&2";
const READY = `echo '{"event":"init","conversation_id":"conversation-1","init":{"model":"gemini-4-neon"}}'`;
const TURN_DONE = `echo '{"event":"result","result":{"status":"SUCCESS"}}'`;
const KILLED = "agy was killed (SIGKILL)";
const NEW_CONVERSATION = { conversation: undefined, model: undefined, effort: undefined };
const PROMPT: AgyPrompt = { blocks: [{ type: "text", text: "hello" }], context: [], isPlan: false };

const children = createAgyChildren((): void => undefined);
own(() => children.endAll());

/** A folder whose `agy` runs `script`. */
async function agyThat(script: string): Promise<{ readonly root: string; readonly binary: string }> {
  const root = `/tmp/agy-connection-${crypto.randomUUID()}`;
  ownFolder(root);
  const binary = `${root}/agy`;
  await Bun.write(binary, `#!/bin/sh\n${script}\n`);
  await Bun.$`chmod 700 ${binary}`.quiet();
  return { root, binary };
}

async function connectedWithRoot(script: string): Promise<{
  readonly connection: AgyConnection;
  readonly root: string;
}> {
  const { root, binary } = await agyThat(script);
  const env = runtimeEnvOf(root);
  const log = (): void => undefined;
  const witnesses = createConnectionWitnesses({ env, isScheduleDenied: false, log });
  const witness = witnesses.start();
  if (witness === undefined) {
    throw new Error("no witness could be made");
  }
  const connection = createAgyConnection({
    binary,
    env,
    folders: [],
    witness,
    bindings: launchBindingsOf(witness, log),
    children,
    agy: createTranslatorAgyState(root),
    log,
  });
  own(() => {
    connection.close();
    witnesses.closeAll();
  });
  return { connection, root };
}

async function connectedTo(script: string): Promise<AgyConnection> {
  return (await connectedWithRoot(script)).connection;
}

test("an agy killed in a turn is said to have been killed, whatever it had written", async () => {
  const connection = await connectedTo(`${SIGN_IN_WARNING}; ${READY}; read -r message; kill -9 $$`);
  expect((await connection.open(NEW_CONVERSATION)).kind).toBe("opened");
  expect(await connection.prompt(PROMPT)).toMatchObject({ kind: "ended" });
  expect(connection.lastWords()).toBe(KILLED);
});

test("an agy that ends without a word is not said to have written what the one before it wrote", async () => {
  const connection = await connectedTo(
    `case "$*" in
      *--conversation*) ${READY}; read -r message; exit 1 ;;
      *) ${SIGN_IN_WARNING}; ${READY}; read -r message; ${TURN_DONE}; read -r message ;;
    esac`,
  );
  await connection.open(NEW_CONVERSATION);
  expect(await connection.prompt(PROMPT)).toMatchObject({ kind: "result" });
  // It takes a model only as it starts, so the next message goes to another process.
  connection.configure({ model: "gemini-4-argon" });
  expect(await connection.prompt(PROMPT)).toMatchObject({ kind: "ended" });
  expect(connection.lastWords()).toBe("");
});

test("a file the person attached is kept as its kind says, and a kind that would name another place is not used", async () => {
  const connection = await connectedTo(READY);
  const base64 = new TextEncoder().encode("%PDF").toBase64();
  for (const [mediaType, ending] of [
    ["application/pdf", "pdf"],
    ["image/svg+xml", "svg"],
    ["text/../../../etc/passwd", "bin"],
    ["", "bin"],
  ] as const) {
    const path = connection.saveAttached({ mediaType, base64 });
    expect(path.slice(0, path.lastIndexOf("/")), mediaType).toBe(connection.attached);
    expect(path, mediaType).toEndWith(`.${ending}`);
    expect(await Bun.file(path).text(), mediaType).toBe("%PDF");
  }
});

test("the models agy serves are asked for once, and anew for a caller that wants those it serves now", async () => {
  const { root, binary } = await agyThat(`echo asked >> "$0.log"; echo 'gemini-4-neon'`);
  const { retryPasswordStore } = createTranslatorAgyState(root);
  const env = runtimeEnvOf(root);
  const read = agyRosterReader({ binary, env, children, retryPasswordStore, log: (): void => undefined });
  const asked = async (): Promise<number> =>
    (await Bun.file(`${binary}.log`).text()).trim().split("\n").length;
  await Promise.allSettled([read(), read()]);
  const before = await asked();
  await Promise.allSettled([read({ isFresh: true })]);
  expect(await asked()).toBe(before + 1);
});

test("an agy killed as it lists its models is said to have been killed", async () => {
  const { root, binary } = await agyThat("echo 'Fetching available models...'; kill -9 $$");
  const { retryPasswordStore } = createTranslatorAgyState(root);
  const env = runtimeEnvOf(root);
  const read = agyRosterReader({ binary, env, children, retryPasswordStore, log: (): void => undefined });
  // Not through `.rejects`, which can hang the cases that run beside it (oven-sh/bun#45365); remove when Bun > 1.4.5.
  expect(await read().then(() => "it listed its models", messageOf)).toContain(KILLED);
});

test("an agy that reports a post-step quota error without exiting fails the turn at once and serves the next prompt", async () => {
  const quota = "Individual quota reached. Resets in 55m9s.";
  const stepDone = `echo '{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"tool"}}'`;
  const agyError = `echo 'AGY_ERROR: {"short_error":"quota","retryable":false}' >&2`;
  const turnError = `echo '{"event":"result","result":{"status":"ERROR","error":"${quota}","finished_reason":"error"}}'`;
  const connection = await connectedTo(
    `${READY}; read -r first; ${stepDone}; ${agyError}; ${turnError}; read -r second; ${TURN_DONE}; read -r third`,
  );
  expect((await connection.open(NEW_CONVERSATION)).kind).toBe("opened");
  expect(await connection.prompt(PROMPT)).toEqual({
    kind: "refused",
    message: quota,
    canRetry: false,
  });
  expect(
    await connection.prompt({ blocks: [{ type: "text", text: "after reset" }], context: [], isPlan: false }),
  ).toMatchObject({ kind: "result" });
});

test("a terminal quota record followed by EOF stays a failed turn and never becomes lost", async () => {
  const connection = await connectedTo(
    `${READY}; read -r first; echo 'AGY_ERROR: {"short_error":"Individual quota reached","retryable":false}' >&2; exit 1`,
  );
  expect((await connection.open(NEW_CONVERSATION)).kind).toBe("opened");
  expect(await connection.prompt(PROMPT)).toEqual({
    kind: "refused",
    message: "Individual quota reached",
    canRetry: false,
  });
});

test("an idle warm agy process restarts on the next prompt when agy sign-in changes after quota exhaustion", async () => {
  const quota = "Individual quota reached. Resets in 55m9s.";
  const stepDone = `echo '{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"tool"}}'`;
  const agyError = `echo 'AGY_ERROR: {"short_error":"quota","retryable":false}' >&2`;
  const turnError = `echo '{"event":"result","result":{"status":"ERROR","error":"${quota}","finished_reason":"error"}}'`;
  const { connection, root } = await connectedWithRoot(
    `echo "$*" >> "$0.runs"
    case "$*" in
      *--conversation*) ${READY}; read -r resumed; ${TURN_DONE}; read -r wait_after ;;
      *) ${READY}; read -r first; ${stepDone}; ${agyError}; ${turnError}; read -r stale; ${turnError} ;;
    esac`,
  );
  const scope = `${root}/.config/antigravity/credential-user-scope`;
  await Bun.write(scope, "account-a");
  expect((await connection.open(NEW_CONVERSATION)).kind).toBe("opened");
  expect(await connection.prompt(PROMPT)).toEqual({
    kind: "refused",
    message: quota,
    canRetry: false,
  });
  await Bun.write(scope, "account-b-fresh");
  expect(
    await connection.prompt({
      blocks: [{ type: "text", text: "continue on fresh account" }],
      context: [],
      isPlan: false,
    }),
  ).toMatchObject({ kind: "result" });
  const runs = (await Bun.file(`${root}/agy.runs`).text()).trim().split("\n");
  expect(runs).toHaveLength(2);
  expect(runs[1]).toContain("--conversation conversation-1");
});
