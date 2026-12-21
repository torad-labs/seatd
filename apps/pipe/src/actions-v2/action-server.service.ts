import type { JsonValue } from "@seatd/protocol/json-value.types";
import { readActionRequest } from "@seatd/protocol/pipe-actions";
import type { ActionReceipt, PipeAction } from "@seatd/protocol/pipe-actions.types";
import { digest, fingerprint, matchesGrant } from "./action-fingerprint.service.ts";
import {
  admit,
  type Entry,
  type Evidence,
  fence,
  initialLedger,
  type Ledger,
  lookup,
  reconcile,
  replaceGeneration,
  retire,
} from "./action-ledger.machine.ts";
import type { ActionLedger } from "./action-ledger.port.ts";
import { selectAction } from "./action-queue.machine.ts";
import type { ActionDriver, ActionReply, DaemonBridge } from "./action-server.port.ts";
import { configKey, configuration } from "./config-tickets.machine.ts";
import { inspectDrain } from "./drain-barriers.service.ts";
import type { LaunchReceipt } from "./managed-launch.service.ts";
import {
  type Authority,
  type CurrentEntity,
  claim,
  delegate,
  type Grant,
  type PipeIdentity,
  permits,
  targetRefusal,
} from "./pipe-capability.policy.ts";

interface ActionPorts {
  readonly journal: ActionLedger;
  readonly driver: ActionDriver;
  canPublish?(action: PipeAction, generation: number): boolean;
  publish(receipt: ActionReceipt, admitted?: PipeAction): void;
  fault(cause: unknown): void;
}
function live(driver: ActionDriver, action: PipeAction): CurrentEntity | undefined {
  if (action.targetEntity === undefined) {
    return undefined;
  }
  return driver.entity(action.targetEntity);
}
function currentPipe(launch: LaunchReceipt): PipeIdentity {
  const { registration, status } = launch;
  if (registration === undefined || (status !== "registered" && status !== "ready")) {
    throw new Error("managed seat is not registered");
  }
  return { source: registration.source, child: registration.child, generation: registration.generation };
}
class ActionServer {
  readonly #ports: ActionPorts;
  #revision: number;
  #ledger: Ledger;
  #authority: Authority;
  #isReady: boolean;
  readonly #lifetime = new AbortController();
  #ownerToken: string = crypto.randomUUID();
  constructor(launch: LaunchReceipt, ports: ActionPorts) {
    this.#ports = ports;
    const pipe = currentPipe(launch);
    const { owner, session, launchKey, declaration } = launch.request;
    const launchIdentity = JSON.stringify([launchKey, session, declaration]);
    const prior = ports.journal.load();
    this.#revision = prior?.revision ?? 0;
    this.#ledger = prior?.value ?? { ...initialLedger(pipe, owner), launchIdentity };
    if (
      this.#ledger.owner !== owner ||
      this.#ledger.source !== pipe.source ||
      this.#ledger.launchIdentity !== launchIdentity ||
      this.#ledger.generation > pipe.generation ||
      (this.#ledger.generation === pipe.generation && this.#ledger.child !== pipe.child)
    ) {
      throw new Error("managed owner or generation conflict");
    }
    this.#authority = claim(pipe, { sender: owner, token: this.#ownerToken });
    this.#isReady = launch.status === "ready";
    // Claim the next durable revision before resuming any unactuated rows.
    this.#commit({ ...replaceGeneration(this.#ledger, pipe) });
    this.#pump();
  }
  get hasQueuedActions(): boolean {
    return this.#ledger.rows.some((entry) => entry.receipt.outcome === "accepted");
  }
  get ownerToken(): string {
    return this.#ownerToken;
  }
  get daemon(): DaemonBridge {
    return {
      pipeInput: (request: JsonValue): ActionReply => this.#receive(request, "ordinary"),
      pipeControl: (request: JsonValue): ActionReply => this.#receive(request, "control"),
    };
  }
  socket(request: JsonValue): ActionReply {
    return this.#receive(request);
  }
  // The owner delegates delivery of this exact decision, not discretion to
  // change it. The bearer is returned privately and is never a ledger field.
  preapprove(issuer: string, action: PipeAction): string | undefined {
    if (
      this.#lifetime.signal.aborted ||
      this.#ledger.isRetired ||
      issuer !== this.#ownerToken ||
      action.expectedGeneration !== this.#ledger.generation ||
      action.expectedChild !== this.#ledger.child ||
      (action.kind !== "answer_prompt" && action.kind !== "answer_question") ||
      action.targetEntity === undefined
    ) {
      return undefined;
    }
    const entity = live(this.#ports.driver, action);
    if (targetRefusal(action, entity) !== undefined) {
      return undefined;
    }
    return this.grant(issuer, {
      sender: action.sender,
      source: action.source,
      generation: action.expectedGeneration,
      allowedActions: [action.kind],
      targetEntity: action.targetEntity,
      argsDigest: digest(action.payload),
      exact: { id: action.id, fingerprint: fingerprint(action) },
      ...(entity?.callFingerprint !== undefined && { callFingerprint: entity.callFingerprint }),
    });
  }
  grant(issuer: string, grant: Grant): string | undefined {
    const token = crypto.randomUUID();
    const next = delegate(this.#authority, { issuer, token, grant });
    if (next === this.#authority) {
      return undefined;
    }
    this.#authority = next;
    return token;
  }
  ready(pipe: PipeIdentity): void {
    const state = this.#ledger;
    if (pipe.generation === state.generation && pipe.child === state.child && pipe.source === state.source) {
      this.#isReady = true;
      this.#pump();
    }
  }
  replace(pipe: PipeIdentity): void {
    const next = replaceGeneration(this.#ledger, pipe);
    if (next === this.#ledger) {
      return;
    }
    this.#isReady = false;
    this.#ownerToken = crypto.randomUUID();
    this.#authority = claim(pipe, { sender: next.owner, token: this.#ownerToken });
    this.#commit(next);
  }
  close(): void {
    this.#lifetime.abort();
  }
  retire(): void {
    this.#commit(retire(this.#ledger));
  }
  configuration(key: Parameters<typeof configuration>[1]): ReturnType<typeof configuration> {
    return configuration(
      this.#ledger.rows.filter((row) => row.receipt.generation === this.#ledger.generation),
      key,
    );
  }
  evidence(result: Evidence): void {
    if (this.#lifetime.signal.aborted) {
      return;
    }
    this.#commit(reconcile(this.#ledger, structuredClone(result)));
    this.#pump();
  }
  #receive(value: JsonValue, lane?: PipeAction["class"]): ActionReply {
    if (this.#lifetime.signal.aborted) {
      return { error: "unavailable" };
    }
    const request = readActionRequest(value);
    if (!request.ok) {
      return { error: "invalid" };
    }
    const grant = this.#authority.grants.get(request.value.token);
    if (grant === undefined) {
      return { error: "forbidden" };
    }
    if ("lookup" in request.value) {
      const key = request.value.lookup;
      if (grant.sender !== key.sender || (grant.exact !== undefined && grant.exact.id !== key.id)) {
        return { error: "forbidden" };
      }
      return structuredClone(lookup(this.#ledger, key)?.receipt ?? { error: "missing" });
    }
    const action = structuredClone(request.value.action);
    if (lane !== undefined && lane !== action.class) {
      return { error: "invalid" };
    }
    if (!matchesGrant(grant, action)) {
      return { error: "forbidden" };
    }
    if (this.#ports.canPublish?.(action, this.#ledger.generation) === false) {
      return { error: "invalid" };
    }
    const refusal = permits(this.#authority, action, {
      grant,
      digest: digest(action.payload),
      live: live(this.#ports.driver, action),
    });
    const result = admit(this.#ledger, {
      action,
      fingerprint: fingerprint(action),
      refusal,
      grant,
      ...(action.kind === "cancel_work" && { activity: this.#ports.driver.activity() }),
    });
    this.#commit(result.ledger);
    this.#pump();
    return structuredClone(result.receipt);
  }
  #commit(next: Ledger): void {
    if (this.#lifetime.signal.aborted || next === this.#ledger) {
      return;
    }
    const previous = this.#ledger.seq;
    try {
      this.#ports.journal.commit(this.#revision, next);
      this.#revision += 1;
      this.#ledger = next;
      for (const row of next.rows.filter((candidate) => candidate.receipt.seq > previous)) {
        let admitted: PipeAction | undefined;
        if (row.admission === row.receipt.seq) {
          admitted = structuredClone(row.action);
        }
        this.#ports.publish(structuredClone(row.receipt), admitted);
      }
    } catch (error) {
      this.#lifetime.abort(error);
      throw error;
    }
  }
  #pump(): void {
    if (this.#lifetime.signal.aborted) {
      return;
    }
    let row = selectAction(this.#ledger, this.#isReady);
    while (row !== undefined && !this.#lifetime.signal.aborted) {
      this.#start(row);
      row = selectAction(this.#ledger, this.#isReady);
    }
  }
  #start(row: Entry): void {
    const { action } = row;
    const { driver } = this.#ports;
    const current = live(driver, action);
    let refusal: ActionReceipt["reason"] = targetRefusal(action, current);
    if (row.grant !== undefined) {
      refusal = permits(this.#authority, action, {
        grant: row.grant,
        digest: digest(action.payload),
        live: current,
      });
    }
    if (action.kind === "drain") {
      const drain = inspectDrain(this.#ledger, driver.activity(), row);
      this.#commit(fence(this.#ledger, row, { refusal, drain }));
      return;
    }
    this.#commit(fence(this.#ledger, row, { refusal }));
    if (
      refusal !== undefined ||
      this.#lifetime.signal.aborted ||
      this.#ledger.isRetired ||
      this.#ledger.generation !== row.receipt.generation
    ) {
      return;
    }
    this.#actuate(row).catch((error) => this.#ports.fault(error));
  }
  async #actuate(row: Entry): Promise<void> {
    const { action, receipt } = row;
    const result = await this.#ports.driver.actuate(structuredClone(action));
    if (
      result.outcome === "uncertain" ||
      (result.outcome === "entered" && configKey(action.kind) !== undefined)
    ) {
      return;
    }
    this.evidence({
      id: action.id,
      sender: action.sender,
      generation: receipt.generation,
      outcome: result.outcome,
      ...(result.failure !== undefined && { failure: structuredClone(result.failure) }),
      ...(result.detail !== undefined && { detail: result.detail }),
    });
  }
}

export type { ActionPorts };
export { ActionServer };
