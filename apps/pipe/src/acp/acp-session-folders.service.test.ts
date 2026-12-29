import { expect, test } from "bun:test";
import { NEON } from "./_acp-adopt-helpers.ts";
import { type ScriptedAgy, scriptedAgy, startingInTurn, turnResults, userLine } from "./_acp-config-scene.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  parsedRecord,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * The person gives a running session one more folder, or moves it to another: the next message goes on in an `agy`
 * started there, the transcript is where Desktop looks for it, and a folder the person does not trust yet is asked
 * about, never entered. Each request is answered as Claude Code answers it.
 */

const LAUNCHED_IN = "/workspace/project";
const OTHER = "/workspace/other";
const UNTRUSTED = "/downloads/unpacked";
const FOLDERS: ReadonlySet<string> = new Set([
  LAUNCHED_IN,
  OTHER,
  UNTRUSTED,
  "/data/launch",
  "/data/notes",
  "/workspace/other/notes",
]);

interface FolderWorld {
  readonly agy: ScriptedAgy;
  readonly transcript: readonly string[];
  /** The folder the session's files were moved to, each time. */
  readonly movedTo: readonly string[];
  /** Why its files cannot be moved, while there is a reason. */
  unmovable: string | undefined;
  /** What Desktop is answered. */
  ask(id: string, request: JsonRecord): Promise<JsonRecord | undefined>;
  message(uuid: string): Promise<void>;
}

/** What `agy` was asked to be started with, by its opening and by each change since. */
function settingsAsked(world: FolderWorld): readonly JsonRecord[] {
  return world.agy.calls.filter(({ method }) => method === "configure").map(({ params }) => params);
}

/** How many messages `agy` was given. */
function promptsGiven(world: FolderWorld): number {
  return world.agy.calls.filter(({ method }) => method === "prompt").length;
}

async function inSession(
  body: (world: FolderWorld) => Promise<void>,
  args: readonly string[] = [],
): Promise<void> {
  const agy = scriptedAgy();
  const harness = createSessionHarness({ argv: [`--model=${NEON}`, ...args], agy });
  const stdin = createLineStream();
  const movedTo: string[] = [];
  const world: FolderWorld = {
    agy,
    transcript: harness.transcriptLines,
    movedTo,
    unmovable: undefined,
    ask: async (id: string, request: JsonRecord): Promise<JsonRecord | undefined> => {
      stdin.push(controlLine(id, request));
      await waitUntil(() => findControlReply(harness.emitted, id) !== undefined, `the answer to ${id}`);
      return recordField(findControlReply(harness.emitted, id), "response");
    },
    message: async (uuid: string): Promise<void> => {
      const before = turnResults(harness.emitted).length;
      stdin.push(userLine(uuid));
      await waitUntil(() => turnResults(harness.emitted).length > before, `the end of ${uuid}`);
    },
  };
  const workFolders = {
    find: (path: string, from: string): Promise<string | undefined> => {
      let named = path;
      if (!path.startsWith("/")) {
        named = `${from}/${path}`;
      }
      return Promise.resolve([...FOLDERS].find((folder) => folder === named));
    },
    isTrusted: (folder: string): Promise<boolean> => Promise.resolve(folder !== UNTRUSTED),
    moveSession: (_sessionId: string, folder: string): void => {
      if (world.unmovable !== undefined) {
        throw new Error(world.unmovable);
      }
      movedTo.push(folder);
    },
  };
  const running = runAcpSession({ ...startingInTurn(harness, [agy]), workFolders }, stdin.iterable);
  await world.ask("init", { subtype: "initialize" });
  await world.message("u-0");
  await body(world);
  stdin.end();
  await running;
}

function addOf(path: string): JsonRecord {
  return wireObject([
    ["subtype", "add_directory"],
    ["mount_path", path],
  ]);
}

function moveOf(path: string, more: readonly (readonly [string, JsonValue])[] = []): JsonRecord {
  return wireObject([["subtype", "set_cwd"], ["path", path], ...more]);
}

test("a folder added to the session is one agy is started with from the next message, asked for once or twice", async () => {
  await inSession(
    async (world) => {
      expect(await world.ask("already-launched", addOf("/data/launch"))).toMatchObject({
        subtype: "success",
      });
      expect(settingsAsked(world)).toEqual([]);
      expect(await world.ask("add", addOf("/data/notes"))).toMatchObject({ subtype: "success" });
      expect(await world.ask("again", addOf("/data/notes"))).toMatchObject({ subtype: "success" });
      expect(settingsAsked(world)).toEqual([
        { cwd: LAUNCHED_IN, folders: ["/data/launch", "/workspace/shared", "/data/notes"], serversOff: [] },
      ]);
    },
    ["--add-dir", "/data/launch", "--add-dir", "../shared"],
  );
});

