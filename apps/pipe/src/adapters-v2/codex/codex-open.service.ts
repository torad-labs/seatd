import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { JsonRecord } from "../../acp/acp.types.ts";
import { bridgeClientInfoOf } from "../../acp/acp-client-info.policy.ts";
import { recordField, stringField } from "../../acp/acp-json.policy.ts";
import { approvalPolicyOf, sandboxModeOf } from "../../codex/codex-permission.policy.ts";
import { codexRosterOf, upstreamCodexModelOf } from "../../codex/codex-protocol.policy.ts";
import { Session } from "../acp/rpc-session.service.ts";

interface Candidate {
  thread: string;
  settings: Fields;
}
abstract class CodexOpening extends Session {
  roster = codexRosterOf({});
  settings: Fields = {};
  abstract start(thread: string, text: string, candidate?: Candidate): void;
  initialize(): void {
    this.state.isBusy = true;
    this.request("initialize", { clientInfo: bridgeClientInfoOf({ hasTitle: true }) }, (result) => {
      if (result === undefined) {
        this.failed("initialize failed");
        return;
      }
      this.notify("initialized", {});
      this.request("model/list", {}, (models) => {
        this.roster = codexRosterOf(models ?? {});
        this.open({});
      });
    });
  }
  open(settings: Fields): void {
    this.state.isBusy = true;
    let mode = "default";
    if (isName(settings.mode)) {
      ({ mode } = settings);
    }
    let model = this.roster.current;
    if (isName(settings.model)) {
      model = upstreamCodexModelOf(settings.model, this.roster);
    }
    const params = {
      cwd: this.life.options.cwd,
      sandbox: sandboxModeOf(mode),
      approvalPolicy: approvalPolicyOf(mode),
      model,
    };
    const next = { model, approvalPolicy: params.approvalPolicy, effort: settings.effort };
    const opened = (result: JsonRecord | undefined): void => {
      const thread = stringField(recordField(result, "thread"), "id");
      if (!isName(thread)) {
        this.failed("thread open failed");
        return;
      }
      const candidate = { thread, settings: next };
      if (isName(settings.setup)) {
        this.start(thread, settings.setup, candidate);
      } else {
        this.adopt(candidate);
      }
    };
    if (isName(settings.resume)) {
      this.request("thread/resume", { ...params, threadId: settings.resume }, (result) => {
        if (result === undefined) {
          this.request("thread/start", params, opened);
        } else {
          opened(result);
        }
      });
    } else {
      this.request("thread/start", params, opened);
    }
  }
  adopt(candidate: Candidate): void {
    this.settings = candidate.settings;
    this.ready(candidate.thread, this.settings);
  }
}

export type { Candidate };
export { CodexOpening };
