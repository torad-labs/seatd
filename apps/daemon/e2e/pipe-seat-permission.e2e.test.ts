import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { awaitValue } from "./_awaits.ts";
import { type JsonReply, jsonOf, LONG_TEST_TIMEOUT_MS, seatdDriven } from "./_cli.ts";
import { createFleetWorld } from "./_fleet.ts";
import { desktopInboxScene, type InboxScene, linesRead, startDesktopTurn } from "./_pipe-desktop.ts";

/*
 * A request to use a tool on a Claude Desktop Code session, allowed or denied from outside Desktop, through the real
 * launcher, daemon and `seatd answer`. Until January 2027 seatd only counted such a request: nothing but Desktop's own
 * window could answer it, so an approval asked for on a phone waited for somebody at the desk. An answer names the
 * request, its tool call and that call's fingerprint, and reaches that request alone.
 */

interface Asked {
  readonly request: string;
  readonly id: string;
  readonly name: string;
  readonly input: Readonly<Record<string, string>>;
}

const SESSION = "5e55a0f0-0000-4000-8000-000000000021";
const DESKTOP_ID = "local_5e55a0f0-0000-4000-8000-000000000021";
const INPUT = { marker: "synthetic", path: "/nowhere/at/all" };
const ASKED: Asked = { request: "req-perm-1", id: "toolu_perm_1", name: "FixtureOnly", input: INPUT };
const SIBLING: Asked = { ...ASKED, request: "req-perm-2", id: "toolu_perm_2", input: { marker: "another" } };
/** A line the program writes while it still runs, after every answer: what Desktop is told past it, it is told at the end. */
const STILL_RUNNING = { type: "system", subtype: "still-running" } as const;
/** What each decision gives the program beside the decision: the call's own input back, or nothing of it. */
const GIVEN = { allow: { updatedInput: INPUT }, deny: {} } as const;

const world = createFleetWorld();
afterEach(world.runAll);

/**
 * The fingerprint of a call, worked out here from what the prompt shows and not by the product's own function: the
 * tool, the call's id and its exact input, and nothing for the message and the form only a connector's question has.
 */
function fingerprintOf({ name, id, input }: Asked): string {
  const parts = [name, id, input].map((part) => JSON.stringify(part));
  return new Bun.CryptoHasher("sha256").update(`[${parts.join(",")},null,null]`).digest("hex");
}

/** `seatd answer desk ...` with the request, tool call and fingerprint of `asked`, changed by `over`. */
async function answer(
  scene: InboxScene,
  decision: "--allow" | "--deny",
  named: Partial<Record<"request" | "id" | "fingerprint", string>> & { readonly asked?: Asked } = {},
): Promise<JsonReply> {
  const asked = named.asked ?? ASKED;
  const { request, id, fingerprint } = { ...asked, fingerprint: fingerprintOf(asked), ...named };
  const words = ["--request", request, "--tool-use", id, "--fingerprint", fingerprint, decision, "--json"];
  return jsonOf(await seatdDriven(scene.daemon, ["answer", "desk", ...words]));
}

/** Has the session's program write `line` on its output, as Claude Code writes a line of its own. */
function says(scene: InboxScene, line: Readonly<Record<string, unknown>>): Promise<void> {
  return scene.desktop.write(JSON.stringify({ type: "stand_in", do: "say", line }));
}

/** The program's request for leave to make one call, as Claude Code asks Desktop. */
function askOf({ request, id, name, input }: Asked): Readonly<Record<string, unknown>> {
  const call = Object.fromEntries([
    ["tool_name", name],
    ["tool_use_id", id],
  ]);
  return {
    type: "control_request",
    ...Object.fromEntries([["request_id", request]]),
    request: { subtype: "can_use_tool", ...call, input },
  };
}

/** A session in a turn of Desktop's own that asked leave for each of `asks`, once its launcher follows them all. */
async function asking(...asks: readonly Asked[]): Promise<InboxScene> {
  const scene = await desktopInboxScene(world, SESSION, DESKTOP_ID);
  await startDesktopTurn(scene.daemon, scene.desktop);
  for (const asked of asks) {
    await says(scene, askOf(asked));
    // The launcher follows a request once an answer with another call's fingerprint is told so, and not before.
    await awaitValue(
      scene.daemon,
      async () => {
        const reply = await answer(scene, "--deny", { asked, fingerprint: "not-the-fingerprint" });
        if (reply.reason?.includes("fingerprint differs") === true) {
          return true;
        }
      },
      { what: `the launcher following ${asked.request}` },
    );
  }
  return scene;
}

