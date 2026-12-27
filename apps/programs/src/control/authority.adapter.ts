import { readToken } from "@seatd/client/fleet-connection";
import { chooseTokenSource } from "@seatd/client/fleet-root";
import { createSeatdClient, managed } from "@seatd/client/seatd-client";
import type { ControlPeer } from "@seatd/host/control-peer";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { readVariable } from "@seatd/protocol/variable-names";
import type { RealmRefusal } from "@seatd/protocol/verb-spec";
import { readWhoamiResult } from "@seatd/protocol/verb-whoami";
import { daemonAddress } from "../run/daemon-address.adapter.ts";
import { command } from "../run/managed.adapter.ts";

type Principal =
  | { readonly kind: "host" }
  | { readonly kind: "role"; readonly role: string }
  | { readonly kind: "seat"; readonly seat: string; readonly episode: string };

interface Credential {
  token: string;
  role?: string;
}
const ROLE = /^[a-z][a-z0-9-]*$/u;
function rolePath(root: string, role: string): string {
  if (!ROLE.test(role) || role === "host") {
    throw new Error("invalid workflow role");
  }
  return `${root}/${role}.token`;
}

function seatEnvironment(): boolean {
  const seat = readVariable(Bun.env, SEATD_VARIABLE.seat);
  return !seat.ok || seat.value !== undefined;
}

async function credential(root: string, role?: string): Promise<Credential> {
  const source = chooseTokenSource({ root, env: Bun.env, mode: "attach" });
  if (!source.ok) {
    throw new Error("conflicting credential names");
  }
  if (source.value.kind === "hostFile" && seatEnvironment()) {
    throw new Error("Missing seat credential; reconnect the seat or submit from the owner's login session");
  }
  if (role !== undefined) {
    if (source.value.kind !== "hostFile") {
      throw new Error("explicit seat or attach credentials cannot assume a workflow role");
    }
    return { token: (await Bun.file(rolePath(root, role)).text()).trim(), role };
  }
  const found = await readToken(source.value);
  if (!found.ok) {
    throw new Error(`Cannot read ${found.error.tokenPath}: ${found.error.cause}`);
  }
  if (found.value === undefined) {
    throw new Error(`No daemon credential in ${root}; start seatd daemon or select its root with --root DIR`);
  }
  return { token: found.value };
}

interface OwnerMatch {
  accepts(token: string): boolean;
}

async function authenticate(root: string, proof: Credential, matches?: OwnerMatch): Promise<Principal> {
  if (typeof proof.token !== "string" || proof.token.length === 0) {
    throw new Error("credential required");
  }
  if (proof.role === undefined && matches !== undefined) {
    if (matches.accepts(proof.token)) {
      return { kind: "host" };
    }
    return episode(root, proof.token);
  }
  let path = `${root}/host.token`;
  if (proof.role !== undefined) {
    path = rolePath(root, proof.role);
  }
  const expected = (await Bun.file(path).text()).trim();
  if (expected !== proof.token) {
    if (proof.role !== undefined) {
      throw new Error("role credential refused");
    }
    return episode(root, proof.token);
  }
  const live = await createSeatdClient({ socketPath: daemonAddress(root), token: proof.token });
  if (!live.ok) {
    throw new Error("daemon rejected workflow credential");
  }
  live.value.close();
  if (proof.role !== undefined) {
    return { kind: "role", role: proof.role };
  }
  return { kind: "host" };
}

async function episode(root: string, token: string): Promise<Principal> {
  const live = await command(root, { op: "identifyEpisode", token });
  return { kind: "seat", seat: live.seat, episode: live.episode };
}

/** Same unscoped lifecycle principals as Wire-1, not tap administrators.
 * The peer check precedes this lookup. An attach grant cannot call whoami. */
async function lifecycleCaller(root: string, token: string): Promise<void> {
  const connection = await createSeatdClient({ socketPath: daemonAddress(root), token });
  if (!connection.ok) {
    throw new Error("Invalid program credential");
  }
  try {
    const caller = await connection.value.call("whoami", { args: { kind: true }, read: readWhoamiResult });
    if (!caller.ok || (caller.value.kind !== "role" && caller.value.kind !== "seat")) {
      throw new Error("Program lifecycle requires an unscoped role or seat");
    }
  } finally {
    connection.value.close();
  }
}

class WorkflowRealmError extends Error {
  readonly realmRefusal: RealmRefusal;

  constructor(refusal: RealmRefusal) {
    super(
      `Workflow control requires an unscoped caller and a daemon supporting peer checks (${refusal.heldRealm} lacks ${refusal.requiredMode} on ${refusal.target}; ${refusal.howToGrant})`,
    );
    this.name = "WorkflowRealmError";
    this.realmRefusal = refusal;
  }
}

/** A coordinator credential authenticates the lookup, not the caller on seatd.sock. */
async function requireWorkflowPeer(root: string, peer: ControlPeer): Promise<OwnerMatch> {
  const token = (await Bun.file(`${root}/host.token`).text()).trim();
  const live = await createSeatdClient({ socketPath: daemonAddress(root), token });
  if (!live.ok) {
    throw new Error("Cannot authenticate workflow coordinator; check the daemon and --root DIR");
  }
  try {
    const decision = await managed(live.value, { op: "peerAuthority", ...peer });
    if (!(decision.ok && decision.value.isAllowed)) {
      let refusal: RealmRefusal = {
        heldRealm: `scoped:pid:${peer.pid}`,
        requiredMode: "host",
        target: "seatd.sock",
        howToGrant: "Connect to seatd.sock from the owner's Root Realm outside the scoped child.",
      };
      if (decision.ok && decision.value.realmRefusal !== undefined) {
        refusal = decision.value.realmRefusal;
      }
      throw new WorkflowRealmError(refusal);
    }
    // Bound to one exchange only. The host-only peer lookup validated this exact
    // credential. A different token still needs its own live episode lookup.
    return { accepts: (candidate: string): boolean => candidate === token };
  } finally {
    live.value.close();
  }
}

export type { Credential, OwnerMatch, Principal };
export { authenticate, credential, lifecycleCaller, requireWorkflowPeer, WorkflowRealmError };
