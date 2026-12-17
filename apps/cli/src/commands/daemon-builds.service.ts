import type { SeatdClient } from "@seatd/client/seatd-client";
import { readBuildsResult } from "@seatd/protocol/verb-builds";
import { verbSpecOf } from "@seatd/protocol/verbs";
import type { HeardBuilds } from "../cli/doctor-build.policy.ts";

/** The capability a daemon lists in its hello when it answers `builds`. */
const BUILDS_CAPABILITY: string | undefined = verbSpecOf("builds").capability;

/** What a daemon that names no build is heard as: an older one, with no holder's build to say. */
const NAMES_NONE: HeardBuilds = { daemon: undefined, holder: undefined };

/**
 * The builds a connected daemon names through `builds`: its own and its holder's. A daemon whose hello does not list
 * `builds` is older than build identities and names none, and is never asked.
 */
export async function daemonBuildsOf(client: SeatdClient): Promise<HeardBuilds> {
  if (BUILDS_CAPABILITY === undefined || !client.hello.capabilities.includes(BUILDS_CAPABILITY)) {
    return NAMES_NONE;
  }
  const answered = await client.call("builds", { read: readBuildsResult });
  if (!answered.ok) {
    return NAMES_NONE;
  }
  return answered.value;
}