/** What the program read that answers a request of its own: each control response, parsed. */
function answersRead(stdout: string): readonly Readonly<Record<string, unknown>>[] {
  return linesRead(stdout).filter((line) => line.type === "control_response");
}

/**
 * The requests Desktop was told are over: `live` while the program still ran, and `atEnd` once it had ended, when the
 * launcher closes for Desktop whatever the program still asked.
 */
function closedForDesktop(stdout: string): {
  readonly live: readonly unknown[];
  readonly atEnd: readonly unknown[];
} {
  const lines = stdout.split("\n");
  const ended = lines.indexOf(JSON.stringify(STILL_RUNNING));
  if (ended === -1) {
    throw new Error("the program never said it still ran");
  }
  const closed = (part: readonly string[]): unknown[] =>
    part
      .filter((line) => line.startsWith('{"type":"control_cancel_request"'))
      .map((line) => JSON.parse(line).request_id);
  return { live: closed(lines.slice(0, ended)), atEnd: closed(lines.slice(ended)) };
}

test.each([
  ["--allow", "allow"],
  ["--deny", "deny"],
] as const)(
  "%s reaches the one request it names, once, and Desktop's prompt is closed",
  async (decision, behavior) => {
    const scene = await asking(ASKED, SIBLING);
    const reply = await answer(scene, decision);
    expect(reply).toMatchObject({
      ok: true,
      command: "answer",
      result: {
        kind: "answerPermission",
        status: "answered",
        seat: "desk",
        requestId: ASKED.request,
        toolUseId: ASKED.id,
        behavior,
      },
    });
    // The same answer again, and the other decision, find nothing left to answer.
    for (const again of ["--allow", "--deny"] as const) {
      expect(await answer(scene, again), again).toMatchObject({ ok: false, error: "NOT_PENDING" });
    }

    await says(scene, STILL_RUNNING);
    const { code, stdout } = await scene.desktop.end();
    expect(code).toBe(0);
    const written = answersRead(stdout);
    expect(written).toHaveLength(1);
    expect(written[0]?.response).toMatchObject({
      subtype: "success",
      ...Object.fromEntries([["request_id", ASKED.request]]),
      response: { behavior, ...GIVEN[behavior], ...Object.fromEntries([["toolUseID", ASKED.id]]) },
    });
    // Desktop is told to close the prompt that was answered. The one the program still asks stays open until it ends.
    expect(closedForDesktop(stdout)).toEqual({ live: [ASKED.request], atEnd: [SIBLING.request] });
    // Nothing was put to the program as words.
    expect(linesRead(stdout).filter((line) => line.type === "user")).toEqual([]);
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "an answer that names another request, tool call or fingerprint, or comes late, writes nothing to the program",
  async () => {
    const scene = await asking(ASKED, SIBLING);
    for (const [named, why] of [
      [{ request: "req-unknown" }, "no request to use a tool is pending"],
      [{ id: SIBLING.id }, "another tool call"],
      [{ request: SIBLING.request }, "another tool call"],
      [{ fingerprint: fingerprintOf(SIBLING) }, "fingerprint differs"],
    ] as const) {
      const reply = await answer(scene, "--allow", named);
      expect(reply, JSON.stringify(named)).toMatchObject({ ok: false, error: "NOT_PENDING" });
      expect(reply.reason, JSON.stringify(named)).toContain(why);
    }
    // A question's answer is no answer to a request to use a tool, with its tool call named or without.
    for (const words of [["--tool-use", ASKED.id], []]) {
      const asQuestion = ["answer", "desk", ...words, "--answers", '{"Allow?":"Yes"}', "--json"];
      expect(jsonOf(await seatdDriven(scene.daemon, asQuestion)), words.join(" ")).toMatchObject({
        ok: false,
        error: "NOT_PENDING",
      });
    }
    // The program takes its request back: an answer that comes after is for nothing.
    await says(scene, {
      type: "control_cancel_request",
      ...Object.fromEntries([["request_id", ASKED.request]]),
    });
    await awaitValue(
      scene.daemon,
      async () => {
        const late = await answer(scene, "--allow");
        if (late.reason?.includes("no request to use a tool is pending") === true) {
          return true;
        }
      },
      { what: "the withdrawn request gone" },
    );

    await says(scene, STILL_RUNNING);
    const { stdout } = await scene.desktop.end();
    expect(answersRead(stdout)).toEqual([]);
    expect(linesRead(stdout).filter((line) => line.type === "user")).toEqual([]);
    // While the program ran, only its own withdrawal reached Desktop: no answer here closed a prompt.
    expect(closedForDesktop(stdout)).toEqual({ live: [ASKED.request], atEnd: [SIBLING.request] });
  },
  LONG_TEST_TIMEOUT_MS,
);
