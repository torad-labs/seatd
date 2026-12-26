import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { LabelMap } from "#kernel/label-map.ts";
import type { Principal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { VerbExtensionFactory } from "#server/feature-ports.port.ts";
import type { ExtensionCall, ExtensionVerb, VerbExtension } from "#server/verb-extension.port.ts";
import { errorOf, okResult, onlyResponse, untilUnread } from "./_connection-peer.ts";
import {
  attachTokenFor,
  hostPeer,
  liveSeat,
  openEpisodeOf,
  peerOnToken,
  seatNamed,
  startedWorld,
  tokenPeer,
  type World,
} from "./_connection-world.ts";

// Freeze the actual hello, independently of how the protocol table is assembled.
const CORE_CAPABILITIES: readonly string[] = [
  "attach-event-diverged",
  "attach-stream",
  "viewport-attach",
  "write-enc",
  "fleet-lifecycle",
  "fleet-messaging",
  "fleet-status",
  "token-identify",
  "exit-detail",
  "seat-lifecycle",
  "seat-messaging",
  "seat-status",
  "kill-episode-label",
  "whoami-kind",
  "capture-scrollback",
  "watch-viewport",
  "activity-evidence",
  "session-identity",
  "workspaces",
  "styled-screen",
  "seat-info",
  "wait-for",
  "output-log",
  "spawn-options",
  "bounded-output-log",
  "spawn-grid",
  "spawn-detached",
  "seat-groups",
  "declare-if-absent",
  "seat-process-check",
  "screen-state",
  "work-label",
  "seat-usage",
  "activity-history",
  "pipe-seats",
  "seat-rename",
  "verbatim-turn",
  "pipe-input",
  "first-launch-bypass",
  "harness-profiles-check",
  "durable-inbox",
  "pipe-swap-reports",
  "pipe-peer-socket",
  "pipe-control",
  "kill-episode",
  "submit-draft",
  "isolated-seats-v1",
  "seat-done",
  "capacity-wait",
  "pipe-seat-rename",
  "builds",
  "signal-leader",
  "seat-classification",
  "subscribe-events",
  "silent-for",
  "pipe-child-seats-changed",
  "subscribe-events-filter",
  "subscribe-events-assessed",
  "pipe-control-effort",
  "pipe-model-switches",
  "seat-activity-wait",
  "delivery-state-wait",
  "memory-wait",
];

/** The labels the episode a spawn opened was stamped with. */
function labelsOf(world: World, episode: EpisodeId | undefined): LabelMap | undefined {
  if (episode === undefined) {
    return undefined;
  }
  return world.features.episodes.get(episode)?.labels;
}

describe("a spawn's labels through the frame guard (17-evaluation-layer.md section 1.1)", () => {
  test("a label named like a launch argument, whose value holds shell metacharacters, is spawned and stamped as sent", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    const labels = { extraArgs: "a;b", tmuxPath: "x | y && $(z)", cmd: "run" };
    peer.verb("spawn", { seat: "grader-7", provider: "claude", labels, extraArgs: ["a;b"] });
    await untilUnread(peer, 1);
    expect(okResult(onlyResponse(peer.messages())).seat).toBe("grader-7");
    const seat = seatNamed("grader-7");
    expect(world.features.seats.isAlive(seat)).toBe(true);
    expect(labelsOf(world, openEpisodeOf(world, seat))).toEqual(labels);
    expect(world.features.processOf(seat).spec.args).toContain("a;b");
    await world.server.close();
  });
});

/** One extension verb, which notes the text it is given and answers it. */
function noteVerb(effects: string[]): ExtensionVerb {
  return {
    access: {
      callers: "everyone",
      attach: "never",
      mode: "observe",
      targetRelations: ["self", "owned-child", "granted"],
    },
    targetOf: () => undefined,
    parse: (args: JsonObject | undefined): Result<ExtensionCall, string> => {
      const given = args?.text;
      if (typeof given !== "string") {
        return err("probe requires a text string");
      }
      const text: string = given;
      return ok({
        run: (caller: Principal): Result<JsonObject, WireFailure> => {
          effects.push(`${caller.kind}:${text}`);
          return ok({ noted: text });
        },
      });
    },
  };
}

/** Two running extensions, one of which repeats a capability already listed by the core. */
function probeExtensions(effects: string[]): VerbExtensionFactory[] {
  return [
    (): VerbExtension => ({
      capabilities: ["probe-notes"],
      verbs: new Map([["note", noteVerb(effects)]]),
    }),
    (): VerbExtension => ({
      capabilities: ["write-enc", "probe-audits"],
      verbs: new Map([["audit", noteVerb(effects)]]),
    }),
  ];
}

/**
 * An extension with a verb that answers only when the test lets it, and one whose check throws, as a bug in its
 * parser would, so the daemon's own precheck fails while the first verb is still running.
 */
