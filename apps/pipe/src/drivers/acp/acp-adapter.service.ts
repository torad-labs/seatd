import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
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
import type { DriverAction } from "../pipe-adapter.types.ts";
import type { Evidence } from "../pipe-evidence.service.ts";
import { AcpObservations } from "./acp-observations.service.ts";
import { Adoption, type SettingsLedger } from "./acp-settings.service.ts";
import { type RpcAdapter, rpcAdapter } from "./rpc-adapter.service.ts";
import { ACP_CATALOG } from "./rpc-catalog.policy.ts";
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
  /** The modes the agent offers, in its own words. */
  modes: JsonRecord | undefined;
  readonly stop: { requestedFor: string | undefined } = { requestedFor: undefined };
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
          this.modes = recordField(result, "modes");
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
      this.modes = recordField(result, "modes");
      this.adoption.apply(session);
    });
  }
  override ready(session: string, settings: Fields): void {
    if (session !== this.session) {
      this.observations = new AcpObservations(this);
    }
    super.ready(session, { ...settings, ...(this.modes !== undefined && { modes: this.modes }) });
  }
  override configure(action: DriverAction): boolean {
    return this.adoption.configure(action);
  }
  send({ input, text }: Message): void {
    this.stop.requestedFor = undefined;
    const prompt = [{ type: "text", text }];
    const { active } = this.events;
    this.request("session/prompt", { sessionId: this.session, prompt }, (result) => {
      if (active !== this.events.active) {
        return;
      }
      if (result !== undefined) {
        this.usage(usageOfPromptResult(result).promptTokens, "incremental", "session/prompt");
      }
      if (result !== undefined && stopReasonOf(result) !== "cancelled") {
        this.events.confirm(input);
      }
      this.complete(result);
    });
  }
  complete(result: JsonRecord | undefined): void {
    this.observations.lost();
    this.entities.clear("withdrawn");
    this.events.finish(this.outcome(result), result === undefined);
  }
  outcome(result: JsonRecord | undefined): TurnOutcome {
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
    if (reason !== "end_turn") {
      return "incomplete";
    }
    return "succeeded";
  }
  interrupt(): void {
    if (this.stop.requestedFor !== this.events.active?.turn) {
      this.notify("session/cancel", { sessionId: this.session });
    }
    this.stop.requestedFor = this.events.active?.turn ?? "";
    this.writes.push(...this.entities.cancel());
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
      this.entities.ask(id, params.toolCallId, { kind: "question", params }, elicited);
    } else {
      this.unsupported(id);
    }
    const { active } = this.events;
    // A request the agent sent before it read the stop is cancelled like those open at the stop.
    if (active !== undefined && active.turn === this.stop.requestedFor) {
      this.writes.push(...this.entities.cancel());
    }
  }
  override retire(): AdapterFact[] {
    this.observations.lost();
    this.adoption.close();
    return super.retire();
  }
}
/** The answer to a question, or that nobody gives one. */
function elicited({ decision, answers }: Fields): Fields | undefined {
  if (decision === "deny") {
    return { action: "decline" };
  }
  if (isObject(answers)) {
    return { action: "accept", content: answers };
  }
  return undefined;
}
function createAcpAdapter(options: ConnectionOptions): RpcAdapter {
  const ledger: SettingsLedger = { number: 0, active: {} };
  return rpcAdapter(options, ACP_CATALOG, (source, life) => new AcpSession(source, life, ledger));
}

export { createAcpAdapter };
