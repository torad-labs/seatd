import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { JsonRecord } from "../../acp/acp.types.ts";
import type { TurnOutcome } from "../../acp/acp-interaction.types.ts";
import { recordField, stringField } from "../../acp/acp-json.policy.ts";
import { noticeDecisionOf } from "../../codex/codex-notifications.policy.ts";
import { STOPPED_MARK } from "../../codex/codex-owed.policy.ts";
import { turnEndOf, turnOutcomeOf } from "../../codex/codex-turn-outcomes.policy.ts";
import { type RpcAdapter, rpcAdapter } from "../acp/rpc-adapter.service.ts";
import { catalogOf } from "../acp/rpc-catalog.policy.ts";
import type { ConnectionOptions } from "../acp/rpc-entities.service.ts";
import type { Message } from "../acp/rpc-session.service.ts";
import type { DriverAction } from "../pipe-adapter.types.ts";
import { CodexObservations } from "./codex-observations.service.ts";
import { type Candidate, CodexOpening } from "./codex-open.service.ts";

interface Notice {
  method: string;
  params: JsonRecord;
  id: unknown;
}
interface Running {
  thread: string;
  native?: string;
  early: Notice[];
  candidate?: Candidate;
  isStarted: boolean;
  stop: "none" | "owed" | "sent" | "accepted";
  noticed?: string;
}
function turnOf(params: JsonRecord): string | undefined {
  return stringField(recordField(params, "turn"), "id") ?? stringField(params, "turnId");
}
class CodexSession extends CodexOpening {
  readonly observations = new CodexObservations(this);
  running: Running | undefined;
  readonly seen = new Set<string>();
  // A message stopped while the thread is preparing has no turn of its own.
  // Keep its admission live until it joins the next user turn or is withdrawn.
  readonly stopped: Message[] = [];
  override control(action: DriverAction): boolean {
    if (action.name !== "stop_queued") {
      return super.control(action);
    }
    const [first] = this.queued;
    if (first === undefined || first.input !== action.payload.input || this.events.active !== undefined) {
      return false;
    }
    this.queued.shift();
    this.events.emit("queue", { action: first.input, status: "removed" });
    this.stopped.push(first);
    return true;
  }
  override drain(barrier: unknown): boolean {
    if (barrier !== "transport" && this.stopped.length > 0) {
      return false;
    }
    return super.drain(barrier);
  }
  override retire(): AdapterFact[] {
    for (const message of this.stopped.splice(0)) {
      if (!this.events.unread.has(message.input)) {
        this.events.trace.settleInput(message.input, { status: "withdrawn", reason: "carry retired" });
      }
    }
    return super.retire();
  }
  carry(): JsonRecord[] {
    const blocks: JsonRecord[] = [];
    for (const message of this.stopped) {
      this.events.dispatch(message.input);
      blocks.push({ type: "text", text: message.text }, { type: "text", text: STOPPED_MARK });
    }
    return blocks;
  }
  override canSteer(): boolean {
    return super.canSteer() && this.running?.isStarted === true && this.running.stop === "none";
  }
  send(message: Message, isSteer: boolean): void {
    const run = this.running;
    if (!isSteer) {
      this.start(this.session ?? "", message.text);
      return;
    }
    if (run === undefined) {
      return;
    }
    const params = {
      threadId: run.thread,
      expectedTurnId: run.native,
      input: [{ type: "text", text: message.text }],
    };
    this.request("turn/steer", params, (result) => {
      if (this.running !== run) {
        return;
      }
      if (result?.turnId === run.native) {
        this.events.confirm(message.input);
        this.observations.reset();
      } else if (result === undefined) {
        this.events.trace.settleInput(message.input, { status: "dropped", reason: "steer refused" });
      }
    });
  }
  start(thread: string, text: string, candidate?: Candidate): void {
    const run: Running = {
      thread,
      early: [],
      isStarted: false,
      stop: "none",
      ...(candidate !== undefined && { candidate }),
    };
    this.running = run;
    let prefix: JsonRecord[] = [];
    if (candidate === undefined) {
      prefix = this.carry();
    }
    this.observations.reset();
    const params = {
      threadId: thread,
      input: [...prefix, { type: "text", text }],
      ...(candidate?.settings ?? this.settings),
    };
    this.request("turn/start", params, (result) => {
      const native = stringField(recordField(result, "turn"), "id");
      if (!isName(native) || this.seen.has(JSON.stringify([thread, native]))) {
        this.running = undefined;
        if (candidate === undefined) {
          this.events.finish("failed", result === undefined);
          this.stopped.length = 0;
        } else {
          this.failed("setup could not start");
        }
        return;
      }
      run.native = native;
      this.seen.add(JSON.stringify([thread, native]));
      const opener = this.events.active?.opener;
      if (isName(opener)) {
        this.events.confirm(opener);
        for (const message of this.stopped.splice(0)) {
          this.events.confirm(message.input);
        }
      }
      for (const event of run.early.splice(0)) {
        if (this.running === run && turnOf(event.params) === native) {
          this.notice(run, event);
        }
      }
    });
  }
  interrupt(): void {
    const run = this.running;
    if (run !== undefined && run.stop === "none") {
      run.stop = "owed";
      this.sendStop(run);
    }
  }
  sendStop(run: Running): void {
    if (!run.isStarted || run.stop !== "owed") {
      return;
    }
    run.stop = "sent";
    this.request("turn/interrupt", { threadId: run.thread, turnId: run.native }, (result) => {
      if (this.running !== run) {
        return;
      }
      run.stop = "none";
      if (result !== undefined) {
        run.stop = "accepted";
      }
    });
  }
  incoming(method: string, params: JsonRecord, id: unknown): void {
    const run = this.running;
    if (method === "serverRequest/resolved" && params.threadId === this.session) {
      this.entities.withdraw(params.requestId);
      return;
    }
    if (run === undefined || run.thread !== params.threadId) {
      this.background(method, params);
      return;
    }
    const turn = turnOf(params);
    if (!isName(turn)) {
      return;
    }
    const event = { method, params, id };
    if (run.native === undefined) {
      run.early.push(event);
    } else if (turn === run.native) {
      this.notice(run, event);
    } else {
      this.background(method, params);
    }
  }
  background(method: string, params: JsonRecord): void {
    if (params.threadId !== this.session || method !== "item/completed") {
      return;
    }
    const entry = recordField(params, "item");
    if (isName(entry?.id) && this.entities.tasks.has(entry.id)) {
      this.observations.entry(entry, false);
    }
  }
  notice(run: Running, event: Notice): void {
    const { method, params, id } = event;
    const { kind } = noticeDecisionOf(method);
    if (kind === "turn-completed") {
      this.complete(run, params);
      return;
    }
    if (run.candidate !== undefined) {
      this.unsupported(id);
      return;
    }
    if (id !== undefined) {
      this.observations.ask(method, params, id);
    } else if (kind === "turn-started") {
      run.isStarted = true;
      this.sendStop(run);
    } else if (kind === "usage") {
      this.observations.measure(params);
    } else if (kind === "text") {
      this.observations.delta(params);
    } else if (kind === "item-started" || kind === "item-completed") {
      const entry = recordField(params, "item");
      if (entry !== undefined) {
        this.observations.entry(entry, kind === "item-started");
      }
    } else if (kind === "turn-error" && params.willRetry !== true) {
      run.noticed = stringField(recordField(params, "error"), "message") ?? "turn error";
    }
  }
  complete(run: Running, params: JsonRecord): void {
    this.running = undefined;
    const end = turnEndOf({ ...turnOutcomeOf(params).outcome, noticed: run.noticed });
    if (run.candidate !== undefined) {
      if (end.isSuccess) {
        this.adopt(run.candidate);
      } else {
        this.failed(end.error ?? "setup interrupted");
      }
      return;
    }
    let status: TurnOutcome = "failed";
    if (end.isSuccess) {
      status = "succeeded";
    } else if (end.stopReason === "cancelled") {
      status = "interrupted";
      if (run.stop === "accepted") {
        this.events.stopped();
      }
    }
    this.entities.clear("withdrawn");
    this.events.finish(status);
  }
}
function createCodexAdapter(options: ConnectionOptions): RpcAdapter {
  return rpcAdapter(options, catalogOf("codex"), (source, life) => new CodexSession(source, life));
}

export { createCodexAdapter };
