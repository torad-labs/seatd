import { readToken, socketPathIn } from "@seatd/client/fleet-connection";
import { chooseTokenSource } from "@seatd/client/fleet-root";
import { createSeatdClient } from "@seatd/client/seatd-client";
import type { ControlPeer } from "@seatd/host/control-peer";
import type { Principal } from "../run/graph.types.ts";
import { command } from "../run/managed.adapter.ts";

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

async function credential(root: string, role?: string): Promise<Credential> {
  const source = chooseTokenSource({ root, env: Bun.env, mode: "attach" });
  if (!source.ok) {
    throw new Error("conflicting credential names");
  }
  if (role !== undefined) {
    if (source.value.kind !== "hostFile") {
      throw new Error("explicit seat or attach credentials cannot assume a workflow role");
    }
    return { token: (await Bun.file(rolePath(root, role)).text()).trim(), role };
  }
  const found = await readToken(source.value);
  if (!found.ok || found.value === undefined) {
    throw new Error("workflow client has no credential");
  }
  return { token: found.value };
}

async function authenticate(root: string, proof: Credential): Promise<Principal> {
  if (typeof proof.token !== "string" || proof.token.length === 0) {
    throw new Error("credential required");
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
    const live = await command(root, { op: "identifyEpisode", token: proof.token });
    return { kind: "seat", seat: live.seat, episode: live.episode };
  }
  const live = await createSeatdClient({ socketPath: socketPathIn(root), token: proof.token });
  if (!live.ok) {
    throw new Error("daemon rejected workflow credential");
  }
  live.value.close();
  if (proof.role !== undefined) {
    return { kind: "role", role: proof.role };
  }
  return { kind: "host" };
}

export type { Credential };
export { authenticate, credential };

/** A coordinator credential authenticates the lookup, not the caller on workflows.sock. */
export async function requireWorkflowPeer(root: string, peer: ControlPeer): Promise<void> {
  const decision = await command(root, { op: "peerAuthority", ...peer });
  if (!decision.isAllowed) {
    throw new Error("Workflow control requires an unscoped caller; ask the owner to submit the request");
  }
}
