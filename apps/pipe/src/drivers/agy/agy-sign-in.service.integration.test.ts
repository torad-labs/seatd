import { afterAll, expect, test } from "bun:test";
import { layFakeAgy, signedOutIn, stallStore } from "../../acp/_acp-fake-agy-control.adapter.ts";
import type { FakeAgyPlan } from "../../acp/_acp-fake-agy-wire.adapter.ts";
import { endOwned, own, ownFolder } from "../../acp/_acp-owned-processes.ts";
import { runtimeEnvOf } from "../../acp/_acp-reconnect-scene.ts";
import { createAgyChildren } from "../../acp/acp-agy-children.adapter.ts";
import { createTranslatorAgyState } from "../../acp/acp-agy-state.adapter.ts";
import { createConnectionWitnesses } from "../../acp/acp-connection-witnesses.adapter.ts";
import { describeError } from "../../acp/acp-error.policy.ts";
import { launchBindingsOf } from "../../acp/acp-launch-bindings.adapter.ts";
import type { AgyConnection, AgyPrompt } from "../../acp/agy-connection.types.ts";
import { fixtureStoreNoteOf } from "../../adapters/agy-state/_agy-state-fixture.ts";
import { createAgyConnection } from "./agy-connection.adapter.ts";
import { agyRosterReader } from "./agy-roster.adapter.ts";

/*
 * What becomes of a start of `agy` that says it is signed out, by a program in its place that keeps the file `agy`
 * writes when the password store did not answer. A person who is signed in sees nothing of it, wherever `agy` starts:
 * asked for its models, opening a conversation, or taking one up again. One who cannot be signed in is told which of
 * the two it is.
 */

afterAll(endOwned);

const NEW_CONVERSATION = { conversation: undefined, model: undefined, effort: undefined };
const PROMPT: AgyPrompt = { blocks: [{ type: "text", text: "hello" }], context: [], isPlan: false };
const ANSWERED = { kind: "result", result: { stopReason: "end_turn" } };
const NO_ACCOUNT = "signed in to no Google account";
const STORE_SILENT = "could not reach the password store";
/** All the starts `agy` is given. */
const STARTS = 4;

const children = createAgyChildren((): void => undefined);
own(() => children.endAll());

interface Machine {
  readonly root: string;
  readonly logged: readonly string[];
  /** Asks `agy` for its models; how many it named, or why it named none. */
  models(): Promise<number | string>;
  connect(): AgyConnection;
  /** Some `agy` found the password store silent within the last hour. */
  noteSilence(): Promise<void>;
  isSilenceNoted(): Promise<boolean>;
}

async function machineOf(plan: FakeAgyPlan = {}): Promise<Machine> {
  const root = `/tmp/agy-sign-in-${crypto.randomUUID()}`;
  ownFolder(root);
  const binary = await layFakeAgy(root, { reply: "Hello.", ...plan });
  const env = runtimeEnvOf(root);
  const agy = createTranslatorAgyState(root);
  const logged: string[] = [];
  const log = (line: string): void => {
    logged.push(line);
  };
  const storeNote = Bun.file(fixtureStoreNoteOf(root));
  return {
    root,
    logged,
    models: () =>
      agyRosterReader({ ...agy, binary, env, children, log })().then(
        ({ models }) => models.length,
        describeError,
      ),
    connect: (): AgyConnection => {
      const witnesses = createConnectionWitnesses({ env, isScheduleDenied: false, log });
      const witness = witnesses.start();
      if (witness === undefined) {
        throw new Error("no witness could be made");
      }
      const bindings = launchBindingsOf(witness, log);
      const connection = createAgyConnection({
        binary,
        cwd: root,
        env,
        folders: [],
        witness,
        bindings,
        children,
        agy,
        log,
      });
      own(() => {
        connection.close();
        witnesses.closeAll();
      });
      return connection;
    },
    noteSilence: async (): Promise<void> => {
      await storeNote.write(new Date().toISOString());
    },
    isSilenceNoted: () => storeNote.exists(),
  };
}

function healedIn(machine: Machine): number {
  return machine.logged.filter((line) => line.includes("it is signed in")).length;
}

test("agy lists its models though an agy before it found the password store silent, and one line is logged", async () => {
  const machine = await machineOf();
  await machine.noteSilence();
  expect(await machine.models()).toBeGreaterThan(0);
  expect(await machine.isSilenceNoted()).toBe(false);
  expect(healedIn(machine)).toBe(1);
  expect(machine.logged.join("\n")).not.toContain(machine.root);
});

test("a conversation opens and runs its message though an agy before it found the password store silent", async () => {
  const machine = await machineOf();
  await machine.noteSilence();
  const connection = machine.connect();
  expect(await connection.open(NEW_CONVERSATION)).toMatchObject({ kind: "opened", isResumed: false });
  expect(await connection.prompt(PROMPT)).toMatchObject(ANSWERED);
  expect(healedIn(machine)).toBe(1);
});

test("a message after a model change runs in the same conversation though the password store went silent", async () => {
  const machine = await machineOf();
  const connection = machine.connect();
  await connection.open(NEW_CONVERSATION);
  await connection.prompt(PROMPT);
  await machine.noteSilence();
  connection.configure({ model: "gemini-4-argon" });
  expect(await connection.prompt(PROMPT)).toMatchObject(ANSWERED);
  expect(await signedOutIn(machine.root)).toBe(1);
  expect(healedIn(machine)).toBe(1);
});

test("a store that stalls several starts in a row is waited out, by the models and by a conversation", async () => {
  const machine = await machineOf();
  await stallStore(machine.root, STARTS - 1);
  expect(await machine.models()).toBeGreaterThan(0);
  await stallStore(machine.root, STARTS - 1);
  expect(await machine.connect().open(NEW_CONVERSATION)).toMatchObject({ kind: "opened" });
  expect(healedIn(machine)).toBe(2);
});

test("a store that never answers is said to be silent, never that no account is signed in", async () => {
  const machine = await machineOf();
  await stallStore(machine.root, Number.POSITIVE_INFINITY);
  const models = await machine.models();
  expect(models).toContain(STORE_SILENT);
  expect(models).not.toContain(NO_ACCOUNT);
  expect(await signedOutIn(machine.root)).toBe(STARTS);
  const opened = await machine.connect().open(NEW_CONVERSATION);
  expect(opened).toMatchObject({ kind: "failed", reason: expect.stringContaining(STORE_SILENT) });
  // The next agy anyone starts asks the store again.
  expect(await machine.isSilenceNoted()).toBe(false);
  expect(healedIn(machine)).toBe(0);
});

test("a person with no account is told to sign in, and the same connection runs their message once they have", async () => {
  const machine = await machineOf();
  const connection = machine.connect();
  await connection.open(NEW_CONVERSATION);
  await layFakeAgy(machine.root, { isSignedOut: true });
  expect(await machine.models()).toContain(NO_ACCOUNT);
  connection.configure({ model: "gemini-4-argon" });
  expect(await connection.prompt(PROMPT)).toMatchObject({
    kind: "refused",
    message: expect.stringContaining(NO_ACCOUNT),
  });
  await layFakeAgy(machine.root, { reply: "Hello." });
  expect(await connection.prompt(PROMPT)).toMatchObject(ANSWERED);
  expect(healedIn(machine)).toBe(0);
});

test("an agy that is signed in again and still does not start is told of in its own words", async () => {
  const machine = await machineOf({ refusal: "disk full" });
  await machine.noteSilence();
  expect(await machine.connect().open(NEW_CONVERSATION)).toEqual({ kind: "failed", reason: "disk full" });
});
