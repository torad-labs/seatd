import { afterAll, expect, test } from "bun:test";
import { controlLine, createLineStream, createSessionHarness } from "./_acp-fake.ts";
import { createFakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { EARLY, said } from "./_acp-transcript-lines.ts";
import type { AcpSessionDeps } from "./acp.types.ts";
import { createSessionMapStore } from "./acp-files.adapter.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * The session map is what lets a bridge-named session resume `agy`'s own conversation, since `agy` knows only its own
 * id. On real files: a map that cannot be saved is said on the log, and a resume that finds no map says on the log why
 * it went on in a new `agy` session, and whether a text handoff went with it, instead of passing for a resume.
 */

const scratchDirs: string[] = [];

afterAll(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => Bun.$`rm -rf ${dir}`.quiet()));
});

/** An `agy` that knows only `agy-own-1`: a resume of any other id is refused, as `agy` refuses one it never saw. */
function ownIdAgy(): ReturnType<typeof createFakeAgy> {
  return createFakeAgy((method, params) => {
    if (method === "reopen" && params.sessionId !== "agy-own-1") {
      return { kind: "refused", message: "Resource not found" };
    }
    if (method === "open" || method === "reopen") {
      return { kind: "result", result: { ...ROSTER_RESULT, sessionId: "agy-own-1" } };
    }
    return { kind: "result", result: {} };
  });
}

async function openedLogs(
  argv: readonly string[],
  options: { readonly sessionsDir: string; readonly transcript?: string | undefined },
): Promise<readonly string[]> {
  const { sessionsDir } = options;
  const logs: string[] = [];
  const log = (line: string): void => {
    logs.push(line);
  };
  const harness = createSessionHarness({
    argv,
    agy: ownIdAgy(),
    ...(options.transcript !== undefined && { existingTranscript: options.transcript }),
  });
  const deps: AcpSessionDeps = {
    ...harness.deps,
    log,
    sessionMap: createSessionMapStore(sessionsDir, { log }),
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.end();
  await running;
  return logs;
}

test("what the map knows of a conversation's servers outlives the turns' writes, and goes with a new conversation", async () => {
  const root = `/tmp/seatd-acp-map-${crypto.randomUUID()}`;
  scratchDirs.push(root);
  const map = createSessionMapStore(`${root}/sessions`);

  await map.write("s-1", { agySessionId: "agy-1", lastSyncedUuid: null, hasPinnedServers: false });
  await map.write("s-1", { agySessionId: "agy-1", lastSyncedUuid: "u-2" });
  expect(await map.read("s-1")).toEqual({
    agySessionId: "agy-1",
    lastSyncedUuid: "u-2",
    hasPinnedServers: false,
  });

  await map.write("s-1", { agySessionId: "agy-2", lastSyncedUuid: "u-3" });
  expect(await map.read("s-1")).toEqual({ agySessionId: "agy-2", lastSyncedUuid: "u-3" });
});

test("a failed map save explains the next cold open; losing the rebuilt map falls back to transcript text", async () => {
  const root = `/tmp/seatd-acp-map-${crypto.randomUUID()}`;
  scratchDirs.push(root);
  const sessionsDir = `${root}/sessions`;
  const map = Bun.file(`${sessionsDir}/acp-map-s-named.json`);
  await Bun.write(sessionsDir, "a file where the sessions folder should be");
  const logs = await openedLogs(["--session-id=s-named"], { sessionsDir });
  expect(
    logs.some((line) =>
      line.startsWith("seatd-pipe: could not save the session map for s-named; a resume will hand over text"),
    ),
  ).toBe(true);

  await Bun.file(sessionsDir).delete();
  const resume = ["--resume=s-named"];
  const reason =
    "seatd-pipe: s-named was not resumed in agy (no record says its conversation s-named was created without MCP servers, which this launcher could not replace); ";
  const empty = await openedLogs(resume, { sessionsDir });
  expect(empty).toContain(`${reason}it starts afresh, with no transcript to hand over`);
  expect(await map.json()).toMatchObject({ agySessionId: "agy-own-1" });

  await map.delete();
  const transcript = said("a", null, EARLY);
  const cold = await openedLogs(resume, { sessionsDir, transcript });
  expect(cold).toContain(`${reason}its transcript is handed over as text`);
  expect(await map.json()).toMatchObject({ agySessionId: "agy-own-1" });
  const warm = await openedLogs(resume, { sessionsDir, transcript });
  expect(warm.some((line) => line.includes("was not resumed"))).toBe(false);
});