test("a folder that is not there is not added, and the answer says which it looked for", async () => {
  await inSession(async (world) => {
    const answer = await world.ask("add", addOf("/data/gone"));
    expect(answer?.subtype).toBe("error");
    expect(answer?.error).toContain("/data/gone");
    expect((await world.ask("none", { subtype: "add_directory" }))?.error).toContain("mount_path");
    expect(settingsAsked(world)).toEqual([]);
  });
});

test("a session moved to another folder goes on there, its transcript and what Desktop is told with it", async () => {
  await inSession(async (world) => {
    const pending: (() => void)[] = [];
    world.agy.connection.atIdle = (apply: () => void): void => {
      pending.push(apply);
    };
    const away = world.ask("away", moveOf(OTHER));
    const added = world.ask("add-running", addOf("notes"));
    const back = world.ask("back", moveOf(LAUNCHED_IN));
    const expectedChanges = [away, added, back].length;
    await waitUntil(() => pending.length === expectedChanges);
    // Sent after the moves: it waits for them, so agy is not given it in the folder the person left.
    const given = promptsGiven(world);
    const later = world.message("later");
    await world.ask("while-busy", { subtype: "get_settings" });
    expect(promptsGiven(world)).toBe(given);
    expect(settingsAsked(world)).toEqual([]);
    expect(world.movedTo).toEqual([]);
    for (const apply of pending) {
      apply();
    }
    await later;
    expect(promptsGiven(world)).toBe(given + 1);
    expect((await away)?.response).toMatchObject({ cwd: OTHER, changed: true });
    expect(await added).toMatchObject({ subtype: "success" });
    expect((await back)?.response).toMatchObject({ cwd: LAUNCHED_IN, changed: true });
    expect(world.movedTo).toEqual([OTHER, LAUNCHED_IN]);
    expect(settingsAsked(world).at(-1)).toEqual({
      cwd: LAUNCHED_IN,
      folders: ["/workspace/other/notes"],
      serversOff: [],
    });
    world.agy.connection.atIdle = (apply: () => void): void => apply();
    const moved = await world.ask("move", moveOf(OTHER));
    expect(moved?.response).toMatchObject({ status: "ok", cwd: OTHER, changed: true });
    // Asked again, it is there already, and nothing is moved or started again.
    const again = await world.ask("again", moveOf(OTHER));
    expect(again?.response).toMatchObject({ status: "ok", cwd: OTHER, changed: false });
    expect(settingsAsked(world)).toHaveLength(expectedChanges + 1);
    expect(world.movedTo).toEqual([OTHER, LAUNCHED_IN, OTHER]);
    await world.message("u-1");
    // A transcript line says the folder it was written in.
    const written = world.transcript
      .map((line) => parsedRecord(line)?.cwd)
      .filter((cwd) => cwd !== undefined);
    expect([written[0], written.at(-1)]).toEqual([LAUNCHED_IN, OTHER]);
  });
});

test("a move to a folder the person does not trust asks them first, and goes there once they said so of that folder", async () => {
  await inSession(async (world) => {
    const asked = await world.ask("move", moveOf(UNTRUSTED));
    expect(asked?.response).toEqual({ status: "needs_trust", directory: UNTRUSTED });
    const ofAnother = moveOf(UNTRUSTED, [
      ["trust_accepted", true],
      ["trusted_directory", OTHER],
    ]);
    expect((await world.ask("other", ofAnother))?.response).toMatchObject({ status: "needs_trust" });
    expect(world.movedTo).toEqual([]);
    const accepted = moveOf(UNTRUSTED, [
      ["trust_accepted", true],
      ["trusted_directory", UNTRUSTED],
    ]);
    expect((await world.ask("trusted", accepted))?.response).toMatchObject({ status: "ok", cwd: UNTRUSTED });
    expect(world.movedTo).toEqual([UNTRUSTED]);
  });
});

test("a move that cannot be made says why and leaves the session where it is, for the person to try again", async () => {
  await inSession(async (world) => {
    expect((await world.ask("gone", moveOf("/workspace/gone")))?.response).toMatchObject({
      status: "rejected",
      reason: "not_found",
    });
    expect((await world.ask("hidden", moveOf(`${OTHER}\u200b`)))?.response).toMatchObject({
      status: "rejected",
      reason: "unsafe_path",
    });
    world.unmovable = "a transcript is already there; move it away first";
    const taken = await world.ask("taken", moveOf(OTHER));
    expect(taken).toMatchObject({ subtype: "error", error: expect.stringContaining("already there") });
    expect(settingsAsked(world)).toEqual([]);
    world.unmovable = undefined;
    expect((await world.ask("retry", moveOf(OTHER)))?.response).toMatchObject({
      status: "ok",
      changed: true,
    });
  });
});
