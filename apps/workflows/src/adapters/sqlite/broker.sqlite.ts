import { type Endpoint, verifyReactions } from "@seatd/workflow/reactions";
import type { Lifetime } from "../../run/lifetime.types.ts";
import type { Admission, Cut, Receipt, Request } from "../../run/reactions.policy.ts";
import { digest } from "../../run/values.policy.ts";
import {
  type BrokerArtifact,
  type BrokerArtifactProposal,
  type BrokerBinding,
  type BrokerGrantStatus,
  BrokerGrants,
} from "./broker-grants.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

type Confinement = NonNullable<Endpoint["confinement"]>;
interface Delivery {
  id: string;
  request: Request;
}
interface Artifact {
  id: string;
  content: string;
  digest: string;
}
interface Current {
  admission: string;
  snapshot: string;
  deadline: number;
  started: number;
}

const seatLength = 16;
const maximumBytes = 4096;
const schema = `
  CREATE TABLE IF NOT EXISTS broker_revocations(launch_key TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS broker_operations(
    id TEXT PRIMARY KEY, run TEXT NOT NULL UNIQUE, launch_key TEXT NOT NULL UNIQUE,
    issuer TEXT NOT NULL, grant_digest TEXT NOT NULL, request TEXT NOT NULL,
    artifact TEXT, receipt TEXT, CHECK ((artifact IS NULL) = (receipt IS NULL)));`;

function bounded(value: string): void {
  if (
    typeof value !== "string" ||
    !value.isWellFormed() ||
    new TextEncoder().encode(value).length > maximumBytes
  ) {
    throw new Error("Expected at most 4096 UTF-8 bytes");
  }
}

function receiver(row: Lifetime, admission: Admission, request: Request): void {
  const { live, key } = row;
  if (
    !live ||
    live.seat !== key.slice(0, seatLength) ||
    !live.source ||
    !live.episode ||
    !Number.isSafeInteger(live.child) ||
    live.child < 1 ||
    !Number.isSafeInteger(live.attempt) ||
    live.attempt < 1 ||
    !Bun.deepEquals(live.binding, admission.binding, true) ||
    !Bun.deepEquals(live.binding, request.binding, true)
  ) {
    throw new Error("Unbound confined receiver");
  }
  if (
    admission.run !== row.run ||
    admission.principal !== "host" ||
    admission.launchKey !== key ||
    admission.input !== row.subject ||
    admission.version !== request.inputVersion ||
    !Bun.deepEquals(admission.plan, row.plan, true) ||
    !Bun.deepEquals(admission.ticket, row.ticket, true) ||
    !Bun.deepEquals(request.ticket, row.ticket, true)
  ) {
    throw new Error("Conflicting confined admission");
  }
}

function checkDelivery(delivery: Delivery, expected: Request): void {
  if (
    expected.action !== "transform" ||
    delivery.id !== digest([expected.run, expected.operation]) ||
    !Bun.deepEquals(delivery.request, expected, true)
  ) {
    throw new Error("Conflicting confined request");
  }
}

/** A single-use grant broker for pure wasm-v1 transforms and K3 OS-confined SEATD_BROKER_FD workloads. */
class Broker {
  private readonly db: WorkflowStore["db"];
  private readonly issuer = crypto.randomUUID();
  private readonly grants: BrokerGrants;

  constructor(db: WorkflowStore["db"]) {
    this.db = db;
    db.run(schema);
    this.grants = new BrokerGrants(db, this.issuer);
  }

  private active(key: string): Lifetime {
    const rows = this.db
      .query<{ run: string; record: string }, [string, string]>(
        `SELECT run,record FROM endpoints WHERE json_extract(record,'$.key')=?
         AND NOT EXISTS (SELECT 1 FROM broker_revocations WHERE launch_key=?) LIMIT 2`,
      )
      .all(key, key);
    const [entry] = rows;
    if (!entry || rows.length !== 1) {
      throw new Error("Missing or revoked confined grant");
    }
    const row: Lifetime = JSON.parse(entry.record);
    if (
      row.key !== key ||
      row.run !== entry.run ||
      row.cancelled ||
      row.settled ||
      row.started + row.plan.objective.timeoutMs <= Date.now()
    ) {
      throw new Error("Inactive confined grant");
    }
    return row;
  }

  remaining(key: string): number {
    const row = this.active(key);
    return Math.max(1, row.started + row.plan.objective.timeoutMs - Date.now());
  }

  proof(key: string, request: Request): Receipt | undefined {
    const row = this.db
      .query<{ request: string; receipt: string }, [string, string]>(
        "SELECT request,receipt FROM broker_operations WHERE launch_key=? AND run=? AND receipt IS NOT NULL",
      )
      .get(key, request.run);
    if (row && Bun.deepEquals(JSON.parse(row.request), request, true)) {
      return JSON.parse(row.receipt);
    }
  }

  pin(key: string): Confinement {
    const { plan } = this.active(key);
    const pin = verifyReactions(plan, plan.objective).endpoint?.confinement;
    if (!pin) {
      throw new Error("Expected a confined endpoint");
    }
    return pin;
  }

