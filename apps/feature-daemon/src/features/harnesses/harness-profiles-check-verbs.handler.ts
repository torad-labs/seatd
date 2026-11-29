import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { NoArguments } from "@seatd/protocol/verbs-seat-or-nothing";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { HarnessProfilesCheck, ProfilesCheck } from "./harness-profiles-check.port.ts";

/*
 * `harnessProfilesCheck`: the daemon's own verdict on its profiles file, as a reload would read it now. It names no
 * seat and changes nothing; a reload is still what puts the file in use.
 */

type CheckContext = VerbContext<{ readonly harnessProfiles: HarnessProfilesCheck }>;

function resultOf(path: string, checked: ProfilesCheck): JsonObject {
  if (checked.kind === "usable") {
    return {
      file: path,
      usable: true,
      providers: [...checked.providers],
      warnings: [...checked.warnings],
      switches: [...(checked.switches ?? [])],
    };
  }
  return { file: path, usable: false, providers: [], warnings: [], reason: checked.reason };
}

async function runHarnessProfilesCheck(context: CheckContext, _args: NoArguments): Promise<VerbReply> {
  const { harnessProfiles } = context.features;
  const checked = await harnessProfiles.check();
  return { kind: "reply", result: resultOf(harnessProfiles.path, checked) };
}

/** The verb the profiles file is judged through. */
export function harnessProfilesCheckVerbs(features: { readonly harnessProfiles: HarnessProfilesCheck }): {
  readonly harnessProfilesCheck: VerbHandler<NoArguments, VerbReply>;
} {
  return {
    harnessProfilesCheck: handlerOf(features, { run: runHarnessProfilesCheck }),
  };
}
