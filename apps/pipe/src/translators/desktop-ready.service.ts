import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { Observation, SessionFacts } from "../stream/operation.types.ts";
import { wireNames } from "../stream/operation-keys.policy.ts";
import type { DesktopOutput } from "./desktop-projection.types.ts";
import { controlOkFrame } from "./desktop-translator-replies.policy.ts";

function capabilities(event: SessionFacts): string[] {
  // A window attaches itself only to a program that says it takes one, and only then can its input box be filled.
  const named = ["ui_surface_v1"];
  if (event.hasQueuePromotion === true) {
    named.push("update_queued_message_v1");
  }
  return named;
}
/** What the chat is. Desktop names the chat by the session of the newest of these, and opens it again by that name. */
function announce(projection: DesktopOutput, event: SessionFacts & { readonly conversation?: string }): void {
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
      ["capabilities", capabilities(event)],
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
}
function ready(projection: DesktopOutput, event: Extract<Observation, { kind: "ready" }>): void {
  const { id } = event;
  announce(projection, event);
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
        ["capabilities", capabilities(event)],
        ["current_permission_mode", event.permission],
      ]),
    ),
  );
}
function withdrawal(projection: DesktopOutput, event: Extract<Observation, { kind: "withdrawal" }>): void {
  const { id } = event;
  const { send } = projection;
  if (event.disposition === "taken_back") {
    send(controlOkFrame(id, { cancelled: true }));
    projection.lifecycle(event.target, "cancelled");
    return;
  }
  // The SDK branches on response.cancelled and will re-key and resend on true.
  // The owner kept the message and will send it, so the answer is a plain no.
  send(
    controlOkFrame(id, {
      cancelled: false,
      [wireNames.seatdSource]: "seatd",
      [wireNames.seatdReason]: event.disposition,
      [wireNames.seatdUnavailable]: ["cancel_async_message"],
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

export { announce, ready, version, withdrawal };