  private authorize(key: string, delivery: Delivery): { grant: string; request: Request } {
    const row = this.active(key);
    const current = this.db
      .query<Current, [string, string]>(
        `SELECT admission,snapshot,deadline,started FROM reaction_runs
         WHERE run=? AND launch_key=? AND principal='host' AND phase='sent'`,
      )
      .get(row.run, key);
    if (!(current && row.plan.endpoint?.confinement) || current.started !== row.started) {
      throw new Error("No sent confined request");
    }
    const cut: Cut = JSON.parse(current.snapshot);
    const { request, deadline } = cut;
    if (
      cut.phase !== "sent" ||
      !request ||
      request.run !== row.run ||
      deadline !== current.deadline ||
      deadline !== row.started + row.plan.objective.timeoutMs ||
      deadline <= Date.now()
    ) {
      throw new Error("No current confined request");
    }
    checkDelivery(delivery, request);
    receiver(row, JSON.parse(current.admission), request);
    bounded(row.subject);
    return { grant: digest([current.admission, row.live, deadline]), request };
  }

  claim(key: string, delivery: Delivery): Receipt | undefined {
    return this.db
      .transaction(() => {
        const prior = this.db
          .query<{ request: string; receipt: string | null }, [string, string]>(
            "SELECT request,receipt FROM broker_operations WHERE id=? AND launch_key=?",
          )
          .get(delivery.id, key);
        if (prior) {
          checkDelivery(delivery, JSON.parse(prior.request));
          if (!prior.receipt) {
            throw new Error("Uncertain confined operation; do not replay");
          }
          return JSON.parse(prior.receipt);
        }
        const { grant, request } = this.authorize(key, delivery);
        this.db.run("INSERT INTO broker_operations VALUES (?,?,?,?,?,?,NULL,NULL)", [
          delivery.id,
          request.run,
          key,
          this.issuer,
          grant,
          JSON.stringify(request),
        ]);
      })
      .immediate();
  }

  complete(key: string, delivery: Delivery, content: string): Receipt {
    bounded(content);
    const { id } = delivery;
    const artifact = { id, content, digest: Bun.CryptoHasher.hash("sha256", content, "hex") };
    return this.db
      .transaction(() => {
        const { grant, request } = this.authorize(key, delivery);
        const receipt: Receipt = {
          request,
          application: `artifact:${id}`,
          outcome: "check.passed",
          ...(request.ticket && { served: request.ticket.revision }),
        };
        const result = this.db.run(
          `UPDATE broker_operations SET artifact=?,receipt=?
           WHERE id=? AND launch_key=? AND issuer=? AND grant_digest=? AND request=? AND receipt IS NULL`,
          [
            JSON.stringify(artifact),
            JSON.stringify(receipt),
            id,
            key,
            this.issuer,
            grant,
            JSON.stringify(request),
          ],
        );
        if (!result.changes) {
          throw new Error("No matching confined claim");
        }
        return receipt;
      })
      .immediate();
  }

  revoke(key: string): void {
    this.db.run("INSERT INTO broker_revocations VALUES (?) ON CONFLICT DO NOTHING", [key]);
    this.grants.fireRevokeHooks(key);
  }

  onRevoke(launchKey: string, hook: () => void): () => void {
    return this.grants.onRevoke(launchKey, hook);
  }

  registerGrant(binding: BrokerBinding): void {
    this.grants.registerGrant(binding);
  }

  claimBound(binding: BrokerBinding): BrokerArtifact | undefined {
    return this.grants.claimBound(binding);
  }

  completeBound(binding: BrokerBinding, proposal: BrokerArtifactProposal): BrokerArtifact {
    return this.grants.completeBound(binding, proposal);
  }

  revokeGrant(launchKey: string): void {
    this.revoke(launchKey);
  }

  boundArtifact(run: string, operationId?: string): BrokerArtifact | undefined {
    return this.grants.boundArtifact(run, operationId);
  }

  boundStatus(launchKey: string): BrokerGrantStatus | undefined {
    return this.grants.boundStatus(launchKey);
  }

  artifact(run: string): Artifact | undefined {
    const row = this.db
      .query<{ artifact: string }, [string]>(
        "SELECT artifact FROM broker_operations WHERE run=? AND artifact IS NOT NULL",
      )
      .get(run);
    if (row) {
      return JSON.parse(row.artifact);
    }
  }

  status(run: string): unknown {
    return this.db
      .query<{ state: string; revoked: number }, [string]>(
        `SELECT CASE WHEN o.receipt IS NOT NULL THEN 'committed'
                     WHEN o.id IS NOT NULL AND r.launch_key IS NOT NULL THEN 'quarantined'
                     WHEN o.id IS NOT NULL THEN 'claimed'
                     WHEN r.launch_key IS NOT NULL THEN 'revoked'
                     ELSE 'pending' END AS state, r.launch_key IS NOT NULL AS revoked
         FROM endpoints e LEFT JOIN broker_operations o ON o.run=e.run
         LEFT JOIN broker_revocations r ON r.launch_key=json_extract(e.record,'$.key')
         WHERE e.run=? AND json_extract(e.record,'$.plan.endpoint.confinement') IS NOT NULL`,
      )
      .get(run);
  }
}

export { Broker };
