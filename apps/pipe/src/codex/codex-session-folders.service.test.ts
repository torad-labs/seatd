import { expect, test } from "bun:test";
import type { JsonRecord } from "../acp/acp.types.ts";
import { FOLDERS_APPLIED } from "../acp/acp-desktop-commands.policy.ts";
import { recordField } from "../acp/acp-json.policy.ts";
import {
  ask,
  beginTurn,
  closeWorld,
  endTurn,
  lastCodex,
  openRestartWorld,
  runTurn,
} from "./_codex-restart-world.ts";

/*
 * The folders a person lets a Codex session work in: moved, added or allowed through the permissions setting, each
 * reaches Codex with the next turn and is sent once. The session's settings are read back as they are held.
 */

function sandboxWith(...writableRoots: string[]): JsonRecord {
  return { type: "workspaceWrite", writableRoots };
}

test("a session moved to another folder works there from the next turn, and still does after a restart", async () => {
  const world = await openRestartWorld();
  world.folders.add("/work/second");
  await beginTurn(world, "Here");
  const moved = await ask(world, { subtype: "set_cwd", path: "/work/second" });
  expect(moved.response).toMatchObject({ status: "ok", cwd: "/work/second", changed: true });
  await endTurn(world);
  const again = await ask(world, { subtype: "set_cwd", path: "/work/second" });
  expect(again.response).toMatchObject({ status: "ok", changed: false });
  expect(world.filesMovedTo).toEqual(["/work/second"]);

  expect(await runTurn(world, "There")).toMatchObject({
    cwd: "/work/second",
    sandboxPolicy: { type: "workspaceWrite" },
  });
  const next = await runTurn(world, "Still there");
  expect([next.cwd, next.sandboxPolicy]).toEqual([undefined, undefined]);
  expect(world.started).toHaveLength(1);

  await ask(world, { subtype: "mcp_reconnect", serverName: "one" });
  const resumed = lastCodex(world).calls.find((call) => call.method === "thread/resume");
  expect(resumed?.params.cwd).toBe("/work/second");
  await closeWorld(world);
});

test("a move to a folder that is not there is answered as one, and the session stays", async () => {
  const world = await openRestartWorld();
  const answer = await ask(world, { subtype: "set_cwd", path: "/work/gone" });
  expect(answer.response).toMatchObject({ status: "rejected", reason: "not_found" });
  expect((await runTurn(world, "Here")).cwd).toBeUndefined();
  await closeWorld(world);
});

test("a session whose transcript cannot be moved stays where it is, and is told why", async () => {
  const world = await openRestartWorld();
  world.folders.add("/work/second");
  world.unmovable = "a transcript is already there";
  const move = { subtype: "set_cwd", path: "/work/second" };
  expect(await ask(world, move)).toMatchObject({
    subtype: "error",
    error: "set_cwd: a transcript is already there",
  });
  expect((await runTurn(world, "Here")).cwd).toBeUndefined();
  world.unmovable = undefined;
  expect((await ask(world, move)).response).toMatchObject({ status: "ok", changed: true });
  expect((await runTurn(world, "There")).cwd).toBe("/work/second");
  await closeWorld(world);
});

test("folders added at launch and later are writable together, from the next turn and in a mode that writes", async () => {
  const world = await openRestartWorld(["--add-dir", "/data/launch", "--add-dir", "../shared"]);
  const atLaunch = ["/data/launch", "/work/shared"];
  expect((await runTurn(world, "Look there")).sandboxPolicy).toEqual(sandboxWith(...atLaunch));
  world.folders.add("/data/more");
  const add = { subtype: "add_directory", ...Object.fromEntries([["mount_path", "/data/more"]]) };
  expect(await ask(world, add)).toMatchObject({ subtype: "success" });
  await ask(world, add);
  const all = sandboxWith(...atLaunch, "/data/more");
  expect((await runTurn(world, "Write there")).sandboxPolicy).toEqual(all);
  expect((await runTurn(world, "And again")).sandboxPolicy).toBeUndefined();

  await ask(world, { subtype: "set_permission_mode", mode: "plan" });
  expect((await runTurn(world, "Plan")).sandboxPolicy).toEqual({ type: "readOnly" });
  await ask(world, { subtype: "set_permission_mode", mode: "default" });
  expect((await runTurn(world, "Do it")).sandboxPolicy).toEqual(all);
  // A Codex restarted for a connector opens with none of them, and is given them with its first turn.
  await ask(world, { subtype: "mcp_reconnect", serverName: "one" });
  expect((await runTurn(world, "Once more")).sandboxPolicy).toEqual(all);
  await closeWorld(world);
});

