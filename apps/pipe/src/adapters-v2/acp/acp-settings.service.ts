import type { ConfigFailure } from "@seatd/protocol/pipe-actions.types";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { stringField } from "../../acp/acp-json.policy.ts";
import { agyModeOf } from "../../acp/acp-permission-mode.policy.ts";
import { configKey, type Ticket, ticketsAfter } from "../../actions-v2/config-tickets.machine.ts";
import type { DriverAction } from "../pipe-adapter.types.ts";
import type { Session } from "./rpc-session.service.ts";

const KEYS = ["model", "effort", "mode"] as const;
type Key = (typeof KEYS)[number];
type Settings = Partial<Record<Key, string>>;
interface Change {
  number: number;
  key: Key;
  value: string;
}
interface SettingsLedger {
  active: Settings;
  number: number;
}
// Do not publish any applied ticket until the entire candidate is adopted.
// Refusal is evidence about that single RPC. The other keys lost their launch.
class Adoption {
  readonly ledger: SettingsLedger;
  readonly host: Session;
  readonly changes: Change[] = [];
  tickets: readonly Ticket[] = [];
  constructor(ledger: SettingsLedger, host: Session) {
    this.host = host;
    this.ledger = ledger;
  }
  stage(settings: Fields): void {
    for (const key of KEYS) {
      const value = settings[key];
      if (isName(value)) {
        this.ledger.number += 1;
        const { number } = this.ledger;
        this.changes.push({ number, key, value });
        this.tickets = ticketsAfter(this.tickets, { number, key, desired: value });
      }
    }
    this.host.state.isBusy = true;
  }
  configure(action: DriverAction): boolean {
    const key = configKey(action.name);
    const { session } = this.host;
    if (key === undefined || key === "mcp" || session === undefined) {
      return false;
    }
    const candidate = action.payload.value ?? action.payload[key];
    if (!isName(candidate)) {
      return false;
    }
    this.stage({ [key]: candidate });
    this.apply(session);
    return true;
  }
  apply(sessionId: string): void {
    const next = this.changes.shift();
    if (next === undefined) {
      this.commit(sessionId);
      return;
    }
    const { key, value } = next;
    let method = "session/set_config_option";
    let configId: string = key;
    if (key === "effort") {
      configId = "thought_level";
    }
    let params: Fields = { sessionId, configId, value };
    if (key === "mode") {
      method = "session/set_mode";
      params = { sessionId, modeId: agyModeOf(value) };
    }
    this.host.request(method, params, (result, error) => {
      if (result === undefined) {
        const words = stringField(error, "message") ?? "configuration refused";
        if (key === "effort" && this.changes.length > 0) {
          this.tickets = ticketsAfter(this.tickets, {
            number: next.number,
            status: { kind: "refused", words },
          });
          this.apply(sessionId);
          return;
        }
        this.fail(words, next);
        return;
      }
      this.apply(sessionId);
    });
  }
  commit(session: string): void {
    const failure = this.tickets.find((ticket) => typeof ticket.status === "object")?.status;
    if (typeof failure === "object" && "words" in failure) {
      this.fail(failure.words);
      return;
    }
    const active = { ...this.ledger.active };
    for (const ticket of this.tickets) {
      this.tickets = ticketsAfter(this.tickets, { number: ticket.number, status: "applied" });
      if (ticket.key !== "mcp" && typeof ticket.desired === "string") {
        active[ticket.key] = ticket.desired;
      }
    }
    this.ledger.active = active;
    this.publish();
    this.host.ready(session, active);
  }
  fail(words: string, refusal?: Change): void {
    for (const { number } of this.tickets) {
      let status: ConfigFailure = { kind: "launchFailed", words: "candidate was not adopted" };
      if (refusal?.number === number) {
        status = { kind: "refused", words };
      }
      this.tickets = ticketsAfter(this.tickets, { number, status });
    }
    this.publish();
    this.host.failed(words);
  }
  close(): void {
    for (const { number } of this.tickets) {
      this.tickets = ticketsAfter(this.tickets, { number, status: { kind: "closedBeforeAnswer" } });
    }
    this.publish();
  }
  publish(): void {
    for (const ticket of this.tickets) {
      this.host.events.emit("configuration", { ...ticket });
    }
    this.tickets = [];
    this.changes.length = 0;
  }
}

export type { SettingsLedger };
export { Adoption };
