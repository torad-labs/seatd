import { afterAll, describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { VerbAccess } from "@seatd/protocol/verb-spec";
import { isVerbName, VERB_NAMES, verbSpecOf } from "@seatd/protocol/verbs";
import { ATTACH_TOKEN_MINT } from "@seatd/protocol/verbs-session";
import { stampMessage } from "#features/messaging/delivery.policy.ts";
import { createDeliveryRepositoryMemory } from "#features/messaging/delivery.repository.memory.ts";
import { sizeRefusalOf } from "#features/messaging/messaging-verbs.handler.ts";
import { createEpisodeRepositoryMemory } from "#features/seats/episode.repository.memory.ts";
import type { IdSource, TokenBytes } from "#kernel/id-source.port.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { type Principal, parseRoleName } from "#kernel/principal.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { precheckVerb } from "#server/dispatch.service.ts";
import type { FeatureServices, VerbExtensionFactory } from "#server/feature-ports.port.ts";
import type { ExtensionAccess, VerbExtension } from "#server/verb-extension.port.ts";
import { extensionVerbOf } from "#server/verb-extensions.policy.ts";
import { memoryAttemptStore } from "../../extensions/attempt-leases/attempt-lease-store.memory.ts";
import { createAttemptLeases } from "../../extensions/attempt-leases/attempt-leases.service.ts";
import { fleetExtension } from "../../extensions/fleet/fleet.service.ts";
import { createFleetObserver } from "../../extensions/fleet/fleet-observer.service.ts";
import { createTaskSignals } from "../../extensions/task-signals/task-signals.service.ts";
import { createMemoryFeatures } from "./feature-ports.memory.ts";

/**
 * Who may call each verb, as the daemon answers a frame before it runs: `+` when the call goes on to its parse
 * and run, `-` when it is refused with PRINCIPAL_DENIED. The columns are the host, a configured role, a seat's
 * own token on another seat, an attach token on its own seat, and an attach token on another seat. Every core
 * verb and every verb of the extensions the daemon runs has a row, and each answer is the one the daemon gave
 * when access moved into the verb table, so the move is held to change none of them.
 */
const ANSWERS: Readonly<Record<string, string>> = {
  spawn: "+++--",
  write: "++++-",
  submit: "+++--",
  readScreen: "++++-",
  resize: "++++-",
  signal: "+++--",
  kill: "+++--",
  attach: "++++-",
  subscribe: "+++--",
  list: "+++--",
  alive: "+++--",
  quiesce: "+++--",
  whoami: "+++--",
  [ATTACH_TOKEN_MINT]: "+++--",
  declare: "+++--",
  undeclare: "+++--",
  start: "+++--",
  stop: "+++--",
  resume: "+++--",
  restart: "+++--",
  recover: "+++--",
  sendMessage: "+++--",
  deliveryStatus: "+++--",
  status: "+++--",
  identify: "+++--",
  capture: "+++--",
  watch: "++++-",
  watchResize: "++++-",
  sessionInspect: "+++--",
  sessionBind: "+++--",
  sessionClear: "+++--",
  workspaceList: "+++--",
  workspaceGet: "+++--",
  workspaceCreate: "+++--",
  workspaceEdit: "+++--",
  workspaceDelete: "+++--",
  readStyledScreen: "+++--",
  seatInfo: "+++--",
  seatProcessCheck: "+++--",
  waitFor: "+++--",
  signalChannel: "+++--",
  logOutput: "+++--",
  respawn: "+++--",
  groupSet: "+++--",
  groupStatus: "+++--",
  screenState: "+++--",
  seatUsage: "+++--",
  activityHistory: "++++-",
  pipeSpawn: "+++--",
  pipeReport: "+++--",
  pipeInput: "+++--",
  pipeControl: "+++--",
  seatRename: "+++--",
  bypassOnFirstLaunch: "+++--",
  harnessProfilesCheck: "+++--",
  resolveSession: "+++--",
  inboxStatus: "+++--",
  killEpisode: "+++--",
  submitDraft: "+++--",
  spawnIsolated: "+----",
  isolationStatus: "+----",
  isolationReconcile: "+----",
  done: "+++--",
  result: "++++-",
  waitCapacity: "+++--",
  fleet: "+++--",
  fleetMeter: "+++--",
  attemptLeases: "+----",
  taskSignals: "+----",
};

const START_MS = 1000;
const UUID_LAST_GROUP_DIGITS = 12;
const HEX_DIGITS_PER_BYTE = 2;

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`test seat name ${raw} is not canonical`);
  }
  return parsed.value;
}

function roleNamed(raw: string): Principal {
  const parsed = parseRoleName(raw);
  if (!parsed.ok) {
    throw new Error(`test role name ${raw} is not valid`);
  }
  return { kind: "role", role: parsed.value };
}

const own = seatNamed("builder-a");
const other = seatNamed("reviewer-b");

