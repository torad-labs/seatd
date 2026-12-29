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
    "second cannot go on yet. This stands in its way:\n" +
      "  workspace /work, held by run first: release refused\n" +
      "    worker (seat worker): still running\n" +
      "It is waiting and goes on by itself as soon as that is free.\n" +
      `To stop what still runs, close what is uncertain and go on now: seatd take second${root}\n` +
      `To give up: seatd cancel second${root}\n` +
      "Took workspace /work, left by run first: release refused\n",
  );
  expect(said.exitCode).toBe(0);
  expect(JSON.parse(said.stdout)).toEqual({ cut: { disposition: "success" }, took: [took] });
  expect(programs.asked).toMatchObject([{ action: "reconcile", id: "second" }, { onHeld: "wait" }]);
  expect(programs.asked.at(0)).not.toHaveProperty("onHeld");
});

test("an unblocked run needs no follow-up and prints no notice", async () => {
  using dir = replayDirectory();
  using programs = service(dir.path, () => ({ cut: { disposition: "success" } }));
  const said = await seatd(dir.path, ["reconcile", "second"]);
  expect(said).toMatchObject({ exitCode: 0, stderr: "" });
  expect(programs.asked).toMatchObject([{ action: "reconcile", id: "second" }]);
});

test("a take that could not stop the tools fails, and says what still holds and the way that is left", async () => {
  using dir = replayDirectory();
  using programs = service(dir.path, () => ({ id: "second", waitingOn: [{ ...holder, tools: [] }] }));
  const said = await seatd(dir.path, ["take", "second"]);
  expect(said.exitCode).not.toBe(0);
  expect(said.stderr).toContain(
    "second is still held. These tools could not be stopped:\n" +
      "  workspace /work, held by run first: release refused\n" +
      "End a tool's seat with: seatd kill SEAT. Then free its workspace with: seatd reset-workspace ABSOLUTE_PATH",
  );
  expect(programs.asked).toMatchObject([{ action: "take", id: "second", onHeld: "take" }]);
});

test("what only an answer frees is said at once, with every way out, and the command does not wait", async () => {
  using dir = replayDirectory();
  const uncertain = {
    batch: "pages",
    slot: "0",
    run: "batch:1",
    reason: "its result is uncertain",
    tools: [],
    isAnswerNeeded: true,
  };
  using programs = service(dir.path, () => ({ id: "pages", slots: [], waitingOn: [uncertain] }));
  const root = ` --root ${Bun.$.escape(dir.path)}`;
  const said = await seatd(dir.path, ["recover", "pages"]);
  expect(said.stderr).toBe(
    "pages cannot go on yet. This stands in its way:\n" +
      "  slot 0 of batch pages (run batch:1) ended uncertain: its result is uncertain\n" +
      "It is not waiting: nothing here comes free by itself.\n" +
      `To stop what still runs, close what is uncertain and go on now: seatd take pages${root}\n` +
      `To close slot 0 as uncertain yourself: seatd abandon pages 0 batch:1${root}\n` +
      `To give up: seatd cancel pages${root}\n`,
  );
  expect(said.exitCode).toBe(0);
  expect(programs.asked).toMatchObject([{ action: "recover", id: "pages" }]);
});

test("a finished answer says what its cleanup left, what runs under it left, and which places stay charged", async () => {
  using dir = replayDirectory();
  const cleanupFault = {
    reason: "release refused",
    held: [{ tool: "worker", seat: "worker", workspace: "/work" }],
  };
  const held = [{ batch: "pages", slot: "0", run: "batch:1", reason: "release refused", tools: [] }];
  const answers: Readonly<Record<string, JsonValue>> = {
    pages: { id: "pages", slots: [], held },
    parent: { cut: { disposition: "success" }, heldBelow: [{ run: "child", cleanupFault }] },
    later: { cut: { disposition: "success" }, cleanupFault: { ...cleanupFault, recoveredAt: 2 } },
  };
  using _programs = service(dir.path, (asked) => {
    if (isJsonObjectValue(asked) && typeof asked.id === "string" && Object.hasOwn(answers, asked.id)) {
      return answers[asked.id] ?? null;
    }
    return { cut: { disposition: "success" }, cleanupFault };
  });
  const root = ` --root ${Bun.$.escape(dir.path)}`;
  expect(await seatd(dir.path, ["reconcile", "second"])).toMatchObject({
    exitCode: 0,
    stderr:
      "Cleanup failed after run second closed: release refused\n" +
      "The run's result stands. Its tools may still be running or holding their workspace:\n" +
      "  worker (seat worker, workspace /work)\n" +
      `To stop them and free what they hold: seatd take second${root}\n`,
  });
  expect(await seatd(dir.path, ["reconcile", "later"])).toMatchObject({
    exitCode: 0,
    stderr:
      "Cleanup failed after run later closed: release refused\n" +
      "It was finished later: the run's tools are stopped and hold nothing.\n",
  });
  expect(await seatd(dir.path, ["reconcile", "parent"])).toMatchObject({
    exitCode: 0,
    stderr:
      "Runs that parent started closed with a failed cleanup, and their tools may still be running:\n" +
      "  run child: release refused\n" +
      "    worker (seat worker, workspace /work)\n" +
      `To stop them and free what they hold: seatd take parent${root}\n`,
  });
  expect(await seatd(dir.path, ["recover", "pages"])).toMatchObject({
    exitCode: 0,
    stderr:
      "Batch pages: failed cleanups keep these places charged:\n" +
      "  slot 0 of batch pages (run batch:1): release refused\n" +
      `To stop their tools and free the places: seatd take pages${root}\n`,
  });
});
