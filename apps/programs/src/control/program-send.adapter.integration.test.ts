import { expect, test } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { standIn } from "../run/_daemon-stand-in.ts";

const holder = {
  run: "first",
  workspace: "/work",
  reason: "release refused",
  tools: [{ tool: "worker", seat: "worker", state: "alive" }],
};

interface Said {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs the program client as a person does, against the program socket in `root`. */
async function seatd(root: string, words: readonly string[]): Promise<Said> {
  const entry = `${import.meta.dir}/../main.ts`;
  const child = Bun.spawn([process.execPath, "--no-install", entry, "client", "--root", root, ...words], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
}

/** A program service that answers each request with `answer`, and keeps what it was asked. */
function service(root: string, answer: (asked: JsonValue) => JsonValue): Disposable & { asked: JsonValue[] } {
  const asked: JsonValue[] = [];
  return Object.assign(
    standIn(root, [MANAGED_CAPABILITY.peerAuthority], {
      program: (request: JsonValue) => {
        asked.push(request);
        return Promise.resolve(answer(request));
      },
    }),
    { asked },
  );
}

test("a run that stands behind a failed cleanup is told what holds it and what can be done, then waits", async () => {
  using dir = replayDirectory();
  const took = { workspace: "/work", run: "first", reason: "release refused" };
  using programs = service(dir.path, (asked) => {
    if (isJsonObjectValue(asked) && asked.onHeld === "wait") {
      return { cut: { disposition: "success" }, took: [took] };
    }
    return { id: "second", waitingOn: [holder] };
  });
  const root = ` --root ${Bun.$.escape(dir.path)}`;
  const said = await seatd(dir.path, ["reconcile", "second"]);
  expect(said.stderr).toBe(
    "second cannot go on yet. Failed cleanups still hold what it needs:\n" +
      "  workspace /work, held by run first: release refused\n" +
      "    worker (seat worker): still running\n" +
      "It is waiting and goes on by itself as soon as that is free.\n" +
      `To stop those tools and go on now: seatd take second${root}\n` +
      `To give up: seatd cancel second${root}\n` +
      "Took workspace /work, left by run first: release refused\n",
  );
  expect(said.exitCode).toBe(0);
  expect(JSON.parse(said.stdout)).toEqual({ cut: { disposition: "success" }, took: [took] });
  expect(programs.asked).toMatchObject([{ action: "reconcile", id: "second" }, { onHeld: "wait" }]);
  expect(programs.asked.at(0)).not.toHaveProperty("onHeld");
});

test("a run that stands behind nothing is asked once and told nothing", async () => {
  using dir = replayDirectory();
  using programs = service(dir.path, () => ({ cut: { disposition: "success" } }));
  const said = await seatd(dir.path, ["reconcile", "second"]);
  expect(said).toMatchObject({ exitCode: 0, stderr: "" });
  expect(programs.asked).toHaveLength(1);
});

test("a take that could not stop the tools fails, and says what still holds and the way that is left", async () => {
  using dir = replayDirectory();
  using programs = service(dir.path, () => ({ id: "second", waitingOn: [{ ...holder, tools: [] }] }));
  const said = await seatd(dir.path, ["take", "second"]);
  expect(said.exitCode).not.toBe(0);
  expect(said.stderr).toContain(
    "second is still held. These tools could not be stopped:\n" +
      "  workspace /work, held by run first: release refused\n" +
      "Stop them by hand, then free a workspace with: seatd reset-workspace ABSOLUTE_PATH",
  );
  expect(programs.asked).toMatchObject([{ action: "take", id: "second", onHeld: "take" }]);
});

test("a finished answer says what its cleanup left, and a batch which places stay charged", async () => {
  using dir = replayDirectory();
  const cleanupFault = {
    reason: "release refused",
    held: [{ tool: "worker", seat: "worker", workspace: "/work" }],
  };
  const held = [{ batch: "pages", slot: "0", run: "batch:1", reason: "release refused", tools: [] }];
  using _programs = service(dir.path, (asked) => {
    if (isJsonObjectValue(asked) && asked.id === "pages") {
      return { id: "pages", slots: [], held };
    }
    return { cut: { disposition: "success" }, cleanupFault };
  });
  expect(await seatd(dir.path, ["reconcile", "second"])).toMatchObject({
    exitCode: 0,
    stderr:
      "Cleanup failed after run second closed: release refused\n" +
      "The run's result stands. Its tools may still be running or holding their workspace:\n" +
      "  worker (seat worker, workspace /work)\n",
  });
  expect(await seatd(dir.path, ["recover", "pages"])).toMatchObject({
    exitCode: 0,
    stderr:
      "Batch pages: failed cleanups keep these places charged:\n" +
      "  slot 0 of batch pages (run batch:1): release refused\n" +
      `To stop their tools and free the places: seatd take pages --root ${Bun.$.escape(dir.path)}\n`,
  });
});