test("a permissions write's folders replace the ones before, and a rule Codex does not enforce is never said to hold", async () => {
  const world = await openRestartWorld();
  const allow = (permissions: JsonRecord): ReturnType<typeof ask> =>
    ask(world, { subtype: "apply_flag_settings", settings: { permissions } });
  expect(await allow({ additionalDirectories: ["/data/a", "~/notes"] })).toMatchObject({
    subtype: "success",
  });
  expect((await runTurn(world, "Both")).sandboxPolicy).toEqual(sandboxWith("/data/a", "/home/person/notes"));
  // A rule form the translator cannot read is no reason to withhold the folder beside it.
  const allowed = {
    additionalDirectories: ["/data/b"],
    allow: ["Bash(git * main)", "Read(src/**)"],
    deny: [],
  };
  expect(await allow(allowed)).toMatchObject({ subtype: "success" });
  expect((await runTurn(world, "One")).sandboxPolicy).toEqual(sandboxWith("/data/b"));
  for (const [rules, named] of [
    [{ deny: ["Read(//data/c/key.pem)"] }, "the write's deny rules are not in force"],
    [{ allow: ["Bash"], ask: ["WebFetch"] }, "the write's ask rules are not in force"],
    [{ ask: ["WebFetch"], deny: ["Bash"] }, "the write's ask, deny rules are not in force"],
    [
      { deny: ["Bash"], disableBypassPermissionsMode: "disable" },
      "the write's deny, disableBypassPermissionsMode rules are not in force",
    ],
  ] as const) {
    const folder = `/data/${Object.keys(rules).join("-")}`;
    const answer = await allow({ additionalDirectories: [folder], ...rules });
    expect(answer.subtype, named).toBe("error");
    expect(answer.error, named).toContain(named);
    expect(answer.error, named).toContain("folders were applied");
    // The launcher keeps such a write for the next program (`pipe-codex-scope-replay.service.integration.test.ts`).
    expect(answer[FOLDERS_APPLIED], named).toBe(true);
    expect(JSON.stringify(answer), named).not.toContain("key.pem");
    expect((await runTurn(world, named)).sandboxPolicy, named).toEqual(sandboxWith(folder));
  }
  // A folder that names no absolute place is left out, named in the reply by its kind, and the one beside it applied.
  const partly = await allow({ additionalDirectories: ["data", "/data/d"] });
  expect(partly).toMatchObject({ subtype: "success" });
  expect(JSON.stringify(partly)).toContain("not applied as written inside: additionalDirectories.");
  expect((await runTurn(world, "Readable")).sandboxPolicy).toEqual(sandboxWith("/data/d"));
  await allow({ additionalDirectories: [] });
  expect((await runTurn(world, "None")).sandboxPolicy).toEqual({ type: "workspaceWrite" });
  await closeWorld(world);
});

test("the settings read back are the ones in effect, and say Ultracode cannot run", async () => {
  const world = await openRestartWorld();
  await ask(world, { subtype: "apply_flag_settings", settings: { effortLevel: "high", ultracode: true } });
  await ask(world, { subtype: "set_model", model: "claude-oai--6.2-astra" });
  await ask(world, { subtype: "set_permission_mode", mode: "acceptEdits" });
  const settings = recordField(await ask(world, { subtype: "get_settings" }), "response");
  expect(settings).toMatchObject({
    applied: {
      model: "claude-oai--6.2-astra",
      effort: "high",
      permissionMode: "acceptEdits",
      ultracode: false,
      ultracodeAvailable: false,
    },
    effective: { model: "claude-oai--6.2-astra", effortLevel: "high" },
  });
  await closeWorld(world);
});
