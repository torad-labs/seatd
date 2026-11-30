import type { SeatdClient } from "@seatd/client/seatd-client";
import { WORKSPACE_LIMITS, type Workspace, type WorkspaceEdit } from "@seatd/protocol/workspace.types";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import { detailOf } from "../session/attach-end.policy.ts";
import { launchWorkspaceSeat } from "./workspace-operations.service.ts";
import { WorkspacePromptInput } from "./workspace-prompt-input.policy.ts";
import type { WorkspacePromptSequence } from "./workspace-prompt-sequence.policy.ts";
import { nearestSplit, type WorkspaceSelection, windowOf } from "./workspace-view.policy.ts";

interface WorkspacePromptOptions {
  readonly environment: CliEnvironment;
  workspace(): Workspace;
  selection(): WorkspaceSelection;
  client(): SeatdClient;
  mutate(edit: WorkspaceEdit, workspace: Workspace): Promise<void>;
  changed(): Promise<void>;
  failed(error: unknown): Promise<void>;
}
interface Prompt {
  readonly label: string;
  readonly input: WorkspacePromptInput;
  done(text: string): Promise<void>;
}
const RESIZE_STEP = 0.05;
function readLaunch(text: string): {
  readonly seat: string;
  readonly argv: readonly string[];
  readonly workDir: string | undefined;
} {
  const parsed: unknown = JSON.parse(text);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("seat" in parsed) ||
    typeof parsed.seat !== "string"
  ) {
    throw new Error("Use a JSON object with seat and an array of literal string argv.");
  }
  if (
    !(
      "argv" in parsed &&
      Array.isArray(parsed.argv) &&
      parsed.argv.every((arg): arg is string => typeof arg === "string")
    )
  ) {
    throw new Error("argv must be an array of literal strings.");
  }
  let workDir: string | undefined;
  if ("workDir" in parsed && typeof parsed.workDir === "string") {
    ({ workDir } = parsed);
  }
  const { seat, argv } = parsed;
  return { seat, argv, workDir };
}
class WorkspacePrompts {
  private readonly options: WorkspacePromptOptions;
  private prompt: Prompt | undefined;
  private pendingEscape: WorkspacePromptSequence | undefined;
  private queue: Promise<void> = Promise.resolve();
  constructor(options: WorkspacePromptOptions) {
    this.options = options;
  }
  get text(): string | undefined {
    if (this.prompt === undefined) {
      return undefined;
    }
    return this.prompt.label + this.prompt.input.text;
  }
  accept(bytes: Uint8Array): Uint8Array {
    const { prompt } = this;
    if (prompt === undefined) {
      return this.acceptPendingEscape(bytes);
    }
    const result = prompt.input.accept(bytes);
    if (result !== "continue") {
      this.prompt = undefined;
      if (result === "submit") {
        this.queue = this.queue.then(() => prompt.done(prompt.input.text)).catch(this.options.failed);
      }
    }
    void this.options.changed().catch((error: unknown): Promise<void> => this.options.failed(error));
    return new Uint8Array();
  }
  flush(): void {
    if (this.prompt?.input.flush() === true) {
      // Hide the canceled prompt while its terminal unit retains ownership.
      this.pendingEscape = this.prompt.input.cancelEscape();
      this.prompt = undefined;
      void this.options.changed().catch((error: unknown): Promise<void> => this.options.failed(error));
    }
  }
  private acceptPendingEscape(bytes: Uint8Array): Uint8Array {
    const pending = this.pendingEscape;
    if (pending === undefined) {
      return bytes;
    }
    const rest = pending.accept(bytes);
    if (!pending.hasPendingInput) {
      this.pendingEscape = undefined;
    }
    return rest;
  }
  async action(key: string): Promise<void> {
    const workspace = this.options.workspace();
    const selection = this.options.selection();
    if (key === "%" || key === '"') {
      let axis: "horizontal" | "vertical" = "horizontal";
      if (key === '"') {
        axis = "vertical";
      }
      this.ask("Existing seat to split: ", (seat) =>
        this.options.mutate(
          { kind: "splitPane", paneId: selection.paneId, seat, axis, ratio: WORKSPACE_LIMITS.defaultRatio },
          workspace,
        ),
      );
    } else if (key === "c") {
      this.ask("New window name: ", async (name) => {
        this.ask("Existing seat for window: ", (seat) =>
          this.options.mutate({ kind: "newWindow", name, seat }, workspace),
        );
        await this.options.changed();
      });
    } else if (key === "s" || key === "r") {
      this.layoutPrompt(key, workspace);
    } else if (key === "x" || key === "&") {
      this.closePrompt(key, workspace);
    } else if ("HJKL".includes(key)) {
      await this.resize(key, workspace);
    } else if (key === "!") {
      this.ask('Launch JSON {"seat":"name","argv":["command","arg"],"workDir":"/path"}: ', (text) =>
        this.launch({ text, workspace, paneId: selection.paneId }),
      );
    }
  }
  private ask(label: string, done: Prompt["done"]): void {
    this.prompt = { label, input: new WorkspacePromptInput(), done };
  }
  private layoutPrompt(key: string, workspace: Workspace): void {
    let label = "Save layout name: ";
    let kind: "saveLayout" | "restoreLayout" = "saveLayout";
    if (key === "r") {
      label = "Restore layout name: ";
      kind = "restoreLayout";
    }
    this.ask(label, (name) => this.options.mutate({ kind, name }, workspace));
  }
  private closePrompt(key: string, workspace: Workspace): void {
    const selection = this.options.selection();
    const window = windowOf(workspace, selection);
    let edit: WorkspaceEdit = { kind: "closePane", paneId: selection.paneId };
    if (key === "&") {
      edit = { kind: "closeWindow", windowId: window.id };
    }
    this.ask("Remove view; programs keep running. Type yes: ", async (answer) => {
      if (answer === "yes") {
        await this.options.mutate(edit, workspace);
      }
    });
  }
  private async resize(key: string, workspace: Workspace): Promise<void> {
    const selection = this.options.selection();
    let axis: "horizontal" | "vertical" = "horizontal";
    if (key === "J" || key === "K") {
      axis = "vertical";
    }
    const split = nearestSplit({ node: windowOf(workspace, selection).root, paneId: selection.paneId, axis });
    if (split === undefined) {
      throw new Error("No matching split to resize");
    }
    let delta = RESIZE_STEP;
    if (key === "H" || key === "K") {
      delta = -RESIZE_STEP;
    }
    await this.options.mutate(
      {
        kind: "resizePane",
        splitId: split.id,
        ratio: Math.max(WORKSPACE_LIMITS.minRatio, Math.min(WORKSPACE_LIMITS.maxRatio, split.ratio + delta)),
      },
      workspace,
    );
  }
  private async launch(input: {
    readonly text: string;
    readonly workspace: Workspace;
    readonly paneId: string;
  }): Promise<void> {
    const launch = readLaunch(input.text);
    await launchWorkspaceSeat({
      client: this.options.client(),
      seat: launch.seat,
      argv: launch.argv,
      workDir: launch.workDir ?? this.options.environment.cwd,
      environment: this.options.environment,
    });
    try {
      await this.options.mutate(
        {
          kind: "splitPane",
          paneId: input.paneId,
          seat: launch.seat,
          axis: "horizontal",
          ratio: WORKSPACE_LIMITS.defaultRatio,
        },
        input.workspace,
      );
    } catch (error) {
      throw new Error(
        `The layout changed; launched seat ${launch.seat} remains reachable with seatd attach. ${detailOf(error)}`,
        { cause: error },
      );
    }
  }
}

export { WorkspacePrompts };
