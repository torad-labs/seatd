import { type BuildIdentity, buildIdentityWire, readBuildIdentity } from "./build-identity.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { objectOf } from "./result-field-readers.ts";
import type { VerbSpec } from "./verb-spec.ts";
import { type NoArguments, parseNothing } from "./verbs-seat-or-nothing.ts";

/*
 * `builds`: which build the daemon is, and its terminal holder's. A verb, not the hello: the hello's bytes are what
 * every existing client reads, and a client that never calls `builds` sees exactly what it saw before. A client asks
 * only a daemon whose hello lists `builds`; an older daemon names no build.
 */

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly builds: VerbShape<NoArguments, BuildsResult>;
  }
}

/** Offered behind this capability: the verb. */
const BUILDS_CAPABILITY = "builds";
const CAPABILITY_PLACE = 51;

/** The builds a daemon answers with. Its own is required, so no daemon can answer without it. */
interface DaemonBuilds {
  readonly daemon: BuildIdentity;
  /** Its holder's: null from a holder older than build identities, undefined while it has no holder. */
  readonly holder: BuildIdentity | null | undefined;
}

/** The builds as a client reads them. */
type BuildsResult = DaemonBuilds;

/** The reply: the daemon's build, and the holder's, `null` when it names none and absent while there is no holder. */
function buildsResultWire(builds: DaemonBuilds): JsonObject {
  const wire: Record<string, JsonValue> = { daemon: buildIdentityWire(builds.daemon) };
  if (builds.holder === null) {
    wire.holder = null;
  }
  if (builds.holder !== null && builds.holder !== undefined) {
    wire.holder = buildIdentityWire(builds.holder);
  }
  return wire;
}

/** The holder's build as the reply names it; one this build cannot read is read as naming none. */
function holderOf(value: JsonValue | undefined): BuildIdentity | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  return readBuildIdentity(value) ?? null;
}

function readBuildsResult(result: JsonValue): ParseResult<BuildsResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const daemon = readBuildIdentity(shape.value.daemon);
  if (daemon === undefined) {
    return malformed("reply has no daemon build");
  }
  return ok({ daemon, holder: holderOf(shape.value.holder) });
}

/**
 * The host, a role or a seat may ask; it names no seat and changes nothing. An attach token may not, and the browser
 * gateway forwards it only under a control grant, as it does `harnessProfilesCheck`: a viewer needs no build.
 */
const BUILDS_VERB: VerbSpec<NoArguments, BuildsResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "observe",
    targetRelations: ["granted", "host"],
  },
  waits: false,
  targetArgument: undefined,
  capability: BUILDS_CAPABILITY,
  addedCapabilities: [{ capability: BUILDS_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined }],
  parseArguments: parseNothing,
  readResult: readBuildsResult,
};

export type { BuildsResult, DaemonBuilds };
export { BUILDS_VERB, buildsResultWire, readBuildsResult };
