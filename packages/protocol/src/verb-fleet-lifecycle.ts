import { CAPABILITY } from "./capabilities.ts";
import {
  readDeclareResult,
  readRecoverResult,
  readStartResult,
  readStopResult,
  readUndeclareResult,
} from "./verb-results-lifecycle.ts";
import type { VerbArgumentMap, VerbResultMap } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";
import { DECLARE_IF_ABSENT_CAPABILITY, parseDeclare, parseResume, parseStart } from "./verbs-lifecycle.ts";
import { parseNothing, parseSeatOnly } from "./verbs-seat-or-nothing.ts";
import { WORK_LABEL_CAPABILITY } from "./work-label.ts";

type FleetLifecycleName = "declare" | "undeclare" | "start" | "stop" | "resume" | "restart" | "recover";

/**
 * The fleet verbs, rows of the protocol's one table (`verbs.ts`), which spreads them in their place. All seven are
 * behind `seat-lifecycle`, which an older daemon calls `fleet-lifecycle`. A seat drives lifecycle, as the host does.
 */
export const FLEET_LIFECYCLE_VERBS: {
  readonly [Name in FleetLifecycleName]: VerbSpec<VerbArgumentMap[Name], VerbResultMap[Name]>;
} = {
  declare: {
    access: {
      callers: "everyone",
      attach: "never",
      web: "control",
      mode: "exclusive",
      targetRelations: ["owned-child", "granted"],
    },
    waits: false,
    targetArgument: "seat",
    capability: CAPABILITY.seatLifecycle,
    addedCapabilities: [
      { capability: DECLARE_IF_ABSENT_CAPABILITY, place: 29, optIn: undefined },
      { capability: WORK_LABEL_CAPABILITY, place: 32, optIn: undefined },
    ],
    parseArguments: parseDeclare,
    readResult: readDeclareResult,
  },
  undeclare: {
    access: {
      callers: "everyone",
      attach: "never",
      web: "control",
      mode: "exclusive",
      targetRelations: ["owned-child", "granted"],
    },
    waits: false,
    targetArgument: "seat",
    capability: CAPABILITY.seatLifecycle,
    parseArguments: parseSeatOnly,
    readResult: readUndeclareResult,
  },
  start: {
    access: {
      callers: "everyone",
      attach: "never",
      web: "control",
      mode: "exclusive",
      targetRelations: ["owned-child", "granted"],
    },
    waits: false,
    targetArgument: "seat",
    capability: CAPABILITY.seatLifecycle,
    parseArguments: parseStart,
    readResult: readStartResult,
  },
  stop: {
    access: {
      callers: "everyone",
      attach: "never",
      web: "control",
      mode: "exclusive",
      targetRelations: ["owned-child", "granted"],
    },
    waits: false,
    targetArgument: "seat",
    capability: CAPABILITY.seatLifecycle,
    parseArguments: parseSeatOnly,
    readResult: readStopResult,
  },
  resume: {
    access: {
      callers: "everyone",
      attach: "never",
      web: "control",
      mode: "exclusive",
      targetRelations: ["owned-child", "granted"],
    },
    waits: false,
    targetArgument: "seat",
    capability: CAPABILITY.seatLifecycle,
    parseArguments: parseResume,
    readResult: readStartResult,
  },
  restart: {
    access: {
      callers: "everyone",
      attach: "never",
      web: "control",
      mode: "exclusive",
      targetRelations: ["owned-child", "granted"],
    },
    waits: false,
    targetArgument: "seat",
    capability: CAPABILITY.seatLifecycle,
    parseArguments: parseResume,
    readResult: readStartResult,
  },
  recover: {
    access: {
      callers: "everyone",
      attach: "never",
      web: "control",
      mode: "admin",
      targetRelations: ["host"],
    },
    waits: false,
    targetArgument: undefined,
    capability: CAPABILITY.seatLifecycle,
    parseArguments: parseNothing,
    readResult: readRecoverResult,
  },
};
