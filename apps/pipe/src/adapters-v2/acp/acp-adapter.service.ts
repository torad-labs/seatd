import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { JsonRecord } from "../../acp/acp.types.ts";
import { bridgeClientInfoOf } from "../../acp/acp-client-info.policy.ts";
import {
  AUTH_REQUIRED_CODE,
  permissionOutcomeOf,
  pickPermissionOption,
  stopReasonOf,
  usageOfPromptResult,
} from "../../acp/acp-control.policy.ts";
import type { TurnOutcome } from "../../acp/acp-interaction.types.ts";
import { arrayField, recordField, stringField } from "../../acp/acp-json.policy.ts";
import type { DriverAction, ProgramOutput } from "../pipe-adapter.types.ts";
import type { Evidence } from "../pipe-evidence.service.ts";
import { AcpObservations } from "./acp-observations.service.ts";
import { Adoption, type SettingsLedger } from "./acp-settings.service.ts";
import { type RpcAdapter, rpcAdapter } from "./rpc-adapter.service.ts";
import { catalogOf } from "./rpc-catalog.policy.ts";
import type { ConnectionOptions } from "./rpc-entities.service.ts";
import { type Lifetime, type Message, Session } from "./rpc-session.service.ts";

function permission(params: JsonRecord, payload: Fields): Fields | undefined {
  const options = arrayField(params, "options");
  if (payload.decision === "deny") {
    return permissionOutcomeOf(pickPermissionOption(options, "reject"));
  }
  const option = pickPermissionOption(options, "allow");
  if (isName(option)) {
    return permissionOutcomeOf(option);
  }
  return undefined;
}
class AcpSession extends Session {
  readonly adoption: Adoption;
  observations = new AcpObservations(this);
  latest: string | undefined;
  readonly steers = new Map<string, Message>();
  readonly stop: { requestedFor: string | undefined } = { requestedFor: undefined };
  readonly answered = new Map<string, JsonRecord | undefined>();
  constructor(source: Evidence, life: Lifetime, ledger: SettingsLedger) {
    super(source, life);
    this.adoption = new Adoption(ledger, this);
  }
  initialize(): void {
    this.state.isBusy = true;
    this.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
        clientInfo: bridgeClientInfoOf({ hasTitle: false }),
      },
      (hello) => {
        if (hello === undefined) {
          this.failed("initialize failed");
          return;
        }
        this.open({});
      },
    );
  }
  open(settings: Fields): void {
    this.adoption.stage({ ...this.adoption.ledger.active, ...settings });
    const params = { cwd: this.life.options.cwd, mcpServers: [] };
    const { resume } = settings;
    if (isName(resume)) {
      this.request("session/resume", { ...params, sessionId: resume }, (result, error) => {
        if (result !== undefined) {
          this.adoption.apply(resume);
        } else if (error?.code === AUTH_REQUIRED_CODE) {
          this.adoption.fail("authentication required");
        } else {
          this.create(params);
        }
      });
    } else {
      this.create(params);
    }
  }
  create(params: Fields): void {
    this.request("session/new", params, (result, error) => {
      const session = stringField(result, "sessionId");
      if (!isName(session)) {
        this.adoption.fail(stringField(error, "message") ?? "missing session id");
        return;
      }
      this.adoption.apply(session);
    });
  }
  override ready(session: string, settings: Fields): void {
    if (session !== this.session) {
      this.observations = new AcpObservations(this);
    }
    super.ready(session, settings);
  }
  override configure(action: DriverAction): boolean {
    return this.adoption.configure(action);
  }
  override transcript(output: ProgramOutput): void {
    this.observations.transcript(output);
  }
  send(message: Message, isSteer: boolean): void {
    const { input, text } = message;
    if (!isSteer) {
      this.stop.requestedFor = undefined;
      this.answered.clear();
    }
    if (isSteer) {
      this.steers.set(input, message);
    }
    this.latest = input;
    const prompt = [{ type: "text", text }];
    this.observations.sent(input, prompt, isSteer);
    const { active } = this.events;
    this.request("session/prompt", { sessionId: this.session, prompt }, (result) => {
      if (active !== this.events.active) {
        return;
      }
      if (result !== undefined) {
        this.usage(usageOfPromptResult(result).promptTokens, "incremental", "session/prompt");
        this.usage(result.seatd_context_tokens, "snapshot", "seatd_context_tokens");
      }
      if (isSteer && result === undefined && this.events.unread.has(input)) {
        this.events.trace.requeue(input, "steer refused");
        this.queued.push(message);
        this.events.emit("queue", { action: input, status: "queued" });
        this.steers.delete(input);
        this.latest = Array.from(this.steers.keys()).at(-1) ?? active?.opener ?? undefined;
        if (this.latest !== undefined && this.answered.has(this.latest)) {
          this.complete(this.answered.get(this.latest));
        }
        return;
      }
      this.answered.set(input, result);
      if (this.latest === input) {
        this.complete(result);
      }
    });
  }
  complete(result: JsonRecord | undefined): void {
    const status = this.outcome(result);
    if (status === undefined) {
      return;
    }
    this.entities.clear("withdrawn");
    this.events.finish(status, result === undefined);
    this.steers.clear();
  }
  outcome(result: JsonRecord | undefined): TurnOutcome | undefined {
    if (result === undefined) {
      return "failed";
    }
    const reason = stopReasonOf(result);
    if (reason === "cancelled") {
      if (this.stop.requestedFor === this.events.active?.turn) {
        this.events.stopped();
      }
      return "interrupted";
    }
    if (reason === "refusal") {
      return "failed";
    }
    if (this.observations.plannerState.hasCancelled) {
      return undefined;
    }
    if (reason !== "end_turn") {
      return "incomplete";
    }
    for (const input of this.events.unread) {
      this.events.confirm(input);
    }
    return "succeeded";
  }
  interrupt(): void {
    if (this.stop.requestedFor !== this.events.active?.turn) {
      this.notify("session/cancel", { sessionId: this.session });
    }
    this.stop.requestedFor = this.events.active?.turn ?? "";
  }
  incoming(method: string, params: JsonRecord, id: unknown): void {
    if (this.session === undefined || params.sessionId !== this.session) {
      this.unsupported(id);
      return;
    }
    if (method === "session/update" && id === undefined) {
      const update = recordField(params, "update");
      if (update !== undefined) {
        this.observations.update(update);
      }
    } else if (method === "session/request_permission") {
      const call = recordField(params, "toolCall")?.toolCallId;
      this.entities.ask(id, call, { kind: "permission", params }, (payload) => permission(params, payload));
    } else if (method === "elicitation/create") {
      this.entities.ask(id, params.toolCallId, { kind: "question", params }, (payload) => ({
        action: "accept",
        content: payload.answers,
      }));
    } else {
      this.unsupported(id);
    }
  }
  override settled(turn: string): void {
    if (
      this.events.active?.turn !== turn ||
      this.events.unread.size > 0 ||
      this.entities.cards.size > 0 ||
      !this.observations.plannerState.hasReply
    ) {
      return;
    }
    this.events.finish("succeeded");
    this.steers.clear();
  }
  override retire(): AdapterFact[] {
    for (const [input, message] of this.steers) {
      if (this.events.unread.has(input)) {
        this.events.trace.requeue(input, "unread at retirement");
        this.life.returned.push(message);
        // Transfer custody back to the queue. A new generation admits it anew.
        this.events.trace.settleInput(input, { status: "withdrawn", reason: "returned to launcher" });
      }
    }

    this.adoption.close();
    return super.retire();
  }
}
function createAcpAdapter(options: ConnectionOptions): RpcAdapter {
  const ledger: SettingsLedger = { number: 0, active: {} };
  return rpcAdapter(options, catalogOf("acp"), (source, life) => new AcpSession(source, life, ledger));
}

export { createAcpAdapter };