/** Each column's caller and the seat its call names. */
const CALLERS: readonly { readonly principal: Principal; readonly target: SeatName }[] = [
  { principal: { kind: "host" }, target: other },
  { principal: roleNamed("gym"), target: other },
  { principal: { kind: "seat", seat: own }, target: other },
  { principal: { kind: "attach", seat: own, mintId: "0000000000000001" }, target: own },
  { principal: { kind: "attach", seat: own, mintId: "0000000000000001" }, target: other },
];

/** Randomness at the edge: a counter, so every id drawn is distinct. */
function countingIds(): IdSource {
  let drawn = 0;
  return {
    uuid(): string {
      drawn += 1;
      return `00000000-0000-4000-8000-${String(drawn).padStart(UUID_LAST_GROUP_DIGITS, "0")}`;
    },
    token(bytes: TokenBytes): string {
      drawn += 1;
      return String(drawn).padStart(bytes * HEX_DIGITS_PER_BYTE, "0");
    },
  };
}

const clock = createManualClock(START_MS);
const ids = countingIds();
/** What the extensions hold open, closed once every answer is read. */
const running = new DisposableStack();

/** The extensions the daemon runs, built as its root builds them, over memory stores. */
function runningExtensions(): readonly VerbExtensionFactory[] {
  const signals = createTaskSignals(clock, ids);
  const deliveries = createDeliveryRepositoryMemory();
  const observer = createFleetObserver(ids.uuid(), { now: () => clock.now(), ledger: () => undefined });
  return [
    signals.extension,
    (services: FeatureServices): VerbExtension =>
      fleetExtension({
        features: services,
        signals: signals.sink,
        episodes: createEpisodeRepositoryMemory(),
        openAtStart: new Set(),
        observer,
        store: () => undefined,
        now: () => clock.now(),
        outbox: { stampMessage, sizeRefusalOf, find: deliveries.findManaged },
      }),
    ({ seats, seatChanges }: FeatureServices): VerbExtension =>
      running.use(
        createAttemptLeases({
          clock,
          ids,
          seats,
          seatChanges,
          fingerprint: (id: string) => id,
          store: memoryAttemptStore,
        }),
      ),
  ];
}

const features = createMemoryFeatures({ clock, ids, extensions: runningExtensions() });

afterAll(() => {
  running.dispose();
});

/** The arguments a call sends: the seat it names, in the argument the verb's table entry names, or `seat`. */
function argumentsNaming(verb: string, seat: SeatName): JsonObject {
  if (isVerbName(verb)) {
    return { [verbSpecOf(verb).targetArgument ?? "seat"]: seat };
  }
  return { seat };
}

/** The daemon's answers for one verb, one character a caller. */
function answersFor(verb: string): string {
  return CALLERS.map(({ principal, target }) => {
    const args = argumentsNaming(verb, target);
    const refusal = precheckVerb({ features: features.ports, principal, verb, args });
    if (refusal?.code === "PRINCIPAL_DENIED") {
      return "-";
    }
    return "+";
  }).join("");
}

describe("who may call each verb, as the daemon answers before the call runs", () => {
  test("every verb the daemon serves has a recorded answer, and no answer names a verb it does not serve", () => {
    const extensionVerbs = features.ports.extensions.flatMap((extension) => [...extension.verbs.keys()]);
    expect(new Set([...VERB_NAMES, ...extensionVerbs])).toEqual(new Set(Object.keys(ANSWERS)));
  });

  test.each(Object.entries(ANSWERS))(
    "%s answers host, role, seat, attach on its seat, attach elsewhere as %s",
    (verb, answers) => {
      expect(answersFor(verb)).toBe(answers);
    },
  );
});

/** The access a served verb's row gives it: the protocol's table for a core verb, its extension for another. */
function accessOf(verb: string): VerbAccess | ExtensionAccess {
  if (isVerbName(verb)) {
    return verbSpecOf(verb).access;
  }
  const served = extensionVerbOf(features.ports.extensions, verb);
  if (served === undefined) {
    throw new Error(`no running extension serves ${verb}`);
  }
  return served.access;
}

/** What a row's access says each caller hears, in the columns of `ANSWERS`. */
function answersOf(access: VerbAccess | ExtensionAccess): string {
  let roleAndSeat = "-";
  if (access.callers === "everyone") {
    roleAndSeat = "+";
  }
  let attachOwn = "-";
  if (access.attach === "ownSeat") {
    attachOwn = "+";
  }
  return `+${roleAndSeat}${roleAndSeat}${attachOwn}-`;
}

describe("the daemon decides who may call a verb by the verb's own row, and by nothing else", () => {
  const served = [
    ...VERB_NAMES,
    ...features.ports.extensions.flatMap((extension) => [...extension.verbs.keys()]),
  ];
  test.each(served)("%s is answered as its row's access says", (verb) => {
    expect(answersFor(verb)).toBe(answersOf(accessOf(verb)));
  });
});
