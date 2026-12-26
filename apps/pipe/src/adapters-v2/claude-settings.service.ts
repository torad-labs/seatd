import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { ClaudeSessionFacts } from "./claude-session-facts.service.ts";
import { accepted, refused } from "./pipe-adapter.service.ts";
import type { DriverAction, DriverResult } from "./pipe-adapter.types.ts";
import type { Evidence } from "./pipe-evidence.service.ts";
import { framed } from "./pipe-lines.policy.ts";

type Setting = "model" | "effort" | "mode";

/** The setting an action changes, if it changes one. */
const SETTING_OF: ReadonlyMap<string, Setting> = new Map([
  ["set_model", "model"],
  ["set_effort", "effort"],
  ["set_mode", "mode"],
]);

/** The control request a program that speaks Claude Code's stream takes for a setting, as Claude Desktop writes it. */
function requestFor(setting: Setting, value: string): Fields {
  switch (setting) {
    case "model":
      return { subtype: "set_model", model: value };
    case "effort":
      return { subtype: "apply_flag_settings", settings: { effortLevel: value } };
    default:
      return { subtype: "set_permission_mode", mode: value };
  }
}

/** The settings asked of the program, each settled by its own answer to that request. */
class ClaudeSettings {
  readonly source: Evidence;
  readonly session: ClaudeSessionFacts;
  readonly asked = new Map<string, { readonly setting: Setting; readonly value: string }>();
  constructor(source: Evidence, session: ClaudeSessionFacts) {
    this.source = source;
    this.session = session;
  }
  change(setting: Setting, { id, payload }: DriverAction): DriverResult {
    const value = payload.value ?? payload[setting];
    if (!isName(value)) {
      return refused(`no ${setting} was named`);
    }
    this.asked.set(id, { setting, value });
    return accepted([
      framed({
        type: "control_request",
        ...Object.fromEntries([["request_id", id]]),
        request: requestFor(setting, value),
      }),
    ]);
  }
  answered(response: unknown): AdapterFact[] {
    if (!(isObject(response) && isName(response.request_id))) {
      return [];
    }
    const { request_id: action, error } = response;
    const change = this.asked.get(action);
    if (change === undefined) {
      return [];
    }
    this.asked.delete(action);
    if (response.subtype === "success") {
      const told = this.session.settings("session", { [change.setting]: change.value });
      return [...told, this.source.fact("session", { status: "ready", action })];
    }
    let detail = `the program refused the ${change.setting}`;
    if (isName(error)) {
      detail = error;
    }
    return [this.source.fact("session", { status: "failed", action, detail })];
  }
  /** The program is gone, and answers none of these any more. */
  lost(): AdapterFact[] {
    const detail = "the program ended before it answered";
    const facts = Array.from(this.asked.keys(), (action) =>
      this.source.fact("session", { status: "failed", action, detail }),
    );
    this.asked.clear();
    return facts;
  }
}

export { ClaudeSettings, SETTING_OF };