function orderingExtension(): { readonly extension: VerbExtension; release(): void } {
  const released = Promise.withResolvers<void>();
  const held: ExtensionVerb = {
    access: {
      callers: "everyone",
      attach: "never",
      mode: "observe",
      targetRelations: ["self", "owned-child", "granted"],
    },
    targetOf: () => undefined,
    parse: (): Result<ExtensionCall, string> =>
      ok({
        wait: async (): Promise<Result<JsonObject, WireFailure>> => {
          await released.promise;
          return ok({ held: "done" });
        },
      }),
  };
  const broken: ExtensionVerb = {
    access: {
      callers: "everyone",
      attach: "never",
      mode: "observe",
      targetRelations: ["self", "owned-child", "granted"],
    },
    targetOf: () => undefined,
    parse: (): never => {
      throw new Error("the extension's parser broke");
    },
  };
  return {
    extension: {
      capabilities: [],
      verbs: new Map([
        ["hold", held],
        ["broken", broken],
      ]),
    },
    release: (): void => released.resolve(),
  };
}

/** Enough turns of the microtask queue for a frame the peer sent to reach the server's precheck. */
const LOG_WAIT_TURNS = 50;

/** Waits until the server has logged `message`: the frame that makes it has been taken in. */
async function untilLogged(world: World, message: string): Promise<void> {
  const isLogged = (): boolean => world.logger.lines().some((line) => line.message === message);
  for (let turn = 0; turn < LOG_WAIT_TURNS && !isLogged(); turn += 1) {
    await Promise.resolve();
  }
  if (!isLogged()) {
    throw new Error(`the server never logged ${message}`);
  }
}

describe("a verb whose precheck throws while another is running", () => {
  test("its failure is answered in its turn, after the reply of the verb before it", async () => {
    const ordering = orderingExtension();
    const world = await startedWorld({ extensions: [() => ordering.extension] });
    const peer = await hostPeer(world);
    peer.send({ verb: "hold" });
    peer.send({ verb: "broken" });
    await untilLogged(world, "prechecking a verb frame threw unexpectedly");
    ordering.release();
    await untilUnread(peer, 2);
    const [first, second] = peer.messages();
    expect(first?.kind === "response" && first.response).toEqual({ ok: true, result: { held: "done" } });
    expect(second?.kind === "response" && errorOf(second.response).error).toBe("SPAWN_FAILED");
    peer.verb("whoami");
    await untilUnread(peer, 1);
    expect(okResult(onlyResponse(peer.messages())).seat).toBe("host");
    await world.server.close();
  });
});

test("the guard admits a running extension's verb, its reply comes in order, and the connection keeps answering", async () => {
  const effects: string[] = [];
  const world = await startedWorld({ extensions: probeExtensions(effects) });
  const { peer, reply } = await peerOnToken(world, world.features.hostToken());
  expect(okResult(reply).capabilities).toEqual([...CORE_CAPABILITIES, "probe-notes", "probe-audits"]);
  peer.send({ verb: "audit", args: { text: "hi" } });
  peer.send({ verb: "frobnicate" });
  peer.send({ args: { seat: "a" } });
  peer.verb("whoami");
  const replyCount = 4;
  await untilUnread(peer, replyCount);
  const [noted, unknown, malformed, whoami] = peer.messages();
  expect(noted?.kind === "response" && noted.response).toEqual({ ok: true, result: { noted: "hi" } });
  expect(unknown?.kind === "response" && unknown.response).toEqual({
    ok: false,
    error: "MALFORMED",
    reason: "frobnicate is not a registered verb",
  });
  expect(malformed?.kind === "response" && malformed.response).toEqual({
    ok: false,
    error: "MALFORMED",
    reason: "frame is neither a verb nor a reply",
  });
  expect(whoami?.kind === "response" && okResult(whoami.response).seat).toBe("host");
  expect(effects).toEqual(["host:hi"]);
  await world.server.close();
});

test("with no extension running, its verb is MALFORMED as unregistered and the connection survives", async () => {
  const world = await startedWorld();
  const { peer, reply } = await peerOnToken(world, world.features.hostToken());
  expect(okResult(reply).capabilities).toEqual(CORE_CAPABILITIES);
  peer.send({ verb: "note", args: { text: "hi" } });
  await untilUnread(peer, 1);
  expect(onlyResponse(peer.messages())).toEqual({
    ok: false,
    error: "MALFORMED",
    reason: "note is not a registered verb",
  });
  peer.verb("whoami");
  await untilUnread(peer, 1);
  expect(okResult(onlyResponse(peer.messages())).seat).toBe("host");
  await world.server.close();
});

test("unknown extension arguments pass through, and the caller is judged before the parse", async () => {
  const effects: string[] = [];
  const world = await startedWorld({ extensions: probeExtensions(effects) });
  const hostConnection = await hostPeer(world);
  hostConnection.send({ verb: "note", args: { text: "hi", cmd: "run" } });
  await untilUnread(hostConnection, 1);
  expect(onlyResponse(hostConnection.messages())).toEqual({ ok: true, result: { noted: "hi" } });
  const { seat, token } = await liveSeat(world, "agent-1");
  // An attach token is refused the verb before its arguments are read.
  const attachConnection = await tokenPeer(world, attachTokenFor(world, seat));
  attachConnection.send({ verb: "audit" });
  await untilUnread(attachConnection, 1);
  expect(errorOf(onlyResponse(attachConnection.messages())).error).toBe("PRINCIPAL_DENIED");
  const seatConnection = await tokenPeer(world, token);
  seatConnection.send({ verb: "note" });
  await untilUnread(seatConnection, 1);
  expect(onlyResponse(seatConnection.messages())).toEqual({
    ok: false,
    error: "MALFORMED",
    reason: "probe requires a text string",
  });
  expect(effects).toEqual(["host:hi"]);
  await world.server.close();
});
