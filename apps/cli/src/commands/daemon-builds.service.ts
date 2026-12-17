import { describeFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { readBuildsResult } from "@seatd/protocol/verb-builds";
import { verbSpecOf } from "@seatd/protocol/verbs";
import type { HeardBuilds } from "../cli/doctor-build.policy.ts";

/** The capability a daemon lists in its hello when it answers `builds`. */
const BUILDS_CAPABILITY: string | undefined = verbSpecOf("builds").capability;

/**
 * The builds a connected daemon names through `builds`: its own and its holder's. A daemon whose hello does not list
 * `builds` is older than build identities and names none, and is never asked. A daemon that lists it but whose answer
 * did not come is not an older one: what went wrong is said, and nothing is concluded about its build.
 */
export async function daemonBuildsOf(client: SeatdClient): Promise<HeardBuilds> {
  if (BUILDS_CAPABILITY === undefined || !client.hello.capabilities.includes(BUILDS_CAPABILITY)) {
    return { kind: "older" };
  }
  const answered = await client.call("builds", { read: readBuildsResult });
  if (!answered.ok) {
    return { kind: "unasked", reason: describeFailure(answered.error) };
  }
  return { kind: "named", ...answered.value };
}
