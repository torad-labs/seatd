import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { readFleetReply } from "@seatd/protocol/fleet";
import { FLEET_CURRENT_CAPABILITY } from "@seatd/protocol/fleet-current";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import {
  MANAGED_CAPABILITY,
  MANAGED_LAUNCH_GROUP_CAPABILITY,
  MANAGED_LAUNCH_RESTORE_CAPABILITY,
  MANAGED_LAUNCH_SCOPED_CAPABILITY,
} from "@seatd/protocol/managed-pipes";
import { WITHDRAW_MESSAGE_CAPABILITY } from "@seatd/protocol/message-withdrawal";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import { VERB_ADDED_CAPABILITIES } from "@seatd/protocol/verbs";
import type { DaemonExtensions } from "#composition/daemon-root.ts";
import { createTestRoot } from "#composition/test-root.ts";
import type { ReplyFields } from "#features/seats/episode-extensions.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { LabelMap } from "#kernel/label-map.ts";
import type { Principal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ExtensionCall, ExtensionVerb, VerbExtension } from "#server/verb-extension.port.ts";
import { call as attempt, EPISODE, EVENTS, RESERVE, SEAT } from "./_attempt-leases.ts";
import { createCleanups } from "./_cleanups.ts";
import { connectRaw, makeHome, unwrap } from "./_harness.ts";
import { enable, cli as signals } from "./_task-signals.ts";

/**
 * What a daemon adds and what it no longer has, over a real socket with sim seats: an extension's verb
 * and reply field through the root (17-evaluation-layer.md section 6), and the claims that left seatd
 * (section 6.1).
 */

/**
 * The reply of a spawn, which names the seat, its pid, its token and the run it began, as the daemon frames it; an
 * extension's field follows the core's keys.
 */
const PROBED_SPAWN_REPLY =
  /^\{"ok":true,"result":\{"seat":"probed","pid":900000000,"token":"[0-9a-f]{64}","episode":"seat_\d+","probeId":"p-[0-9]+"\}\}$/u;
const PLAIN_SPAWN_REPLY =
  /^\{"ok":true,"result":\{"seat":"plain","pid":900000001,"token":"[0-9a-f]{64}","episode":"seat_\d+"\}\}$/u;
const CLAIM_OFF_SPAWN_REPLY =
  /^\{"ok":true,"result":\{"seat":"claim-off","pid":900000000,"token":"[0-9a-f]{64}","episode":"seat_\d+"\}\}$/u;
/** A claim window id is 16 random bytes as hex. */
const WINDOW_ID_LENGTH = 32;

/**
 * The hello's first thirteen places, as the port shipped them, byte for byte: the list is frozen there
 * (19-contracts.md section 3.1). Each capability added since follows in the place its verb's file gives it.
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
const CORE_HELLO: readonly string[] = [
  ...PORT_HELLO,
  ...VERB_ADDED_CAPABILITIES.map((added) => added.capability),
];

const cleanups = createCleanups();

afterEach(cleanups.runAll);

/** What a thrown failure says, as a string, whether it is an Error or not. */
function describeFailure(failure: unknown): string {
  if (failure instanceof Error) {
    return failure.message;
  }
  return String(failure);
}

/** What the daemon answers a frame whose verb it does not serve, as it frames it. */
function unregisteredReply(verb: string): string {
  return `{"ok":false,"error":"MALFORMED","reason":"${verb} is not a registered verb"}`;
}

/** Whether a spawn named an episode label, which is what earns it the probe's field. */
function isLabeled(labels: Readonly<Record<string, string | undefined>>): boolean {
  return labels.episodeLabel !== undefined;
}

/** One parsed `note` call: it records who called it and what they noted, and answers what was noted. */
function noteCall(text: string, notes: string[]): ExtensionCall {
  return {
    run: (caller: Principal): Result<JsonObject, WireFailure> => {
      notes.push(`${caller.kind}:${text}`);
      return ok({ noted: text });
    },
  };
}

/**
 * A test extension replacing the compiled-in ones, over the real wire:
 * its `note` verb records who called it, and a labeled episode answers a `probeId` field.
 */
