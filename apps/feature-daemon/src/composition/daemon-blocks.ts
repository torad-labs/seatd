import { VERB_NAMES } from "@seatd/protocol/verbs";
import { accessVerbs } from "#features/access/access-verbs.handler.ts";
import { historyVerbs } from "#features/activity-history/activity-history-verbs.handler.ts";
import { channelsVerbs } from "#features/channels/channels-verbs.handler.ts";
import { buildsVerbs } from "#features/daemon/builds-verbs.handler.ts";
import { declarationsVerbs } from "#features/declarations/declarations-verbs.handler.ts";
import { doneVerbs } from "#features/done/done-verbs.handler.ts";
import { groupsVerbs } from "#features/groups/groups-verbs.handler.ts";
import { harnessProfilesCheckVerbs } from "#features/harnesses/harness-profiles-check-verbs.handler.ts";
import { hostMemoryVerbs } from "#features/host-memory/host-memory-verbs.handler.ts";
import { inboxStoreVerbs } from "#features/messaging/inbox-store-verbs.handler.ts";
import { messagingVerbs } from "#features/messaging/messaging-verbs.handler.ts";
import { namesVerbs } from "#features/names/names-verbs.handler.ts";
import { screenStateVerbs } from "#features/screen/screen-state.handler.ts";
import { screenVerbs } from "#features/screen/screen-verbs.handler.ts";
import { bypassOnFirstLaunchVerbs } from "#features/seats/first-launch-bypass-verbs.handler.ts";
import { capacityVerbs } from "#features/seats/seat-capacity-verbs.handler.ts";
import { isolationVerbs } from "#features/seats/seat-isolation.handler.ts";
import { pipeControlVerbs } from "#features/seats/seat-pipe-control.handler.ts";
import { pipeVerbs } from "#features/seats/seat-pipe-verbs.handler.ts";
import { seatToolsVerbs } from "#features/seats/seat-tools-verbs.handler.ts";
import { seatVerbs } from "#features/seats/seat-verbs.handler.ts";
import { sessionIdentityVerbs } from "#features/sessions/session-identity-verbs.handler.ts";
import { statusVerbs } from "#features/status/status-verbs.handler.ts";
import { draftSubmitVerbs } from "#features/submit/draft-submit-verbs.handler.ts";
import { submitVerbs } from "#features/submit/submit-verbs.handler.ts";
import { usageVerbs } from "#features/usage/seat-usage-verbs.handler.ts";
import { workspacesVerbs } from "#features/workspaces/workspaces-verbs.handler.ts";
import type { CoreVerbHandlers, FeatureServices } from "#server/feature-ports.port.ts";
import { serverVerbs } from "#server/server-verbs.service.ts";

/*
 * Declarative registry of core verb blocks (04-dependency-injection.md, Blocks): each feature folder exposes
 * one `VerbBlock` factory, registered by a single entry in `CORE_VERB_BLOCKS`. Assembly builds each block once,
 * refuses a verb two blocks claim, and refuses a protocol verb no block serves.
 */

type VerbBlock = (services: FeatureServices) => Partial<CoreVerbHandlers>;

const CORE_VERB_BLOCKS: readonly VerbBlock[] = [
  serverVerbs,
  accessVerbs,
  seatVerbs,
  isolationVerbs,
  seatToolsVerbs,
  pipeVerbs,
  pipeControlVerbs,
  bypassOnFirstLaunchVerbs,
  harnessProfilesCheckVerbs,
  screenVerbs,
  screenStateVerbs,
  submitVerbs,
  draftSubmitVerbs,
  declarationsVerbs,
  messagingVerbs,
  inboxStoreVerbs,
  statusVerbs,
  sessionIdentityVerbs,
  workspacesVerbs,
  channelsVerbs,
  groupsVerbs,
  usageVerbs,
  historyVerbs,
  namesVerbs,
  doneVerbs,
  capacityVerbs,
  buildsVerbs,
  hostMemoryVerbs,
];

function mergeVerbBlocks(services: FeatureServices, blocks: readonly VerbBlock[]): Partial<CoreVerbHandlers> {
  const merged: Partial<CoreVerbHandlers> = {};
  for (const buildBlock of blocks) {
    const built = buildBlock(services);
    for (const verb of Object.keys(built)) {
      if (Object.hasOwn(merged, verb)) {
        throw new Error(`core verb '${verb}' is claimed by more than one block`);
      }
    }
    Object.assign(merged, built);
  }
  return merged;
}

/** Each block typed its handlers by verb, so the merge is the whole record once every protocol verb is in it. */
function servesEveryVerb(merged: Partial<CoreVerbHandlers>): merged is CoreVerbHandlers {
  return VERB_NAMES.every((verb) => merged[verb] !== undefined);
}

function verbHandlersOf(services: FeatureServices): CoreVerbHandlers {
  const merged = mergeVerbBlocks(services, CORE_VERB_BLOCKS);
  if (!servesEveryVerb(merged)) {
    const missing = VERB_NAMES.filter((verb) => merged[verb] === undefined);
    throw new Error(`no core verb block serves ${missing.join(", ")}`);
  }
  return merged;
}

export type { VerbBlock };
export { CORE_VERB_BLOCKS, mergeVerbBlocks, verbHandlersOf };
