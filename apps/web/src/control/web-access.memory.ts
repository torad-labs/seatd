import { WORKSPACE_LIMITS } from "@seatd/protocol/workspace.types";
import type { WebAccessMode, WebGrant, WebSession } from "./web-access.types.ts";

const INVITATION_LIFETIME_MS = 60_000;
const SESSION_LIFETIME_MS = 28_800_000;
const MAX_INVITATIONS = 32;
const MAX_SESSIONS = 64;
const MAX_VIEWERS = 4;
// Each viewer retains one catalog and up to the workspace's bounded pane count.
const MAX_OBSERVERS: number = MAX_VIEWERS * (WORKSPACE_LIMITS.panes + 1);
const CREDENTIAL_PATTERN = /^[a-f0-9]{64}$/u;

interface StoredGrant extends WebGrant {
  readonly credential: string;
  readonly disconnects: Set<() => void>;
}
interface AccessOptions {
  now(): number;
  credential(): string;
  isEqualCredential(candidate: string, expected: string): boolean;
}
interface WebAccessStore {
  invite(role: string, mode: WebAccessMode): WebSession;
  exchange(credential: string): WebSession | undefined;
  authenticate(credential: string): WebGrant | undefined;
  observe(credential: string, disconnect: () => void): (() => void) | undefined;
  revokeSession(credential: string): boolean;
  revoke(): number;
}

function disconnectGrant(grant: StoredGrant): void {
  for (const disconnect of grant.disconnects) {
    disconnect();
  }
}
function publicSession(grant: StoredGrant): WebSession {
  return { credential: grant.credential, role: grant.role, mode: grant.mode, expiresAt: grant.expiresAt };
}

class WebAccessMemory implements WebAccessStore {
  readonly #options: AccessOptions;
  readonly #invitations: StoredGrant[] = [];
  readonly #sessions: StoredGrant[] = [];

  constructor(options: AccessOptions) {
    this.#options = options;
  }

  #prune(grants: StoredGrant[]): void {
    for (let index = grants.length - 1; index >= 0; index -= 1) {
      const grant = grants[index];
      if (grant !== undefined && grant.expiresAt <= this.#options.now()) {
        grants.splice(index, 1);
        disconnectGrant(grant);
      }
    }
  }

  #findGrant(grants: StoredGrant[], credential: string): StoredGrant | undefined {
    this.#prune(grants);
    if (!CREDENTIAL_PATTERN.test(credential)) {
      return undefined;
    }
    let found: StoredGrant | undefined;
    for (const grant of grants) {
      if (this.#options.isEqualCredential(credential, grant.credential)) {
        found = grant;
      }
    }
    return found;
  }

  invite(role: string, mode: WebAccessMode): WebSession {
    this.#prune(this.#invitations);
    if (this.#invitations.length >= MAX_INVITATIONS) {
      throw new Error("Too many outstanding web invitations; revoke them or wait for expiry");
    }
    const grant: StoredGrant = {
      credential: this.#options.credential(),
      expiresAt: this.#options.now() + INVITATION_LIFETIME_MS,
      role,
      mode,
      disconnects: new Set(),
    };
    this.#invitations.push(grant);
    return publicSession(grant);
  }

  exchange(credential: string): WebSession | undefined {
    const invitation = this.#findGrant(this.#invitations, credential);
    this.#prune(this.#sessions);
    if (invitation === undefined || this.#sessions.length >= MAX_SESSIONS) {
      return undefined;
    }
    this.#invitations.splice(this.#invitations.indexOf(invitation), 1);
    const grant = {
      ...invitation,
      credential: this.#options.credential(),
      expiresAt: this.#options.now() + SESSION_LIFETIME_MS,
    };
    this.#sessions.push(grant);
    return publicSession(grant);
  }

  authenticate(credential: string): WebGrant | undefined {
    const grant = this.#findGrant(this.#sessions, credential);
    if (grant === undefined) {
      return undefined;
    }
    return { role: grant.role, mode: grant.mode, expiresAt: grant.expiresAt };
  }

  observe(credential: string, disconnect: () => void): (() => void) | undefined {
    const grant = this.#findGrant(this.#sessions, credential);
    if (grant === undefined || grant.disconnects.size >= MAX_OBSERVERS) {
      return undefined;
    }
    grant.disconnects.add(disconnect);
    return (): void => {
      grant.disconnects.delete(disconnect);
    };
  }

  revokeSession(credential: string): boolean {
    const grant = this.#findGrant(this.#sessions, credential);
    if (grant === undefined) {
      return false;
    }
    this.#sessions.splice(this.#sessions.indexOf(grant), 1);
    disconnectGrant(grant);
    return true;
  }

  revoke(): number {
    const count = this.#sessions.length + this.#invitations.length;
    this.#invitations.length = 0;
    for (const grant of this.#sessions.splice(0)) {
      disconnectGrant(grant);
    }
    return count;
  }
}

function createWebAccessStore(options: AccessOptions): WebAccessStore {
  return new WebAccessMemory(options);
}

export { createWebAccessStore, type WebAccessStore };
