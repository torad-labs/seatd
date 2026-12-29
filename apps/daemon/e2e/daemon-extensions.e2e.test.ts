import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { helloCapabilities } from "@seatd/protocol/capabilities";
import { readFleetReply } from "@seatd/protocol/fleet";
import { FLEET_CURRENT_CAPABILITY } from "@seatd/protocol/fleet-current";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import {
  MANAGED_CAPABILITY,
  MANAGED_HELD_CAPABILITIES,
  MANAGED_LAUNCH_GROUP_CAPABILITY,
  MANAGED_LAUNCH_RESTORE_CAPABILITY,
  MANAGED_LAUNCH_SCOPED_CAPABILITY,
} from "@seatd/protocol/managed-pipes";
import { WITHDRAW_MESSAGE_CAPABILITY } from "@seatd/protocol/message-withdrawal";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import { VERB_CAPABILITIES } from "@seatd/protocol/verbs";
import type { DaemonExtensions } from "#composition/daemon-root.ts";
import { createTestRoot } from "#composition/test-root.ts";
import type { Principal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { ExtensionCall, ExtensionVerb, VerbExtension } from "#server/verb-extension.port.ts";
import { call as attempt, EPISODE, EVENTS, RESERVE, SEAT } from "./_attempt-leases.ts";
import { createCleanups } from "./_cleanups.ts";
import { makeHome, unwrap } from "./_harness.ts";
import { connectRaw } from "./_raw-connection.ts";
import { enable, cli as signals } from "./_task-signals.ts";

/**
 * What a daemon adds and what it no longer has, over a real socket with sim seats: an extension's verb through the
 * root, and the claims that left seatd.
 */

/** The reply of a spawn, which names the seat, its pid, its token and the run it began, as the daemon frames it. */
const PLAIN_SPAWN_REPLY =
  /^\{"ok":true,"result":\{"seat":"plain","pid":900000000,"token":"[0-9a-f]{64}","episode":"seat_\d+"\}\}$/u;
const CLAIM_OFF_SPAWN_REPLY =
  /^\{"ok":true,"result":\{"seat":"claim-off","pid":900000000,"token":"[0-9a-f]{64}","episode":"seat_\d+"\}\}$/u;
const CORE_HELLO = helloCapabilities(VERB_CAPABILITIES);

const cleanups = createCleanups();

afterEach(cleanups.runAll);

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
 * A test extension replacing the compiled-in ones, over the real wire: its `note` verb records who called it.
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
  };
}

describe("an extension through the root", () => {
  test("its capability follows the core's in the hello, and its verb answers", async () => {
    const notes: string[] = [];
    const daemon = await cleanups.startDaemon({ extensions: probeExtensions(notes) });
    expect(daemon.host.hello.capabilities).toEqual([...CORE_HELLO, "probe-notes"]);
    const raw = await connectRaw(daemon.root.config.socketPath, daemon.hostToken);
    cleanups.add(() => {
      raw.close();
    });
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
    await expect(
      createTestRoot({
        rootDir: home.rootDir,
        providerBinDir: home.providerBinDir,
        extensions: probeExtensions([], "spawn"),
      }),
    ).rejects.toThrow(new Error("the configured extensions name verbs the daemon already serves: spawn"));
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

describe("claims left seatd", () => {
  // Each payload is the one a daemon with claims off sent at f87e8f6, the last commit to carry claims,
  // byte for byte: the gym keeps its claims now, and a client of this daemon sees no trace of them. The
  // hello alone differs, by `kill-episode-label` and each capability added since appended at the end of
  // its list: the hello's list may grow only at its end.
  // The managed verbs' capabilities as they were first listed. The ones added since are each named where they came.
  const later = [MANAGED_LAUNCH_RESTORE_CAPABILITY, ...MANAGED_HELD_CAPABILITIES];
  const ManagedHello = [...new Set(Object.values(MANAGED_CAPABILITY))].filter(
    (capability) => !later.includes(capability),
  );
  const claimsOffHello = (optional: readonly string[]): string =>
    '{"ok":true,"result":{"authenticated":true,"protocolVersion":1,' +
    `"capabilities":${JSON.stringify([...CORE_HELLO, "task-signals-v1", "fleet-v1", "attempt-leases-v1", ...ManagedHello, "process-events-v1", MANAGED_LAUNCH_GROUP_CAPABILITY, MANAGED_LAUNCH_RESTORE_CAPABILITY, FLEET_CURRENT_CAPABILITY, WITHDRAW_MESSAGE_CAPABILITY, ...optional, ...MANAGED_HELD_CAPABILITIES])},` +
    '"writeEnc":["latin1","base64"]}}';

  test("neither hello nor a labeled spawn exposes claims or their extension fields by default", async () => {
    const daemon = await cleanups.startDaemon();
    const raw = await connectRaw(daemon.root.config.socketPath, daemon.hostToken);
    cleanups.add(() => {
      raw.close();
    });
    const scoped = daemon.host.hello.capabilities.filter((name) => name === MANAGED_LAUNCH_SCOPED_CAPABILITY);
    expect(raw.helloPayload).toBe(claimsOffHello(scoped));

    raw.send({ verb: "spawn", args: { seat: "claim-off", provider: "claude", episodeLabel: "ep-off" } });
    expect(await raw.nextPayload()).toMatch(CLAIM_OFF_SPAWN_REPLY);
  });
});
