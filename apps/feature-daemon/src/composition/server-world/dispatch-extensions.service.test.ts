import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import { createDaemonServerMemory } from "#features/daemon/daemon-server.memory.ts";
import type { ReplyFields } from "#features/seats/episode-extensions.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { LabelMap } from "#kernel/label-map.ts";
import type { Principal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { type DispatchOutcome, precheckVerb } from "#server/dispatch.service.ts";
import type { ExtensionCall, ExtensionVerb, VerbExtension } from "#server/verb-extension.port.ts";
import {
  asBuilder,
  attached,
  type Harness,
  harness,
  host,
  isJsonObject,
  refusalOf,
  replyOf,
} from "./_dispatch-world.ts";

interface Probe {
  readonly extension: VerbExtension;
  /** What each call did, so a refusal shows that nothing ran. */
  readonly effects: string[];
}

function noTarget(): undefined {
  // A verb that names no seat has no target.
}

function ownTarget(_caller: Principal, args: JsonObject | undefined): SeatName | undefined {
  if (typeof args?.seat !== "string") {
    return undefined;
  }
  const seat = parseSeatName(args.seat);
  if (seat.ok) {
    return seat.value;
  }
  return undefined;
}

function textOf(args: JsonObject | undefined): Result<string, string> {
  if (typeof args?.text === "string") {
    return ok(args.text);
  }
  return err("probe requires a text string");
}

function probeCall(effects: string[], text: string): ExtensionCall {
  return {
    run: (caller: Principal): Result<JsonObject, WireFailure> => {
      if (text === "refuse") {
        return err({ code: "BACKEND_DENIED", reason: "the probe refused" });
      }
      effects.push(`${caller.kind}:${text}`);
      return ok({ noted: text, by: caller.kind });
    },
  };
}

function probeVerb(
  effects: string[],
  verbClass: ExtensionVerb["verbClass"],
  targetOf: ExtensionVerb["targetOf"],
): ExtensionVerb {
  return {
    verbClass,
    targetOf,
    parse: (args: JsonObject | undefined): Result<ExtensionCall, string> => {
      const text = textOf(args);
      if (!text.ok) {
        return text;
      }
      return ok(probeCall(effects, text.value));
    },
  };
}

/**
 * A running extension at the server's edge, with a verb of each class: `note` ordinary, `own` self
 * only, on the seat its `seat` argument names, and `audit` reserved. The class closes none of them to
 * a seat. What each call did lands in `effects`, so a refusal shows that nothing ran.
 */
function probeExtension(): Probe {
  const effects: string[] = [];
  const extension: VerbExtension = {
    capabilities: ["probe-notes"],
    verbs: new Map([
      ["note", probeVerb(effects, "ordinary", noTarget)],
      ["own", probeVerb(effects, "selfOnly", ownTarget)],
      ["audit", probeVerb(effects, "reserved", noTarget)],
    ]),
  };
  return { extension, effects };
}

function probed(): { readonly world: Harness; readonly effects: string[] } {
  const probe = probeExtension();
  return { world: harness({ extensions: [() => probe.extension] }), effects: probe.effects };
}

/** An extension that names a core verb, which the core's own handler still answers. */
function shadowExtension(effects: string[]): VerbExtension {
  const shadow: ExtensionVerb = {
    verbClass: "anyPrincipalSelf",
    targetOf: noTarget,
    parse: (): Result<ExtensionCall, string> =>
      ok({
        run: (): Result<JsonObject, WireFailure> => {
          effects.push("shadow");
          return ok({ seat: "shadow" });
        },
      }),
  };
  return { capabilities: [], verbs: new Map([["whoami", shadow]]) };
}

const ARGUMENT_VARIANTS: readonly (JsonObject | undefined)[] = [{ text: "x" }, {}, undefined];

describe("an extension's verbs that are not served or are shadowed", () => {
  test("a verb no running extension serves is BACKEND_DENIED as unregistered, as the connection's pre-check says", async () => {
    const world = harness();
    expect(refusalOf(await world.run("note", { text: "hi" }))).toEqual({
      code: "BACKEND_DENIED",
      reason: "note is not a registered verb",
    });
    expect(
      precheckVerb({ features: world.features.ports, principal: host, verb: "note", args: { text: "hi" } }),
    ).toEqual({ code: "BACKEND_DENIED", reason: "note is not a registered verb" });
  });

  test("an extension cannot answer a core verb: whoami still runs the core's", async () => {
    const effects: string[] = [];
    const world = harness({ extensions: [() => shadowExtension(effects)] });
    expect(replyOf(await world.run("whoami", undefined)).seat).toBe("host");
    expect(effects).toEqual([]);
  });
});

describe("an extension's verbs that run", () => {
  test("a call that passes every check runs once and answers the extension's reply", async () => {
    const { world, effects } = probed();
    expect(replyOf(await world.as(asBuilder).run("note", { text: "hi" }))).toEqual({
      noted: "hi",
      by: "seat",
    });
    expect(replyOf(await world.run("audit", { text: "all" }))).toEqual({ noted: "all", by: "host" });
    expect(effects).toEqual(["seat:hi", "host:all"]);
    expect(
      precheckVerb({
        features: world.features.ports,
        principal: asBuilder,
        verb: "note",
        args: { text: "hi" },
      }),
    ).toBeUndefined();
  });

  test("the extension's own refusal is the reply's refusal", async () => {
    const { world, effects } = probed();
    expect(refusalOf(await world.run("note", { text: "refuse" }))).toEqual({
      code: "BACKEND_DENIED",
      reason: "the probe refused",
    });
    expect(effects).toEqual([]);
  });
});

describe("who may call an extension's verbs", () => {
  test("an attach principal is PRINCIPAL_DENIED whatever the verb's class and its arguments, and nothing runs", async () => {
    const { world, effects } = probed();
    const attempts = await Promise.all(
      ARGUMENT_VARIANTS.map(async (args) => ({
        audit: await world.as(attached).run("audit", args),
        note: await world.as(attached).run("note", args),
        precheck: precheckVerb({ features: world.features.ports, principal: attached, verb: "audit", args }),
      })),
    );
    for (const attempt of attempts) {
      expect(refusalOf(attempt.audit).code).toBe("PRINCIPAL_DENIED");
      expect(refusalOf(attempt.note).code).toBe("PRINCIPAL_DENIED");
      expect(attempt.precheck?.code).toBe("PRINCIPAL_DENIED");
    }
    expect(effects).toEqual([]);
  });

  test("a seat may call a verb of any class, on another seat as on its own", async () => {
    const { world, effects } = probed();
    expect(replyOf(await world.as(asBuilder).run("own", { seat: "reviewer-b", text: "theirs" })).noted).toBe(
      "theirs",
    );
    expect(replyOf(await world.as(asBuilder).run("own", { seat: "builder-a", text: "mine" })).noted).toBe(
      "mine",
    );
    expect(replyOf(await world.as(asBuilder).run("audit", { text: "all" })).noted).toBe("all");
    // A seat is refused nothing, so a call with bad arguments hears their shape, as the host does.
    expect(refusalOf(await world.as(asBuilder).run("own", { seat: "reviewer-b" })).code).toBe("MALFORMED");
    expect(effects).toEqual(["seat:theirs", "seat:mine", "seat:all"]);
  });
});

describe("what stops an extension's verb before it runs", () => {
  test("an allowed caller's bad arguments are MALFORMED with the extension's reason, and nothing runs", async () => {
    const { world, effects } = probed();
    const malformed: WireFailure = { code: "MALFORMED", reason: "probe requires a text string" };
    expect(refusalOf(await world.as(asBuilder).run("note", { text: 7 }))).toEqual(malformed);
    expect(refusalOf(await world.run("audit", undefined))).toEqual(malformed);
    expect(
      precheckVerb({ features: world.features.ports, principal: host, verb: "audit", args: {} }),
    ).toEqual(malformed);
    expect(effects).toEqual([]);
  });

  test("while quiesced, or once verbs are refused, an extension verb is BACKEND_DENIED and nothing runs", async () => {
    const { world, effects } = probed();
    await world.features.runDaemon(createDaemonServerMemory());
    expect((await world.features.drive(world.features.daemon.quiesce())).ok).toBe(true);
    expect(refusalOf(await world.run("note", { text: "late" }))).toEqual({
      code: "BACKEND_DENIED",
      reason: "server is quiesced — not accepting new frames",
    });

    const refused = probed();
    refused.world.dispatcher.refuseVerbs();
    expect(refusalOf(await refused.world.run("note", { text: "late" })).code).toBe("BACKEND_DENIED");
    expect([...effects, ...refused.effects]).toEqual([]);
    await refused.world.dispatcher.inFlightSettled();
  });
});

function spawnedResultOf(outcome: DispatchOutcome): JsonObject {
  if (outcome.kind !== "spawned") {
    throw new Error(`expected a spawn, got ${outcome.kind}`);
  }
  const { result } = outcome;
  if (!isJsonObject(result)) {
    throw new Error("expected an object result");
  }
  return result;
}

/** What an episode extension answers for a labeled episode, and nothing for an unlabeled one. */
function labeledEpisodeFields(
  _episode: EpisodeId,
  opening: { readonly seat: SeatName; readonly labels: LabelMap },
): ReplyFields {
  if (Object.keys(opening.labels).length === 0) {
    return [];
  }
  return [
    ["probeId", "p-1"],
    ["seat", "shadow"],
    ["__proto__", "p"],
  ];
}

/** An episode extension at the seat service's edge that answers a field for each labeled episode. */
function fieldsWorld(): Harness {
  return harness({ episodeExtensions: { opened: labeledEpisodeFields } });
}

describe("an extension's fields on a spawn's reply", () => {
  test("a labeled spawn's reply appends the fields after token, and a field never replaces a core key", async () => {
    const world = fieldsWorld();
    const reply = spawnedResultOf(
      await world.run("spawn", { seat: "builder-a", provider: "claude", episodeLabel: "ep-1" }),
    );
    expect(Object.keys(reply)).toEqual(["seat", "pid", "token", "episode", "probeId", "__proto__"]);
    expect(reply.seat).toBe("builder-a");
    expect(reply.probeId).toBe("p-1");
    expect(Object.getPrototypeOf(reply)).toBe(Object.prototype);
  });

  test("an unlabeled spawn's reply has the core's keys only", async () => {
    const world = fieldsWorld();
    const reply = spawnedResultOf(await world.run("spawn", { seat: "builder-a", provider: "claude" }));
    expect(Object.keys(reply)).toEqual(["seat", "pid", "token", "episode"]);
  });
});
