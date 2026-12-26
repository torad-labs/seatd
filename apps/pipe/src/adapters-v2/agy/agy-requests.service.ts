import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { InputFact } from "../../acp/acp-interaction.types.ts";
import { isSessionRequest, type SessionRequest } from "../../acp/acp-record-actions.policy.ts";
import type { Conversation } from "../acp/rpc-turns.service.ts";
import { accepted, refused } from "../pipe-adapter.service.ts";
import type { DriverAction, DriverResult } from "../pipe-adapter.types.ts";
import { framed } from "../pipe-lines.policy.ts";
import { DESKTOP_CATALOG } from "./agy-catalog.policy.ts";
import type { RecordAnswer } from "./agy-record.policy.ts";

/** Operations answered by the session, and SDK calls it asks the client. Neither can answer an approval card. */
class AgyRequests {
  readonly turns: Conversation;
  readonly #used = new Map<string, string>();
  readonly #asked = new Map<string, SessionRequest>();
  readonly #mcp = new Map<string, string>();
  readonly #hooks = new Map<string, string>();

  constructor(turns: Conversation) {
    this.turns = turns;
  }

  // Only the embedded Desktop accepts arbitrary message UUIDs alongside generated
  // controls. An external action ledger still has one key per sender and id.
  private key(sender: string, id: string, name: string): string {
    return JSON.stringify([sender, id, this.turns.source.catalog === DESKTOP_CATALOG && name === "input"]);
  }

  admit({ actor, deliveredBy, id, name }: DriverAction): boolean {
    const key = this.key(deliveredBy ?? actor, id, name);
    if (this.#used.has(key)) {
      return false;
    }
    this.#used.set(key, name);
    return true;
  }

  /** Only an embedded client may send again under the uuid of a message `agy` was not given: one its hook blocked, one
   * it took back before dispatch, or one `agy` did not start for. A message that may have run cannot be replayed this
   * way, nor can a delivery from a separate client. */
  releaseUnsent(owner: string, fact: InputFact): void {
    if (this.turns.source.catalog !== DESKTOP_CATALOG) {
      return;
    }
    const key = this.key(owner, fact.input, "input");
    const isTakenBack =
      fact.status === "withdrawn" && fact.turn === undefined && fact.generation === undefined;
    const isDropped = fact.status === "dropped" && fact.failedAttempt === undefined;
    if ((isTakenBack || isDropped) && this.#used.get(key) === "input") {
      this.#used.delete(key);
    }
  }

  act({ id, name, payload }: DriverAction): DriverResult | undefined {
    // These session-scoped controls are negotiated only by the embedded client. The session, not
    // a displayed row or an adapter guess, resolves carried records and checks their actual owner.
    if (name === "stop_carried_task") {
      return accepted([framed({ action: id, name: "stop_task", payload: { task: payload.task } })]);
    }
    if (name === "interrupt_session") {
      return accepted([framed({ action: id, name: "interrupt", payload: {} })]);
    }
    if (isSessionRequest(name)) {
      this.#asked.set(id, name);
      return accepted([framed({ action: id, name, payload })]);
    }
    if (name !== "reply_mcp" && name !== "reply_hook") {
      return undefined;
    }
    let asked: { delete(id: string): boolean } = this.#mcp;
    if (name === "reply_hook") {
      asked = this.#hooks;
    }
    if (!(isName(payload.id) && asked.delete(payload.id))) {
      return refused("no such SDK call");
    }
    return accepted([framed({ action: id, name, payload })]);
  }

  answered({ action, refusal, result, code }: RecordAnswer): boolean {
    const name = this.#asked.get(action);
    if (name === undefined) {
      return false;
    }
    this.#asked.delete(action);
    if (refusal === undefined) {
      this.turns.emit("sessionReply", { action, name, status: "done", result: result ?? {} });
    } else {
      this.turns.emit("sessionReply", {
        action,
        name,
        status: "refused",
        detail: refusal,
        ...(code !== undefined && { code }),
      });
    }
    return true;
  }

  receive({ kind, id, server, message, callback, call, input }: Fields): boolean {
    if (!isName(id)) {
      return false;
    }
    if (kind === "mcpCall" && isName(server) && isObject(message)) {
      if (!this.#mcp.has(id)) {
        this.#mcp.set(id, this.turns.emit("mcpCall", { id, server, message }));
      }
      return true;
    }
    if (kind === "hookCall" && isName(callback) && isName(call) && isObject(input)) {
      if (!this.#hooks.has(id)) {
        this.#hooks.set(id, this.turns.emit("hookCall", { id, callback, call, input }));
      }
      return true;
    }
    if (kind !== "mcpCancelled" && kind !== "hookCancelled") {
      return false;
    }
    let asked = this.#mcp;
    if (kind === "hookCancelled") {
      asked = this.#hooks;
    }
    const parent = asked.get(id);
    if (parent !== undefined) {
      asked.delete(id);
      this.turns.emit(kind, { id }, [parent]);
    }
    return true;
  }
}

export { AgyRequests };
