import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { contextUsageResponse } from "../acp/acp-context-usage.policy.ts";
import { framedWire, wireObject } from "./translator-wire.policy.ts";

/* The answers to what Desktop asks the session, each in the shape Desktop reads it from. */

function controlOkFrame(requestId: string, response: Fields = {}): string {
  return framedWire({
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", requestId],
      ["response", response],
    ]),
  });
}

function controlErrorFrame(requestId: string, error: string): string {
  return framedWire({
    type: "control_response",
    response: wireObject([
      ["subtype", "error"],
      ["request_id", requestId],
      ["error", error],
    ]),
  });
}

/** The settings in force, in the shape Desktop reads its model and effort pickers from. */
function settingsReplyFrame(
  requestId: string,
  settings: { readonly model: string; readonly effort: string | undefined; readonly permissionMode: string },
): string {
  const { model, effort, permissionMode } = settings;
  return controlOkFrame(requestId, {
    applied: { model, effort, permissionMode, ultracode: false, ultracodeAvailable: false },
    effective: { model, effortLevel: effort },
    sources: [],
    errors: [],
  });
}

/** What the session has cost, in the shape Desktop reads it from. Nothing here knows an account's rate limits. */
function usageReplyFrame(
  requestId: string,
  session: { readonly spendUsd: number; readonly modelUsage: Fields },
): string {
  return controlOkFrame(
    requestId,
    wireObject([
      [
        "session",
        wireObject([
          ["total_cost_usd", session.spendUsd],
          ["total_api_duration_ms", 0],
          ["total_duration_ms", 0],
          ["total_lines_added", 0],
          ["total_lines_removed", 0],
          ["model_usage", session.modelUsage],
        ]),
      ],
      ["subscription_type", null],
      ["rate_limits_available", false],
      ["rate_limits", null],
      ["behaviors", null],
    ]),
  );
}

/** How full the context is. What fills it is known only to the program, so all of it is one row. */
function contextUsageReplyFrame(
  requestId: string,
  context: { readonly model: string; readonly contextTokens: number; readonly maxTokens: number },
): string {
  return framedWire(
    contextUsageResponse(requestId, {
      model: context.model,
      contextUsed: context.contextTokens,
      window: context.maxTokens,
      compactAt: undefined,
      baseline: undefined,
      mcpTools: [],
      ruleFiles: [],
      appendedFiles: [],
      skills: [],
    }),
  );
}

export { contextUsageReplyFrame, controlErrorFrame, controlOkFrame, settingsReplyFrame, usageReplyFrame };
