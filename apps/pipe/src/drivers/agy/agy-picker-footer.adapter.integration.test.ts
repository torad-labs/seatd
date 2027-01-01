import { afterAll, expect, test } from "bun:test";
import { endOwned, ownFolder } from "../../acp/_acp-owned-processes.ts";
import { parseClaudeArgs } from "../../acp/acp-args.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { readJournal } from "../../adapters/sqlite/exchange.sqlite.ts";
import { directClient } from "../../stream/_direct-client.adapter.ts";
import { bindOperations } from "../../stream/operation-binding.service.ts";
import { interactiveDesktopOperations } from "../../translators/desktop-operations.service.ts";
import { InteractiveAgy } from "./agy-interactive.adapter.ts";
import { agyRosterOf } from "./agy-roster.policy.ts";

afterAll(endOwned);

const requestId = "request_id";
const selectedModel = "selected_model";
const change = {
  type: "control_request",
  [requestId]: "pick",
  request: { subtype: "set_model", model: "gemini-4-neon" },
};
const bar = "────────────";
const suggestion = [bar, "> /model", bar, "> /model   Set a model, or run a single prompt on another model"];
const menu = [
  "",
  "Switch Model",
  "> Gemini Neon",
  "  Gemini Helium (current)",
  "",
  "  Effort  ◂        ◉──────────────○",
  "                  low          medium",
  "Keyboard: ↑/↓ Navigate  ←/→ Effort  enter Select  esc Go Back",
].join("\n");

function editor(model: string, effort: string): string {
  return [
    bar, ">", bar, " ● [0:00:02] one", " ● [0:00:02] two", bar,
    `? for shortcuts  ${model} · ${effort} · 2 task(s) · /tasks`,
  ].join("\n");
}

function picker(folder: string): InteractiveAgy {
  return new InteractiveAgy({
    standard: { folder, library: "", namespace: [] },
    launch: parseClaudeArgs([], { fallbackVersion: "2.1.358" }),
    binary: "/unused",
    model: "gemini-helium",
    effort: "low",
    prefix: "claude-antigravity--",
    log(): void {
      // A supplied terminal provides the only native observations.
    },
    witness: {
      dir: folder, binDir: folder, generation: "fixture",
      origin: { bootId: undefined, pidDomain: undefined },
      close(): void {
        // No external witness is launched.
      },
    },
  });
}

function terminal(adapter: InteractiveAgy, folder: string, writes: string[]): (screen: string) => void {
  let frame = editor("Gemini Helium", "low");
  Object.assign(adapter, {
    profile: folder,
    roster: agyRosterOf("gemini-helium-low\tGemini Helium (Low)\ngemini-4-neon-low\tGemini Neon (Low)"),
    screen: { frame: () => frame },
    term: { write: (key: string) => writes.push(key) },
  });
  return (screen: string): void => {
    frame = screen;
    adapter["redraw"]();
  };
}