function probeExtensions(notes: string[], verbName = "note"): DaemonExtensions {
  const note: ExtensionVerb = {
    access: {
      callers: "everyone",
      attach: "never",
      mode: "observe",
      targetRelations: ["self", "owned-child", "granted"],
    },
    targetOf: () => undefined,
    parse: (args: JsonObject | undefined): Result<ExtensionCall, string> => {
      const text = args?.text;
      if (typeof text === "string") {
        return ok(noteCall(text, notes));
      }
      return err("note requires a text string");
    },
  };
  return {
    verbs: [(): VerbExtension => ({ capabilities: ["probe-notes"], verbs: new Map([[verbName, note]]) })],
    episodes: {
      opened: (
        episode: EpisodeId,
        opening: { readonly seat: SeatName; readonly labels: LabelMap },
      ): ReplyFields => {
        if (isLabeled(opening.labels)) {
          return [["probeId", `p-${episode.toString()}`]];
        }
        return [];
      },
    },
  };
}

describe("an extension through the root (17-evaluation-layer.md section 6)", () => {
  test("its capability follows the core's in the hello, its verb answers, and its field follows a labeled spawn's keys", async () => {
    const notes: string[] = [];
    const daemon = await cleanups.startDaemon({ extensions: probeExtensions(notes) });
    expect(daemon.host.hello.capabilities).toEqual([...CORE_HELLO, "probe-notes"]);
    const raw = await connectRaw(daemon.root.config.socketPath, daemon.hostToken);
    cleanups.add(() => {
      raw.close();
    });
    raw.send({ verb: "spawn", args: { seat: "probed", provider: "claude", episodeLabel: "ep-probe" } });
    expect(await raw.nextPayload()).toMatch(PROBED_SPAWN_REPLY);
    raw.send({ verb: "spawn", args: { seat: "plain", provider: "claude" } });
    expect(await raw.nextPayload()).toMatch(PLAIN_SPAWN_REPLY);
    raw.send({ verb: "note", args: { text: "hello" } });
    expect(await raw.nextPayload()).toBe('{"ok":true,"result":{"noted":"hello"}}');
    raw.send({ verb: "note" });
    expect(await raw.nextPayload()).toBe(
      '{"ok":false,"error":"MALFORMED","reason":"note requires a text string"}',
    );
    expect(notes).toEqual(["host:hello"]);
  });

  test("an extension that names a core verb stops the daemon before it serves", async () => {
    const home = await makeHome();
    cleanups.add(home.remove);
    const refusal = await createTestRoot({
      rootDir: home.rootDir,
      providerBinDir: home.providerBinDir,
      extensions: probeExtensions([], "spawn"),
    }).then(() => "built", describeFailure);
    expect(refusal).toBe("the configured extensions name verbs the daemon already serves: spawn");
  });
});

test("attempt leases, fleet work and task signals stay independent on one live seat", async () => {
  const daemon = await cleanups.startDaemon();
  unwrap(await daemon.host.spawn({ seat: SEAT, provider: "sh" }));
  const id = "build";
  const assignment = { action: "assign", id, seat: SEAT, goal: "package", criteria: "ci" };
  unwrap(await daemon.host.call("fleet", { args: assignment, read: readFleetReply }));
  const task = await enable(daemon, SEAT);
  expect(await attempt(daemon, EVENTS)).toMatchObject({ status: "lost", events: [] });
  await attempt(daemon, RESERVE);
  expect(await attempt(daemon, EVENTS)).toMatchObject({ events: [{ kind: "reserved" }] });
  expect((await signals(daemon, SEAT, "events", task.id)).result).toEqual({ events: [task.event] });

  await attempt(daemon, { action: "withdraw", episodeId: EPISODE });
  expect(await signals(daemon, SEAT, "report", task.id, "completion")).toMatchObject({ ok: true });
  const report = { action: "report", id, attempt: 1, artifact: "sha-1" };
  expect(unwrap(await daemon.host.call("fleet", { args: report, read: readFleetReply }))).toMatchObject({
    task: { state: "reported" },
  });
  expect(await attempt(daemon, EVENTS)).toMatchObject({ status: "revoked", events: [] });
});

