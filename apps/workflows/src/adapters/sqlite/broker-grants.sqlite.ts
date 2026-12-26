import type { WorkflowStore } from "./workflows.sqlite.ts";

/** Durable host-side launch binding for a K3 OS-confined child's SEATD_BROKER_FD channel. */
interface BrokerBinding {
  readonly run: string;
  readonly realm: string;
  readonly launchKey: string;
  readonly epoch: number;
  readonly action: string;
  readonly operationId: string;
  readonly deadlineMs: number;
  readonly maxArtifactBytes?: number;
}

type BrokerArtifactKind = "text" | "json" | "file";

interface BrokerArtifactProposal {
  readonly kind: BrokerArtifactKind;
  readonly content: string;
  readonly mediaType?: string;
  readonly path?: string;
}

interface BrokerArtifact {
  readonly id: string;
  readonly kind: BrokerArtifactKind;
  readonly content: string;
  readonly digest: string;
  readonly mediaType?: string;
  readonly path?: string;
}

interface BrokerGrantStatus {
  readonly state: "pending" | "claimed" | "committed" | "revoked" | "quarantined";
  readonly isRevoked: boolean;
}

interface GrantRow {
  readonly operationId: string;
  readonly run: string;
  readonly realm: string;
  readonly launchKey: string;
  readonly epoch: number;
  readonly action: string;
  readonly deadlineMs: number;
  readonly maxArtifactBytes: number;
  readonly claimedIssuer: string | null;
  readonly artifact: string | null;
}

const DEFAULT_K3_MAX_ARTIFACT_BYTES = 262_144;
const HARD_K3_MAX_ARTIFACT_BYTES = 1_048_576;
const encoder = new TextEncoder();

const GRANTS_SCHEMA = `CREATE TABLE IF NOT EXISTS broker_revocations(launch_key TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS broker_grants(
  operation_id TEXT PRIMARY KEY, run TEXT NOT NULL, realm TEXT NOT NULL,
  launch_key TEXT NOT NULL UNIQUE, epoch INTEGER NOT NULL, action TEXT NOT NULL,
  deadline_ms INTEGER NOT NULL, max_artifact_bytes INTEGER NOT NULL,
  claimed_issuer TEXT, artifact TEXT);`;
const SELECT_GRANT_SQL =
  "SELECT operation_id AS operationId, run, realm, launch_key AS launchKey, epoch, action, deadline_ms AS deadlineMs, max_artifact_bytes AS maxArtifactBytes, claimed_issuer AS claimedIssuer, artifact FROM broker_grants";

function validateBinding(binding: BrokerBinding): number {
  const { run, realm, launchKey, action, operationId, epoch, deadlineMs } = binding;
  const nonEmpty = [run, realm, launchKey, action, operationId].every((field) => field.length > 0);
  const validNums =
    Number.isSafeInteger(epoch) && epoch >= 1 && Number.isSafeInteger(deadlineMs) && deadlineMs >= 1;
  if (!(nonEmpty && validNums)) {
    throw new Error("Invalid confined broker binding");
  }
  const limit = binding.maxArtifactBytes ?? DEFAULT_K3_MAX_ARTIFACT_BYTES;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > HARD_K3_MAX_ARTIFACT_BYTES) {
    throw new Error("Invalid confined artifact size limit");
  }
  return limit;
}

function validateProposal(proposal: BrokerArtifactProposal, maxBytes: number): void {
  if (proposal.kind !== "text" && proposal.kind !== "json" && proposal.kind !== "file") {
    throw new Error("Unsupported confined artifact kind");
  }
  if (!proposal.content.isWellFormed() || encoder.encode(proposal.content).length > maxBytes) {
    throw new Error(`Expected at most ${maxBytes} UTF-8 bytes`);
  }
  if (proposal.kind === "json") {
    JSON.parse(proposal.content);
  }
  const { path } = proposal;
  if (
    path !== undefined &&
    (path.length === 0 || path.startsWith("/") || path.includes("..") || path.includes("\0"))
  ) {
    throw new Error("Invalid confined artifact relative path");
  }
}

