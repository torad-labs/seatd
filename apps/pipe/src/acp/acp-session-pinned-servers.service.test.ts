import { expect, test } from "bun:test";
import { callsOf, contextOf, promptTextOf } from "./_acp-brief-scene.ts";
import { controlLine, createLineStream, createSessionHarness, parsedRecord } from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import type { AcpSessionDeps, AcpSessionMapping, AgentAnswer } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * `agy` keeps the MCP servers a conversation was handed when it was created for the conversation's whole life, across
 * processes (seen in agy 1.5.22's own conversation store, December 2026). A conversation created by a seatd that
 * handed it its servers holds the loopback address of a launcher long gone, and its calls go to that dead address.
 * Such a conversation, and one no record says was created without servers, goes on in a new `agy` conversation told
 * what the transcript holds; the Claude side of the session stays as it was.
 */

const DESKTOP_SESSION = "claude-sess-1";
const OLD_AGY = "agy-old-1";
const NEW_AGY = "agy-new-1";
const PRIOR_TRANSCRIPT = [
  JSON.stringify({
    type: "user",
    uuid: "prior-u1",
    parentUuid: null,
    sessionId: DESKTOP_SESSION,
    message: { role: "user", content: "We are shipping seatd." },
  }),
  JSON.stringify({
    type: "assistant",
    uuid: "prior-a1",
    parentUuid: "prior-u1",
    sessionId: DESKTOP_SESSION,
    message: { role: "assistant", content: [{ type: "text", text: "Release notes drafted." }] },
  }),
].join("\n");

interface PinnedWorld {
  readonly agy: FakeAgy;
  readonly harness: ReturnType<typeof createSessionHarness>;
  readonly deps: AcpSessionDeps;
  readonly logs: string[];
}

/** An `agy` that has the conversation `known`, and starts each new one as `NEW_AGY`. */
function agyKnowing(known: string): FakeAgy {
  return createFakeAgy((method, params): AgentAnswer => {
    if (method === "reopen") {
      if (stringField(params, "sessionId") !== known) {
        return { kind: "refused", message: "conversation not found" };
      }
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "open") {
      return { kind: "result", result: { ...ROSTER_RESULT, sessionId: NEW_AGY } };
    }
    return { kind: "result", result: { stopReason: "end_turn" } };
  });
}

function pinnedWorld(
  mapping: AcpSessionMapping,
  options: { readonly known: string; readonly transcript: string } = {
    known: OLD_AGY,
    transcript: PRIOR_TRANSCRIPT,
  },
): PinnedWorld {
  const agy = agyKnowing(options.known);
  const harness = createSessionHarness({
    argv: [`--resume=${DESKTOP_SESSION}`, "--model=claude-antigravity--gem-4-neon"],
    agy,
    existingTranscript: options.transcript,
    initialMappings: new Map([[DESKTOP_SESSION, mapping]]),
  });
  const logs: string[] = [];
  const deps: AcpSessionDeps = {
    ...harness.deps,
    log: (line: string): void => {
      logs.push(line);
    },
  };
  return { agy, harness, deps, logs };
}

async function runTurn(world: PinnedWorld, text: string): Promise<void> {
  const stdin = createLineStream();
  const running = runAcpSession(world.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize", sdkMcpServers: ["ccd_turn"] }));
  stdin.push({ type: "user", uuid: `u-${text}`, message: { role: "user", content: text } });
  stdin.end();
  await running;
}

/** What Desktop sees of the session: the id of its init line and of every line written to its transcript. */
function claudeSessionIdsOf(world: PinnedWorld): readonly (string | undefined)[] {
  const init = world.harness.emitted.find((line) => line.type === "system" && line.subtype === "init");
  return [
    stringField(init, "session_id"),
    ...world.harness.transcriptLines.map((line) => stringField(parsedRecord(line), "sessionId")),
  ];
}

test("a conversation created holding Desktop's servers, or that no record clears of them, goes on once in a new agy conversation told the transcript", async () => {
  for (const [label, pins, why] of [
    [
      "holds servers",
      { hasPinnedServers: true },
      `its conversation ${OLD_AGY} holds MCP servers from the launcher that created it, which this one cannot replace`,
    ],
    [
      "no record",
      {},
      `no record says its conversation ${OLD_AGY} was created without MCP servers, which this launcher could not replace`,
    ],
  ] as const) {
    const world = pinnedWorld({ agySessionId: OLD_AGY, lastSyncedUuid: "prior-a1", ...pins });
    await runTurn(world, "Ship it");

    expect(callsOf(world.agy, "reopen"), label).toEqual([]);
    expect(callsOf(world.agy, "open"), label).toHaveLength(1);
    const [given] = callsOf(world.agy, "prompt");
    expect(contextOf(given), label).toContain("We are shipping seatd.");
    expect(contextOf(given), label).toContain("Release notes drafted.");
    expect(promptTextOf(given), label).toBe("Ship it");
    expect(new Set(claudeSessionIdsOf(world)), label).toEqual(new Set([DESKTOP_SESSION]));
    expect(stringField(parsedRecord(world.harness.transcriptLines[0]), "parentUuid"), label).toBe("prior-a1");
    expect(world.logs, label).toContain(
      `seatd-pipe: ${DESKTOP_SESSION} was not resumed in agy (${why}); its transcript is handed over as text`,
    );
    const handedOver = { agySessionId: NEW_AGY, lastSyncedUuid: "u-Ship it", hasPinnedServers: false };
    expect(world.harness.sessionMappings.get(DESKTOP_SESSION), label).toEqual(handedOver);

    // The session's next launch, with the transcript as this one left it, resumes the new conversation as it is.
    const transcript = [PRIOR_TRANSCRIPT, ...world.harness.transcriptLines].join("\n");
    const next = pinnedWorld(handedOver, { known: NEW_AGY, transcript });
    await runTurn(next, "And again");
    expect(
      callsOf(next.agy, "reopen").map((call) => call.sessionId),
      label,
    ).toEqual([NEW_AGY]);
    expect(callsOf(next.agy, "open"), label).toEqual([]);
    expect(callsOf(next.agy, "prompt"), label).toEqual([
      { prompt: [{ type: "text", text: "And again" }], context: [], isPlan: false },
    ]);
  }
});

test("a conversation created without servers is resumed as it always was, with only the turns since its last", async () => {
  const world = pinnedWorld({ agySessionId: OLD_AGY, lastSyncedUuid: "prior-a1", hasPinnedServers: false });
  await runTurn(world, "Ship it");

  expect(callsOf(world.agy, "reopen").map((call) => call.sessionId)).toEqual([OLD_AGY]);
  expect(callsOf(world.agy, "open")).toEqual([]);
  const [given] = callsOf(world.agy, "prompt");
  expect(promptTextOf(given)).toBe("Ship it");
  expect(contextOf(given)).toBe("");
  expect(new Set(claudeSessionIdsOf(world))).toEqual(new Set([DESKTOP_SESSION]));
  expect(world.harness.sessionMappings.get(DESKTOP_SESSION)).toEqual({
    agySessionId: OLD_AGY,
    lastSyncedUuid: "u-Ship it",
    hasPinnedServers: false,
  });
});
