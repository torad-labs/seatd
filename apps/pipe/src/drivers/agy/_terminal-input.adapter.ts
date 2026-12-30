import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { Observation } from "../../stream/operation.types.ts";
import { project } from "./_desktop-stdio.adapter.ts";
import type { View } from "./agy-editor.policy.ts";
import { TerminalDelivery } from "./agy-terminal-input.service.ts";

const TERMINAL_COLUMNS = 112;
const KEY_INTERVAL = 400;

function panel(texts: string[], draft = "", tip = true): string {
  const sep = "─".repeat(TERMINAL_COLUMNS);
  let selectedActivity: string[];
  if (tip) {
    selectedActivity = [];
  } else {
    selectedActivity = ["sending"];
  }
  let selectedPrompt: string;
  if (draft) {
    selectedPrompt = `> ${draft}`;
  } else {
    selectedPrompt = ">";
  }
  let selectedHint: "esc to cancel" | "  Press up to edit queued messages";
  if (texts.length > 0) {
    selectedHint = "  Press up to edit queued messages";
  } else {
    selectedHint = "esc to cancel";
  }
  return [
    "live task status",
    ...texts.map((t, i) => {
      let selectedDecoration: "" | " (alt+m to send immediately)";
      if (tip && i === texts.length - 1) {
        selectedDecoration = " (alt+m to send immediately)";
      } else {
        selectedDecoration = "";
      }
      return `▸ ${t}${selectedDecoration}`;
    }),
    ...selectedActivity,
    sep,
    selectedPrompt,
    sep,
    `${selectedHint}   Gemini Helium · low`,
  ].join("\n");
}
function matchesReceipt(command: Observation, row: JsonRecord | undefined): boolean {
  if (!row || row.command_uuid !== command.id) {
    return false;
  }
  if (command.kind === "pickup") {
    return row.state === "started";
  }
  return row.state === "queued";
}
function driver(): {
  io: TerminalDelivery;
  events: Observation[];
  writes: string[];
  show(...rows: [prompts: string[], draft?: string, tip?: boolean]): void;
  hide(): void;
  [Symbol.dispose](): void;
} {
  const events: Observation[] = [];
  const writes: string[] = [];
  let frame = panel([]);
  const ticks = { elapsed: 0 };
  const io = new TerminalDelivery({
    observe: (x: Observation): void => {
      events.push(x);
    },
    put: (s: string): void => {
      writes.push(s);
    },
    frame: (): string => frame,
    matches: (v: View): boolean => v.model === "Gemini Helium",
    clock: (): number => {
      ticks.elapsed += KEY_INTERVAL;
      return ticks.elapsed;
    },
  });
  function show(prompts: string[], draft = "", tip = true): void {
    frame = panel(prompts, draft, tip);
    io.redraw();
  }
  return {
    io,
    writes,
    events,
    show,
    [Symbol.dispose](): void {
      const lifecycle = project(events).filter((row) => row.type === "command_lifecycle");
      const commands = events.filter((e) => e.kind === "pendingInput" || e.kind === "pickup");
      if (
        lifecycle.length !== commands.length ||
        !commands.every((command, i) => matchesReceipt(command, lifecycle[i]))
      ) {
        throw new Error("Desktop command lifecycle lost a pending row or a pickup");
      }
    },
    hide(): void {
      frame = "owner overlay";
      io.redraw();
    },
  };
}

export { driver, panel };

export function profileText(keys: JsonRecord): string {
  const terminal = {
    submitSpacingMs: 64,
    keys,
    labels: { help: "Pick one", permission: "Review:" },
    patterns: { permissionRow: "^Review:\\n(.+)\\n> Confirm$" },
  };
  return JSON.stringify([
    { provider: "claude", pipeHarnessMap: { harnesses: { antigravity: { terminal } } } },
  ]);
}