function matchesGrant(row: GrantRow, b: BrokerBinding): boolean {
  return (
    row.operationId === b.operationId &&
    row.run === b.run &&
    row.realm === b.realm &&
    row.launchKey === b.launchKey &&
    row.epoch === b.epoch &&
    row.action === b.action &&
    row.deadlineMs === b.deadlineMs
  );
}

/** Durable K3 OS-confined grant ledger bound to `(run, realm, launchKey, epoch)`. */
class BrokerGrants {
  private readonly db: WorkflowStore["db"];
  private readonly issuer: string;
  private readonly revocationHooks = new Map<string, Set<() => void>>();

  constructor(db: WorkflowStore["db"], issuer: string) {
    this.db = db;
    this.issuer = issuer;
    db.run(GRANTS_SCHEMA);
  }

  private isRevoked(launchKey: string): boolean {
    return (
      this.db
        .query<{ launchKey: string }, [string]>(
          "SELECT launch_key AS launchKey FROM broker_revocations WHERE launch_key=?",
        )
        .get(launchKey) !== null
    );
  }

  fireRevokeHooks(launchKey: string): void {
    const hooks = this.revocationHooks.get(launchKey);
    if (hooks !== undefined) {
      this.revocationHooks.delete(launchKey);
      for (const hook of hooks) {
        hook();
      }
    }
  }

  onRevoke(launchKey: string, hook: () => void): () => void {
    if (this.isRevoked(launchKey)) {
      hook();
      return (): void => {
        // Already revoked and invoked.
      };
    }
    let hooks = this.revocationHooks.get(launchKey);
    if (hooks === undefined) {
      hooks = new Set();
      this.revocationHooks.set(launchKey, hooks);
    }
    hooks.add(hook);
    return (): void => {
      hooks.delete(hook);
      if (hooks.size === 0) {
        this.revocationHooks.delete(launchKey);
      }
    };
  }

  registerGrant(binding: BrokerBinding): void {
    const maxBytes = validateBinding(binding);
    this.db
      .transaction(() => {
        if (this.isRevoked(binding.launchKey)) {
          throw new Error("Confined grant already revoked");
        }
        const existing = this.db
          .query<GrantRow, [string, string]>(`${SELECT_GRANT_SQL} WHERE operation_id=? OR launch_key=?`)
          .get(binding.operationId, binding.launchKey);
        if (existing !== null) {
          if (!matchesGrant(existing, binding) || existing.maxArtifactBytes !== maxBytes) {
            throw new Error("Conflicting confined grant binding");
          }
          return;
        }
        this.db.run("INSERT INTO broker_grants VALUES (?,?,?,?,?,?,?,?,NULL,NULL)", [
          binding.operationId,
          binding.run,
          binding.realm,
          binding.launchKey,
          binding.epoch,
          binding.action,
          binding.deadlineMs,
          maxBytes,
        ]);
      })
      .immediate();
  }

  claimBound(binding: BrokerBinding): BrokerArtifact | undefined {
    validateBinding(binding);
    return this.db
      .transaction((): BrokerArtifact | undefined => {
        const row = this.db
          .query<GrantRow, [string, string]>(`${SELECT_GRANT_SQL} WHERE operation_id=? AND launch_key=?`)
          .get(binding.operationId, binding.launchKey);
        if (row === null || !matchesGrant(row, binding)) {
          throw new Error("Missing or mismatched confined grant");
        }
        if (row.artifact !== null) {
          const committed: BrokerArtifact = JSON.parse(row.artifact);
          return committed;
        }
        if (row.claimedIssuer !== null) {
          throw new Error("Uncertain confined operation; do not replay");
        }
        if (this.isRevoked(binding.launchKey) || row.deadlineMs <= Date.now()) {
          throw new Error("Inactive or revoked confined grant");
        }
        const result = this.db.run(
          `UPDATE broker_grants SET claimed_issuer=?
           WHERE operation_id=? AND launch_key=? AND claimed_issuer IS NULL AND artifact IS NULL`,
          [this.issuer, binding.operationId, binding.launchKey],
        );
        if (result.changes !== 1) {
          throw new Error("Confined claim race detected");
        }
      })
      .immediate();
  }

