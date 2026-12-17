import { buildsResultWire, type DaemonBuilds } from "@seatd/protocol/verb-builds";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { NoArguments } from "@seatd/protocol/verbs-seat-or-nothing";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";

/*
 * `builds`: which build this daemon is, and its terminal holder's, so `seatd version` and `seatd doctor` can say when
 * an install was not followed by a restart. It names no seat and changes nothing.
 */

/** Where the builds are read: this daemon's own, and the holder's as its welcome named it. */
interface BuildsSource {
  builds(): DaemonBuilds;
}

function runBuilds(context: VerbContext<BuildsSource>, _args: NoArguments): Promise<VerbReply> {
  return Promise.resolve({ kind: "reply", result: buildsResultWire(context.features.builds()) });
}

/** The verb the builds are asked through. */
export function buildsVerbs(features: BuildsSource): {
  readonly builds: VerbHandler<NoArguments, VerbReply>;
} {
  return { builds: handlerOf(features, { run: runBuilds }) };
}