describe("claims left seatd (17-evaluation-layer.md section 6.1)", () => {
  // Each payload is the one a daemon with claims off sent at f87e8f6, the last commit to carry claims,
  // byte for byte: the gym keeps its claims now, and a client of this daemon sees no trace of them. The
  // hello alone differs, by `kill-episode-label` and each capability added since appended at the end of
  // its list, decided changes (19-contracts.md sections 3.1 and 3.2): the hello's list may grow only at its
  // end.
  const ManagedHello = [...new Set(Object.values(MANAGED_CAPABILITY))].filter(
    (capability) => capability !== MANAGED_LAUNCH_RESTORE_CAPABILITY,
  );
  const claimsOffHello = (optional: readonly string[]): string =>
    '{"ok":true,"result":{"authenticated":true,"protocolVersion":1,' +
    `"capabilities":${JSON.stringify([...CORE_HELLO, "task-signals-v1", "fleet-v1", "attempt-leases-v1", ...ManagedHello, "process-events-v1", MANAGED_LAUNCH_GROUP_CAPABILITY, MANAGED_LAUNCH_RESTORE_CAPABILITY, FLEET_CURRENT_CAPABILITY, WITHDRAW_MESSAGE_CAPABILITY, ...optional])},` +
    '"writeEnc":["latin1","base64"]}}';

  test("neither hello nor a labeled spawn exposes claims or their extension fields by default", async () => {
    const daemon = await cleanups.startDaemon();
    const raw = await connectRaw(daemon.root.config.socketPath, daemon.hostToken);
    cleanups.add(() => {
      raw.close();
    });
    const scoped = daemon.host.hello.capabilities.filter((name) => name === MANAGED_LAUNCH_SCOPED_CAPABILITY);
    expect(raw.helloPayload).toBe(claimsOffHello(scoped));
    expect(daemon.host.hello.capabilities).not.toContain("claim-window-close");

    raw.send({ verb: "spawn", args: { seat: "claim-off", provider: "claude", episodeLabel: "ep-off" } });
    expect(await raw.nextPayload()).toMatch(CLAIM_OFF_SPAWN_REPLY);

    const labeled = unwrap(
      await daemon.host.spawn({ seat: "claim-lineage", provider: "claude", episodeLabel: "ep-lineage" }),
    );
    expect(labeled.extensionFields).toEqual([]);
  });
});

describe("claims left seatd: the verbs", () => {
  test("claim and closeClaimWindow are unregistered verbs to the host, a role, a seat and an attach token, whatever their arguments", async () => {
    const daemon = await cleanups.startDaemon({ roles: ["gym"] });
    const spawned = unwrap(
      await daemon.host.spawn({ seat: "claim-off", provider: "claude", episodeLabel: "ep-off" }),
    );
    const attach = unwrap(await daemon.host.mintAttachToken("claim-off"));
    const frames: readonly (JsonObject & { readonly verb: string })[] = [
      { verb: "claim" },
      { verb: "claim", args: { episodeLabel: "ep-off", done: true, correct: false, blocked: false } },
      { verb: "claim", args: [] },
      { verb: "closeClaimWindow" },
      { verb: "closeClaimWindow", args: { windowId: "0".repeat(WINDOW_ID_LENGTH) } },
    ];
    const gymToken = await daemon.root.readRoleToken("gym");
    // The frame guard answers before any principal is consulted, so every kind of token hears the same bytes.
    await Promise.all(
      [daemon.hostToken, gymToken, spawned.token, attach.token].map(async (token) => {
        const raw = await connectRaw(daemon.root.config.socketPath, token);
        cleanups.add(() => {
          raw.close();
        });
        for (const frame of frames) {
          raw.send(frame);
          expect(await raw.nextPayload()).toBe(unregisteredReply(frame.verb));
        }
        // Literal argv data never takes precedence over the unknown-verb refusal.
        raw.send({ verb: "closeClaimWindow", args: { argv: ["sh"] } });
        expect(await raw.nextPayload()).toBe(unregisteredReply("closeClaimWindow"));
      }),
    );
  });
});