  completeBound(binding: BrokerBinding, proposal: BrokerArtifactProposal): BrokerArtifact {
    validateBinding(binding);
    return this.db
      .transaction((): BrokerArtifact => {
        if (this.isRevoked(binding.launchKey)) {
          throw new Error("Revoked confined grant");
        }
        const row = this.db
          .query<GrantRow, [string, string]>(`${SELECT_GRANT_SQL} WHERE operation_id=? AND launch_key=?`)
          .get(binding.operationId, binding.launchKey);
        if (row === null || !matchesGrant(row, binding)) {
          throw new Error("Missing or mismatched confined grant");
        }
        if (row.deadlineMs <= Date.now()) {
          throw new Error("Expired confined grant");
        }
        if (row.claimedIssuer !== this.issuer || row.artifact !== null) {
          throw new Error("No active matching confined claim");
        }
        validateProposal(proposal, row.maxArtifactBytes);
        const artifact: BrokerArtifact = {
          id: binding.operationId,
          kind: proposal.kind,
          content: proposal.content,
          digest: Bun.CryptoHasher.hash("sha256", proposal.content, "hex"),
          ...(proposal.mediaType !== undefined && { mediaType: proposal.mediaType }),
          ...(proposal.path !== undefined && { path: proposal.path }),
        };
        const result = this.db.run(
          `UPDATE broker_grants SET artifact=?
           WHERE operation_id=? AND launch_key=? AND claimed_issuer=? AND artifact IS NULL`,
          [JSON.stringify(artifact), binding.operationId, binding.launchKey, this.issuer],
        );
        if (result.changes !== 1) {
          throw new Error("No matching confined claim");
        }
        return artifact;
      })
      .immediate();
  }

  boundArtifact(run: string, operationId?: string): BrokerArtifact | undefined {
    let row: { artifact: string } | null;
    if (operationId === undefined) {
      row = this.db
        .query<{ artifact: string }, [string]>(
          "SELECT artifact FROM broker_grants WHERE run=? AND artifact IS NOT NULL",
        )
        .get(run);
    } else {
      row = this.db
        .query<{ artifact: string }, [string, string]>(
          "SELECT artifact FROM broker_grants WHERE run=? AND operation_id=? AND artifact IS NOT NULL",
        )
        .get(run, operationId);
    }
    if (row !== null) {
      const committed: BrokerArtifact = JSON.parse(row.artifact);
      return committed;
    }
  }

  boundStatus(launchKey: string): BrokerGrantStatus | undefined {
    const row = this.db
      .query<{ state: BrokerGrantStatus["state"]; revoked: number }, [string]>(
        `SELECT CASE WHEN g.artifact IS NOT NULL THEN 'committed'
                     WHEN g.claimed_issuer IS NOT NULL AND r.launch_key IS NOT NULL THEN 'quarantined'
                     WHEN g.claimed_issuer IS NOT NULL THEN 'claimed'
                     WHEN r.launch_key IS NOT NULL THEN 'revoked'
                     ELSE 'pending' END AS state, r.launch_key IS NOT NULL AS revoked
         FROM broker_grants g
         LEFT JOIN broker_revocations r ON r.launch_key=g.launch_key
         WHERE g.launch_key=?`,
      )
      .get(launchKey);
    if (row !== null) {
      return { state: row.state, isRevoked: row.revoked === 1 };
    }
  }
}

export type { BrokerArtifact, BrokerArtifactKind, BrokerArtifactProposal, BrokerBinding, BrokerGrantStatus };
export { BrokerGrants };
