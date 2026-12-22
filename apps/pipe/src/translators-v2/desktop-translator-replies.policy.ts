import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { framedWire, wireObject } from "./translator-wire.policy.ts";

/* The answers to what Desktop asks the session, each in the shape Desktop reads it from. */

const PERCENT_SCALE = 100;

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
  settings: { readonly model: string; readonly effort: string; readonly permissionMode: string },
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
function usageReplyFrame(requestId: string, spendUsd: number): string {
  return controlOkFrame(
    requestId,
    wireObject([
      [
        "session",
        wireObject([
          ["total_cost_usd", spendUsd],
          ["total_api_duration_ms", 0],
          ["total_duration_ms", 0],
          ["total_lines_added", 0],
          ["total_lines_removed", 0],
          ["model_usage", {}],
        ]),
      ],
      ["subscription_type", null],
      ["rate_limits_available", false],
      ["rate_limits", null],
      ["behaviors", null],
    ]),
  );
}

function contextUsageReplyFrame(
  requestId: string,
  options: { readonly model: string; readonly contextTokens: number; readonly maxTokens: number },
): string {
  let percentage = 0;
  if (options.maxTokens > 0) {
    percentage = Math.min(
      PERCENT_SCALE,
      Math.round((options.contextTokens / options.maxTokens) * PERCENT_SCALE),
    );
  }
  return controlOkFrame(requestId, {
    totalTokens: options.contextTokens,
    maxTokens: options.maxTokens,
    percentage,
    model: options.model,
  });
}

export { contextUsageReplyFrame, controlErrorFrame, controlOkFrame, settingsReplyFrame, usageReplyFrame };
