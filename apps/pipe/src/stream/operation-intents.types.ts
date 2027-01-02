import type { RequestedMcpServers } from "../acp/acp.types.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";

/** Stable operation names. A vocabulary entry alone conveys no backend support. */
type OperationIntent =
  | "workspace.extend"
  | "settings.apply_flags"
  | "permission.explain_block"
  | "remote.elicit"
  | "remote.authorize"
  | "task.background"
  | "input.withdraw"
  | "mcp.enable_channel"
  | "network.check"
  | "session.claim"
  | "identity.claude_authenticate"
  | "identity.claude_oauth_callback"
  | "identity.claude_oauth_wait_for_completion"
  | "peer.decide"
  | "browser.detach"
  | "remote.detach"
  | "session.close"
  | "conversation.export"
  | "workspace.suggest"
  | "conversation.fork"
  | "conversation.suggest_title"
  | "runtime.version"
  | "browser.get_chrome_browsers"
  | "browser.get_chrome_dialog"
  | "context.usage"
  | "hook.list"
  | "memory.inspect"
  | "plan.read"
  | "sandbox.inspect"
  | "settings.read"
  | "skills.list"
  | "accounting.tags.read"
  | "session.status"
  | "task.output"
  | "accounting.usage"
  | "workspace.diff"
  | "host.sleep"
  | "session.negotiate"
  | "turn.interrupt"
  | "job.fork"
  | "workspace.list"
  | "permission.list"
  | "mcp.list_apps"
  | "mcp.identity.mcp_authenticate"
  | "mcp.invoke"
  | "mcp.identity.mcp_clear_auth"
  | "mcp.to_agent"
  | "mcp.identity.mcp_oauth_callback_url"
  | "mcp.resource"
  | "mcp.reconnect"
  | "mcp.configure"
  | "mcp.status"
  | "mcp.enable"
  | "feedback.rate"
  | "remote.notify"
  | "browser.offer"
  | "attachment.stage"
  | "composer.draft"
  | "workspace.read"
  | "styles.reload"
  | "plugin.reload"
  | "skills.reload"
  | "remote.attach"
  | "remote.tools"
  | "conversation.rename"
  | "feedback.report"
  | "conversation.rewind"
  | "workspace.restore"
  | "sandbox.run"
  | "workspace.seed"
  | "browser.choose"
  | "task.follow_up"
  | "plugin.account"
  | "browser.preferences"
  | "workspace.change"
  | "hook.idle"
  | "composer.open"
  | "reasoning.budget"
  | "mcp.policy"
  | "input.preview"
  | "model.select"
  | "peer.policy"
  | "permission.mode"
  | "composer.suggestions"
  | "accounting.tags.write"
  | "task.model"
  | "question.side"
  | "task.shell"
  | "task.stop"
  | "feedback.submit_feedback"
  | "feedback.submit_survey_feedback"
  | "surface.attach"
  | "surface.fault"
  | "surface.module"
  | "surface.client_press"
  | "surface.close"
  | "surface.detach"
  | "surface.focus"
  | "surface.input"
  | "surface.message"
  | "surface.pane_focus"
  | "surface.pane_show"
  | "surface.list"
  | "surface.press"
  | "composer.edit"
  | "surface.render"
  | "surface.scroll"
  | "surface.select"
  | "review.run"
  | "input.promote"
  | "settings.patch"
  | "host.wait"
  | "permission.decide"
  | "question.elicit"
  | "hook.invoke"
  | "identity.host_refresh"
  | "mcp.to_host"
  | "identity.refresh"
  | "remote.identity"
  | "dialog.ask"
  | "clipboard.write"
  | "composer.fill"
  | "composer.paint"
  | "composer.read"
  | "composer.suggest"
  | "surface.read_selection"
  | "surface.view";

/** Which MCP servers the chat has: all of them anew, one connected again, and one turned on or off. */
type ServerCommand =
  | { readonly kind: "replaceTools"; readonly servers: RequestedMcpServers }
  | { readonly kind: "reconnectTools"; readonly server: string }
  | { readonly kind: "switchTools"; readonly server: string; readonly isOn: boolean };

type BoundaryCommand =
  | {
      readonly kind: "boundary";
      readonly intent: "mcp.status";
      readonly fields?: never;
      readonly shouldIncludeConfigErrors?: boolean;
    }
  | {
      readonly kind: "boundary";
      readonly intent: Exclude<OperationIntent, "mcp.status">;
      readonly fields: JsonRecord;
    };
/** A picture or a document sent with a message, as the bytes of a file of one kind. */
interface SentFile {
  readonly extension: string;
  readonly base64: string;
}
/** What is sent for the owner to read. */
interface SentInput {
  readonly parts: readonly string[];
  readonly files?: readonly SentFile[];
  /** The front end did not send it, so its text never goes into the person's input box. */
  readonly isForeign?: boolean;
}
/** A message that reached nobody, for its sender to take back. */
interface ReturnedMessage {
  readonly id: string;
  readonly text: string;
  /** The front end did not send it. */
  readonly isForeign?: boolean;
}

export type { BoundaryCommand, OperationIntent, ReturnedMessage, SentFile, SentInput, ServerCommand };
