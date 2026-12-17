import { afterAll, expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import { stopNamed, stopsUnder } from "./_acp-launch-stops-scene.ts";
import {
  announcedCommand,
  commandCall,
  heard,
  inScene,
  isProcessRunning,
  type Launched,
  launchCall,
  runHook,
  type Scene,
  STEP,
} from "./_acp-launch-witness-scene.ts";
import { endOwned, ownFolder } from "./_acp-owned-processes.ts";
import type { WitnessLaunches } from "./acp-command-stop.adapter.ts";
import { recordedLaunchOf } from "./acp-launch-witness.adapter.ts";

/*
 * The two writers of a launch's records with their real parts: the hook this program runs as, which writes a call's
 * binding, and the shell shim on PATH, which has this program write its arrival. Each writes a private record or
 * nothing (`private-record.adapter.ts`): where a record's place holds something that is not one, the write is
 * refused without waiting, nothing else is written, and no stop is made of that launch. What a refusal left running
 * is asked of the system (`isProcessRunning`), and what it left unwritten is read from the files themselves.
 */

afterAll(endOwned);

const PLAIN = { isScheduleDenied: false };
const SERVE = "echo ready; exec sleep 600";
/** A stop given this long always sees a command end that does end, and answers as soon as it has. */
const UNTIL_SEEN_MS = 60_000;
const KEPT = "kept\n";
const OWNER_ONLY = "600";
const LAST_WORD = /\S+$/u;

type StandIn = "link" | "pipe";

const NOT_RECORDS: readonly { readonly label: string; readonly kind: StandIn }[] = [
  { label: "a link to another file", kind: "link" },
  { label: "a pipe", kind: "pipe" },
];

function stopsOf(scene: Scene): WitnessLaunches {
  return stopsUnder({ witnessDir: scene.witness.dir, facts: hostProcesses, observeMs: UNTIL_SEEN_MS });
}

/** One call as `agy` makes it, once its job has said it is under way. */
async function serving(scene: Scene, callId: string): Promise<Launched> {
  const child = await launchCall(scene, { callId, command: SERVE });
  await heard(child).until("ready");
  return child;
}

/** A private file of the test's own, outside every witness folder, and how to read what it holds now. */
async function another(): Promise<{ readonly path: string; text(): Promise<string>; end(): void }> {
  const dir = `/tmp/seatd-record-writes-test-${crypto.randomUUID()}`;
  const end = ownFolder(dir);
  const path = `${dir}/other`;
  await Bun.write(path, KEPT);
  await Bun.$`chmod ${OWNER_ONLY} ${path}`.quiet();
  return { path, text: () => Bun.file(path).text(), end };
}

/** Puts what is not a record where one is written: a link to `other`, or a pipe nobody reads. */
async function standIn(kind: StandIn, at: { readonly path: string; readonly other: string }): Promise<void> {
  await Bun.$`rm -f ${at.path}`.quiet();
  if (kind === "link") {
    await Bun.$`ln -s ${at.other} ${at.path}`.quiet();
    return;
  }
  await Bun.$`mkfifo -m ${OWNER_ONLY} ${at.path}`.quiet();
}

/** Where the hook writes the binding of a call's own id, as `launch-witness-files.adapter.ts` names it. */
function bindingPathOf(dir: string, callId: string): string {
  return `${dir}/names/call.${new Bun.CryptoHasher("sha256").update(callId).digest("hex")}`;
}

/** The invocation token the hook attached to a command: the last word of the line it put first. */
function tokenOf(command: string): string {
  const [first] = command.split("\n");
  const token = LAST_WORD.exec(first ?? "")?.[0];
  if (token === undefined) {
    throw new Error("the hook attached no token to the command");
  }
  return token;
}

/** What a stop of `name` came to: its outcome, or `unread` when the launch's record could not be read at all. */
async function stopOutcome(stops: WitnessLaunches, name: string): Promise<string> {
  try {
    return (await stopNamed(stops, name)).outcome;
  } catch (error: unknown) {
    if (error instanceof Error) {
      return "unread";
    }
    throw error;
  }
}

/** The answers that say nothing was signalled and nothing is known of the launch. */
const NO_AUTHORITY = ["unidentified", "unread"];

test("an ordinary launch is recorded by both writers, and its command is stopped", async () => {
  await inScene(PLAIN, async (scene) => {
    const child = await serving(scene, "call-plain");
    const { dir } = scene.witness;
    expect(recordedLaunchOf(dir, "call-plain")).toMatchObject({
      identity: { kind: "one", pid: child.pid },
      names: expect.arrayContaining(["call-plain"]),
    });
    expect((await stopNamed(stopsOf(scene), "call-plain")).outcome).toBe("stopped");
    await child.exited;
    expect(isProcessRunning(child.pid)).toBe(false);
  });
});

test.each(NOT_RECORDS)(
  "the hook records no binding where $label stands: it answers at once, writes nothing else, and no stop is made of the call",
  async ({ kind }) => {
    await inScene(PLAIN, async (scene) => {
      const other = await another();
      try {
        const { dir } = scene.witness;
        const neighbour = await serving(scene, "call-neighbour");
        const recordedBefore = recordedLaunchOf(dir, "call-neighbour");
        await standIn(kind, { path: bindingPathOf(dir, "call-refused"), other: other.path });
        // The hook answering at all is its not having waited on what stands there.
        const reply = await runHook(scene.witness, {
          ...commandCall("call-refused", SERVE),
          stepIdx: STEP + 1,
        });
        expect(reply.decision).toBe("deny");
        expect(await other.text()).toBe(KEPT);
        const stops = stopsOf(scene);
        expect(NO_AUTHORITY).toContain(await stopOutcome(stops, "call-refused"));
        // The launch beside it is as it was recorded, still runs, and is still the one its own stop ends.
        expect(recordedLaunchOf(dir, "call-neighbour")).toEqual(recordedBefore);
        expect(isProcessRunning(neighbour.pid)).toBe(true);
        expect((await stopNamed(stops, "call-neighbour")).outcome).toBe("stopped");
        await neighbour.exited;
      } finally {
        other.end();
      }
    });
  },
);

test.each(NOT_RECORDS)(
  "the shim's arrival is not recorded where $label stands: the command starts at once, nothing else is written, and no stop is made of it",
  async ({ kind }) => {
    await inScene(PLAIN, async (scene) => {
      const other = await another();
      try {
        const { dir } = scene.witness;
        const neighbour = await serving(scene, "call-neighbour");
        const command = await announcedCommand(scene.witness, {
          ...commandCall("call-refused", SERVE),
          stepIdx: STEP + 1,
        });
        await standIn(kind, { path: `${dir}/launches/${tokenOf(command)}`, other: other.path });
        const child = scene.launch(command);
        // The command saying it runs is its shim not having waited on what stands there.
        await heard(child).until("ready");
        expect(await other.text()).toBe(KEPT);
        const stops = stopsOf(scene);
        expect(NO_AUTHORITY).toContain(await stopOutcome(stops, "call-refused"));
        expect(isProcessRunning(child.pid)).toBe(true);
        expect(isProcessRunning(neighbour.pid)).toBe(true);
        expect((await stopNamed(stops, "call-neighbour")).outcome).toBe("stopped");
        await neighbour.exited;
      } finally {
        other.end();
      }
    });
  },
);

test("an arrival is recorded only for an invocation the hook announced: a token it never gave records nothing", async () => {
  await inScene(PLAIN, async (scene) => {
    const { dir } = scene.witness;
    const command = await announcedCommand(scene.witness, commandCall("call-known", SERVE));
    const given = tokenOf(command);
    const never = crypto.randomUUID();
    const child = scene.launch(command.replace(given, never));
    await heard(child).until("ready");
    expect(await Bun.file(`${dir}/launches/${never}`).exists()).toBe(false);
    expect(recordedLaunchOf(dir, "call-known")?.identity.kind).toBe("unidentified");
    expect((await stopNamed(stopsOf(scene), "call-known")).outcome).toBe("unidentified");
    expect(isProcessRunning(child.pid)).toBe(true);
  });
});
