import { readToken, rootsOwnToken } from "@seatd/client/fleet-connection";
import { chooseTokenSource } from "@seatd/client/fleet-root";
import { createSeatdClient, managed } from "@seatd/client/seatd-client";
import type { ControlPeer } from "@seatd/host/control-peer";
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

/**
 * The credential a program command sends to `root`. A role is its token file in the root, whoever asks. Otherwise it
 * is the seat's token, so a seat acts as itself, or the host token beside the socket; a seat's token the daemon at
 * `root` does not know belongs to another root's daemon, and this root's host token is sent in its place.
 */
async function credential(root: string, role?: string): Promise<Credential> {
  if (role !== undefined) {
    return { token: (await Bun.file(rolePath(root, role)).text()).trim(), role };
  }
  const source = chooseTokenSource({ root, env: Bun.env, mode: "attach" });
  if (!source.ok) {
    throw new Error("conflicting credential names");
  }
  const found = await readToken(source.value);
  if (!found.ok) {
    throw new Error(`Cannot read ${found.error.tokenPath}: ${found.error.cause}`);
  }
  if (found.value === undefined) {
    throw new Error(`No daemon credential in ${root}; start seatd daemon or select its root with --root DIR`);
  }
  const known = await createSeatdClient({ socketPath: daemonAddress(root), token: found.value });
  if (known.ok) {
    known.value.close();
    return { token: found.value };
  }
  return { token: (await rootsOwnToken(root, source.value, known.error)) ?? found.value };
}

interface OwnerMatch {
  accepts(token: string): boolean;
}

async function authenticate(root: string, proof: Credential, matches: OwnerMatch): Promise<Principal> {
  if (typeof proof.token !== "string" || proof.token.length === 0) {
    throw new Error("credential required");
  }
  if (proof.role === undefined) {
    if (matches.accepts(proof.token)) {
      return { kind: "host" };
    }
    return episode(root, proof.token);
  }
  const expected = (await Bun.file(rolePath(root, proof.role)).text()).trim();
  if (expected !== proof.token) {
    throw new Error("role credential refused");
  }
  const live = await createSeatdClient({ socketPath: daemonAddress(root), token: proof.token });
  if (!live.ok) {
    throw new Error("daemon rejected workflow credential");
  }
  live.value.close();
  return { kind: "role", role: proof.role };
}

async function episode(root: string, token: string): Promise<Principal> {
  const live = await command(root, { op: "identifyEpisode", token });
  return { kind: "seat", seat: live.seat, episode: live.episode };
}

/** Same unscoped lifecycle principals as Wire-1, not tap administrators: a role, or a seat with its live episode.
 * The peer check precedes this lookup. An attach grant cannot call whoami. */
async function lifecycleCaller(root: string, token: string): Promise<Principal> {
  const connection = await createSeatdClient({ socketPath: daemonAddress(root), token });
  if (!connection.ok) {
    throw new Error("Invalid program credential");
  }
  try {
    const caller = await connection.value.call("whoami", { args: { kind: true }, read: readWhoamiResult });
    if (!caller.ok || (caller.value.kind !== "role" && caller.value.kind !== "seat")) {
      throw new Error("Program lifecycle requires an unscoped role or seat");
    }
    if (caller.value.kind === "role") {
      return { kind: "role", role: caller.value.seat };
    }
  } finally {
    connection.value.close();
  }
  return episode(root, token);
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
      throw new Error(
        `Workflow control requires an unscoped caller and a daemon supporting peer checks (${refusal.heldRealm} lacks ${refusal.requiredMode} on ${refusal.target}; ${refusal.howToGrant})`,
      );
    }
    // Bound to one exchange only. The host-only peer lookup validated this exact
    // credential. A different token still needs its own live episode lookup.
    return { accepts: (candidate: string): boolean => candidate === token };
  } finally {
    live.value.close();
  }
}

export type { OwnerMatch, Principal };
export { authenticate, credential, lifecycleCaller, requireWorkflowPeer };
