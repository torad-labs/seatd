import { afterAll, describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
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
 * The daemon's answer to each verb's frame before the call runs, one character a caller: `+` when the call goes on
 * to run, `m` when its arguments are refused MALFORMED, and for PRINCIPAL_DENIED the reason text it is refused with:
 * `h` "<verb> is open to the local host only", `o` "attach: principal is seat-scoped interactive — <verb> is outside
 * its verb set", `a` "attach: principal may only address its own seat". The columns are the callers of `CALLERS`.
 * Every core verb and every verb of the extensions the daemon runs has a row. Each answer is the one the daemon gave
 * before access moved into the verb table, but for an attach token on the three isolation verbs, which was `h` and is
 * `o`, as it is for every other verb closed to an attach token.
 */
const ANSWERS: Readonly<Record<string, string>> = {
  spawn: "mmmmoommmo",
  write: "mmmmmammma",
  submit: "mmmmoommmo",
  readScreen: "+++++ammma",
  resize: "+++++ammma",
  signal: "mmmmoommmo",
  kill: "++++oommmo",
  attach: "+++++ammma",
  subscribe: "++++oommmo",
  list: "++++oo+++o",
  alive: "++++oommmo",
  quiesce: "++++oo+++o",
  whoami: "++++oo+++o",
  [ATTACH_TOKEN_MINT]: "++++oommmo",
  declare: "mmmmoommmo",
  undeclare: "++++oommmo",
  start: "++++oommmo",
  stop: "++++oommmo",
  resume: "++++oommmo",
  restart: "++++oommmo",
  recover: "++++oo+++o",
  sendMessage: "mmmmoommmo",
  deliveryStatus: "mmmmoommmo",
  status: "++++oommmo",
  identify: "mmmmoommmo",
  capture: "++++oommmo",
  watch: "+++++ammma",
  watchResize: "+++++ammma",
  sessionInspect: "++++oommmo",
  sessionBind: "mmmmoommmo",
  sessionClear: "mmmmoommmo",
  workspaceList: "++++oo+++o",
  workspaceGet: "mmmmoommmo",
  workspaceCreate: "mmmmoommmo",
  workspaceEdit: "mmmmoommmo",
  workspaceDelete: "mmmmoommmo",
  readStyledScreen: "++++oommmo",
  seatInfo: "++++oommmo",
  seatProcessCheck: "mmmmoommmo",
  signalLeader: "mmmmoommmo",
  waitFor: "mmmmoommmo",
  signalChannel: "mmmmoommmo",
  logOutput: "++++oommmo",
  respawn: "++++oommmo",
  groupSet: "mmmmoommmo",
  groupStatus: "mmmmoommmo",
  screenState: "++++oommmo",
  seatUsage: "++++oo+++o",
  activityHistory: "+++++a+++a",
  pipeSpawn: "mmmmoommmo",
  pipeModelSwitches: "mmmmoommmo",
  pipeReport: "mmmmoommmo",
  pipeInput: "mmmmoommmo",
  pipeControl: "mmmmoommmo",
  seatRename: "mmmmoommmo",
  bypassOnFirstLaunch: "mmmmoommmo",
  harnessProfilesCheck: "++++oo+++o",
  resolveSession: "++++oommmo",
  inboxStatus: "mmmmoommmo",
  killEpisode: "mmmmoommmo",
  submitDraft: "++++oommmo",
  spawnIsolated: "mhhhoomhho",
  isolationStatus: "+hhhoo+hho",
  isolationReconcile: "mhhhoo+hho",
  done: "mmmmoommmo",
  result: "+++++ammma",
  waitCapacity: "++++oo+++o",
  builds: "++++oo+++o",
  subscribeEvents: "mmmmoommmo",
  waitMemory: "mmmmoommmo",
  taskSignals: "mhhhoomhho",
  fleet: "mmmmoommmo",
  fleetMeter: "mmmmoommmo",
  attemptLeases: "mhhhoomhho",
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

const attachToken: Principal = { kind: "attach", seat: own, mintId: "0000000000000001" };
const seatToken: Principal = { kind: "seat", seat: own };

/**
 * Each column's caller and the seat its call names: the host, a configured role, a seat's own token on its own
 * seat and on another, and an attach token on its own seat and on another; then the host, the role, the seat
 * token and the attach token with a call that names no seat.
 */
const CALLERS: readonly { readonly principal: Principal; readonly target: SeatName | undefined }[] = [
  { principal: { kind: "host" }, target: other },
  { principal: roleNamed("gym"), target: other },
  { principal: seatToken, target: own },
  { principal: seatToken, target: other },
  { principal: attachToken, target: own },
  { principal: attachToken, target: other },
  { principal: { kind: "host" }, target: undefined },
  { principal: roleNamed("gym"), target: undefined },
  { principal: seatToken, target: undefined },
  { principal: attachToken, target: undefined },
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

/** The arguments a call sends: the seat it names, in the argument the verb's table entry names or `seat`, or none. */
function argumentsNaming(verb: string, seat: SeatName | undefined): JsonObject {
  if (seat === undefined) {
    return {};
  }
  if (isVerbName(verb)) {
    return { [verbSpecOf(verb).targetArgument ?? "seat"]: seat };
  }
  return { seat };
}

/** The character `ANSWERS` writes for a refusal, or the refusal itself when it is none the record knows. */
function answerOf(verb: string, refusal: WireFailure | undefined): string {
  if (refusal === undefined) {
    return "+";
  }
  const known = new Map([
    ["MALFORMED", "m"],
    [`PRINCIPAL_DENIED ${verb} is open to the local host only`, "h"],
    [`PRINCIPAL_DENIED attach: principal is seat-scoped interactive — ${verb} is outside its verb set`, "o"],
    ["PRINCIPAL_DENIED attach: principal may only address its own seat", "a"],
  ]);
  const said = `${refusal.code} ${refusal.reason}`;
  return known.get(said) ?? known.get(refusal.code) ?? `[${said}]`;
}

/** The daemon's answers for one verb, one character a caller. */
function answersFor(verb: string): string {
  return CALLERS.map(({ principal, target }) => {
    const args = argumentsNaming(verb, target);
    return answerOf(verb, precheckVerb({ features: features.ports, principal, verb, args }));
  }).join("");
}

describe("who may call each verb, as the daemon answers before the call runs", () => {
  test("every verb the daemon serves has a recorded answer, and no answer names a verb it does not serve", () => {
    const extensionVerbs = features.ports.extensions.flatMap((extension) => [...extension.verbs.keys()]);
    expect(new Set([...VERB_NAMES, ...extensionVerbs])).toEqual(new Set(Object.keys(ANSWERS)));
  });

  test.each(Object.entries(ANSWERS))("%s is answered, caller by caller, as %s", (verb, answers) => {
    expect(answersFor(verb)).toBe(answers);
  });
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

/** What a row's access says an attach token hears on its own seat, and on another seat or none. */
function attachAnswersOf(access: VerbAccess | ExtensionAccess): {
  readonly own: string;
  readonly elsewhere: string;
} {
  if (access.callers === "everyone" && access.attach === "ownSeat") {
    return { own: "p", elsewhere: "a" };
  }
  return { own: "o", elsewhere: "o" };
}

/**
 * What a row's access says each caller hears, in the columns of `ANSWERS`: `p` where access lets the call pass,
 * whatever its arguments then hear, and the refusal's character where it does not.
 */
function answersOf(access: VerbAccess | ExtensionAccess): string {
  let roleAndSeat = "h";
  if (access.callers === "everyone") {
    roleAndSeat = "p";
  }
  const attach = attachAnswersOf(access);
  const named = ["p", roleAndSeat, roleAndSeat, roleAndSeat, attach.own, attach.elsewhere];
  return [...named, "p", roleAndSeat, roleAndSeat, attach.elsewhere].join("");
}

/** What access decided of a recorded answer: whether the call passed it, or the refusal it gave. */
function accessPartOf(answers: string): string {
  return answers.replaceAll("+", "p").replaceAll("m", "p");
}

describe("the daemon decides who may call a verb by the verb's own row, and by nothing else", () => {
  const served = [
    ...VERB_NAMES,
    ...features.ports.extensions.flatMap((extension) => [...extension.verbs.keys()]),
  ];
  test.each(served)("%s is answered as its row's access says", (verb) => {
    expect(accessPartOf(answersFor(verb))).toBe(answersOf(accessOf(verb)));
  });
});
