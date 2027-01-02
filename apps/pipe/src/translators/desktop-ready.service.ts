import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { Observation } from "../stream/operation.types.ts";
import { wireNames } from "../stream/operation-keys.policy.ts";
import type { DesktopOutput } from "./desktop-projection.types.ts";
import { controlOkFrame } from "./desktop-translator-replies.policy.ts";

function capabilities(event: Extract<Observation, { kind: "ready" }>): string[] {
  let selectedCapabilities: string[];
  if (event.hasQueuePromotion === true) {
    selectedCapabilities = ["update_queued_message_v1"];
  } else {
    selectedCapabilities = [];
  }
  return selectedCapabilities;
}
function ready(projection: DesktopOutput, event: Extract<Observation, { kind: "ready" }>): void {
  const { id } = event;
  const selectedCapabilities = capabilities(event);
  projection.system(
    "init",
    wireObject([
      ["model", event.model],
      ["tools", event.tools ?? []],
      // Desktop reads these lists before the SDK publishes server status.
      ["mcp_servers", event.servers ?? []],
      ["slash_commands", []],
      ["plugins", []],
      ["cwd", event.cwd],
      ["native_permission_mode", event.permission],
      ["capabilities", selectedCapabilities],
      ["native_conversation_id", event.conversation],
      ["claude_code_version", projection.context.contractVersion],
      [
        "provider_bridge",
        projection.context.contractVersion !== undefined &&
          projection.context.contractVersion !== "" &&
          "seatd",
      ],
    ]),
  );
  const selectedModels = [...(event.models ?? [])];
  projection.send(
    controlOkFrame(
      id,
      wireObject([
        // Binding ready is not an observation of the owner's activity,
        // permission policy, or any outstanding Desktop decisions.
        ["seatd_unavailable", event.omitted],
        ["claude_code_version", projection.context.contractVersion],
        [
          "provider_bridge",
          projection.context.contractVersion !== undefined &&
            projection.context.contractVersion !== "" &&
            "seatd",
        ],
        ["commands", []],
        ["agents", []],
        ["models", selectedModels],
        ["capabilities", selectedCapabilities],
        ["current_permission_mode", event.permission],
        ["mcp_servers_applied", event.hasAppliedMcp],
      ]),
    ),
  );
}
function withdrawal(projection: DesktopOutput, event: Extract<Observation, { kind: "withdrawal" }>): void {
  const { id } = event;
  const { send } = projection;
  // The SDK branches on response.cancelled and will re-key and resend
  // on true. Require a provably unsent transfer or witnessed owner recall and draft removal.
  const cancelled = event.disposition === "before_dispatch" || event.disposition === "native_recalled";
  let selectedSource: "native_terminal" | "seatd";
  if (event.disposition === "native_recalled") {
    selectedSource = "native_terminal";
  } else {
    selectedSource = "seatd";
  }
  send(
    controlOkFrame(id, {
      cancelled,
      [wireNames.seatdSource]: selectedSource,
      [wireNames.seatdReason]: event.disposition,
      ...(!cancelled && { [wireNames.seatdUnavailable]: ["cancel_async_message"] }),
    }),
  );
}
function version(projection: DesktopOutput, event: { id: string; facts: JsonRecord }): void {
  const { id } = event;
  const { send } = projection;
  // As in the Codex stand-in, Desktop asks about its launcher contract.
  // Retain both version domains. A standalone caller asks about the native binary.
  const contract = projection.context.contractVersion;
  let selectedResponse: JsonRecord;
  if (contract !== undefined && contract !== "") {
    selectedResponse = {
      version: contract,
      [wireNames.providerBridge]: "seatd",
      [wireNames.nativeVersion]: event.facts.version,
    };
  } else {
    selectedResponse = event.facts;
  }
  send(controlOkFrame(id, selectedResponse));
}

export { ready, version, withdrawal };
