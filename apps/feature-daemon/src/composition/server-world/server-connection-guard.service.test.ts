import { describe, expect, test } from "bun:test";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import { VERB_ADDED_CAPABILITIES } from "@seatd/protocol/verbs";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { LabelMap } from "#kernel/label-map.ts";
import type { Principal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { ExtensionCall, ExtensionVerb, VerbExtension } from "#server/verb-extension.port.ts";
import { errorOf, okResult, onlyResponse, Peer, untilUnread } from "./_connection-peer.ts";
import {
  attachTokenFor,
  hostPeer,
  liveSeat,
  openEpisodeOf,
  seatNamed,
  startedWorld,
  tokenPeer,
  type World,
} from "./_connection-world.ts";

/**
 * The hello's first thirteen places, as the port shipped them: the list is frozen there (19-contracts.md
 * section 3.1).
 */
const PORT_HELLO: readonly string[] = [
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
];

/** What every daemon says in its hello, in the order it says it: the port's, then each capability added since. */
const CORE_CAPABILITIES: readonly string[] = [
  ...PORT_HELLO,
  ...VERB_ADDED_CAPABILITIES.map((added) => added.capability),
];

/** The labels the episode a spawn opened was stamped with. */
function labelsOf(world: World, episode: EpisodeId | undefined): LabelMap | undefined {
  if (episode === undefined) {
    return undefined;
  }
  return world.features.episodes.get(episode)?.labels;
}

/** Sends a spawn and reads its successful seat name. */
async function spawnedSeat(peer: Peer, args: JsonObject): Promise<JsonValue | undefined> {
  peer.verb("spawn", args);
  await untilUnread(peer, 1);
  return okResult(onlyResponse(peer.messages())).seat;
}

describe("a spawn's labels through the frame guard (17-evaluation-layer.md section 1.1)", () => {
  test("a label named like a launch argument, whose value holds shell metacharacters, is spawned and stamped as sent", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    const labels = { extraArgs: "a;b", tmuxPath: "x | y && $(z)" };
    peer.verb("spawn", { seat: "grader-7", provider: "claude", labels });
    await untilUnread(peer, 1);
    expect(okResult(onlyResponse(peer.messages())).seat).toBe("grader-7");
    const episode = openEpisodeOf(world, seatNamed("grader-7"));
    expect(labelsOf(world, episode)).toEqual(labels);
    await world.server.close();
  });

  test("literal launch punctuation and labels named cmd pass through unchanged", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    const screenedArgs = {
      seat: "grader-7",
      provider: "claude",
      labels: { extraArgs: "fine" },
      extraArgs: ["a;b"],
    };
    expect(await spawnedSeat(peer, screenedArgs)).toBe("grader-7");
    const labeled = { seat: "grader-8", provider: "claude", labels: { cmd: "run" } };
    expect(await spawnedSeat(peer, labeled)).toBe("grader-8");
    expect(world.features.seats.isAlive(seatNamed("grader-7"))).toBe(true);
    expect(labelsOf(world, openEpisodeOf(world, seatNamed("grader-8")))).toEqual({ cmd: "run" });
    await world.server.close();
  });
});

/** One extension verb, which notes the text it is given and answers it. */
function noteVerb(effects: string[]): ExtensionVerb {
  return {
    access: { callers: "everyone", attach: "never" },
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

/** A running extension that offers two capabilities of its own and one the core already lists. */
function probeExtension(): { readonly extension: VerbExtension; readonly effects: string[] } {
  const effects: string[] = [];
  return {
    effects,
    extension: {
      capabilities: ["probe-notes", "write-enc", "probe-audits"],
      verbs: new Map([
        ["note", noteVerb(effects)],
        ["audit", noteVerb(effects)],
      ]),
    },
  };
}

/**
 * An extension with a verb that answers only when the test lets it, and one whose check throws, as a bug in its
 * parser would, so the daemon's own precheck fails while the first verb is still running.
 */
function orderingExtension(): { readonly extension: VerbExtension; release(): void } {
  const released = Promise.withResolvers<void>();
  const held: ExtensionVerb = {
    access: { callers: "everyone", attach: "never" },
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
    access: { callers: "everyone", attach: "never" },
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

async function helloCapabilitiesOfWorld(world: World): Promise<readonly JsonValue[]> {
  const peer = new Peer(world.listener.openConnection());
  peer.token(world.features.hostToken());
  await untilUnread(peer, 1);
  const { capabilities } = okResult(onlyResponse(peer.messages()));
  if (!Array.isArray(capabilities)) {
    throw new Error("the hello carries no capability list");
  }
  return capabilities;
}

describe("an extension's verbs over a connection: the hello (17-evaluation-layer.md section 6.3)", () => {
  test("the hello lists a running extension's own capabilities after the core's, and the core's once", async () => {
    const world = await startedWorld({ extensions: [() => probeExtension().extension] });
    expect(await helloCapabilitiesOfWorld(world)).toEqual([
      ...CORE_CAPABILITIES,
      "probe-notes",
      "probe-audits",
    ]);
    await world.server.close();
  });

  test("a daemon that runs no extension says hello with the core's capabilities only", async () => {
    const world = await startedWorld();
    expect(await helloCapabilitiesOfWorld(world)).toEqual(CORE_CAPABILITIES);
    await world.server.close();
  });
});

describe("an extension's verbs over a connection: the guard (17-evaluation-layer.md section 6.3)", () => {
  test("the guard admits a running extension's verb, its reply comes in order, and the connection keeps answering", async () => {
    const probe = probeExtension();
    const world = await startedWorld({ extensions: [() => probe.extension] });
    const peer = await hostPeer(world);
    peer.send({ verb: "note", args: { text: "hi" } });
    peer.verb("whoami");
    await untilUnread(peer, 2);
    const [noted, whoami] = peer.messages();
    expect(noted?.kind === "response" && noted.response).toEqual({ ok: true, result: { noted: "hi" } });
    expect(whoami?.kind === "response" && okResult(whoami.response).seat).toBe("host");
    expect(probe.effects).toEqual(["host:hi"]);
    await world.server.close();
  });

  test("with no extension running, its verb is MALFORMED as unregistered and the connection survives", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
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
    const probe = probeExtension();
    const world = await startedWorld({ extensions: [() => probe.extension] });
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
    expect(probe.effects).toEqual(["host:hi"]);
    await world.server.close();
  });
});
