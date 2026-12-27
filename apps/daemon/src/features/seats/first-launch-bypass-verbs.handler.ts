import type { BypassFirstLaunchArguments } from "@seatd/protocol/verb-bypass-first-launch";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { FirstLaunchBypass } from "./first-launch-bypass.service.ts";

/*
 * `bypassOnFirstLaunch` (docs/architecture.md section 3): records the one-shot fact that a session's first
 * matching launch runs in bypass. The daemon holds it in memory for ten minutes; a restart of the daemon
 * lapses it early. It names no seat, and it checks none: the fact waits for a launch that matches, and
 * one that never comes lapses.
 */

type BypassContext = VerbContext<{ readonly firstLaunchBypass: FirstLaunchBypass }>;

/** Records the fact for the session the call names, replacing whatever was held for it. */
function runBypassOnFirstLaunch(
  context: BypassContext,
  args: BypassFirstLaunchArguments,
): Promise<VerbReply> {
  context.features.firstLaunchBypass.record(args.session);
  return Promise.resolve({ kind: "reply", result: {} });
}

/** The verb the session's one-shot bypass is set through. */
export function bypassOnFirstLaunchVerbs(features: { readonly firstLaunchBypass: FirstLaunchBypass }): {
  readonly bypassOnFirstLaunch: VerbHandler<BypassFirstLaunchArguments, VerbReply>;
} {
  return {
    bypassOnFirstLaunch: handlerOf(features, { run: runBypassOnFirstLaunch }),
  };
}
