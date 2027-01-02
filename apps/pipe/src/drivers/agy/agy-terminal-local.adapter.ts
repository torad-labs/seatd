import { editor, type View } from "./agy-editor.policy.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";
import type { TerminalProfile } from "./agy-terminal-profile.policy.ts";
import { taken } from "./agy-terminal-receipt.service.ts";

/*
 * A message that is one of AGY's own commands is AGY's to run. Those AGY gives its model are in its transcript as any
 * message is, and that ends their address. The others are answered on AGY's screen alone: in a panel, in a line beneath
 * the command, or in the editor when AGY has no such command.
 */

/** What AGY's screen says to a command, and the key that gives the editor back when it took it. */
interface LocalAnswer {
  readonly text: string;
  readonly key?: string;
}

function panelOf(rows: readonly string[], ui: TerminalProfile): LocalAnswer | undefined {
  const help = rows.at(-2) ?? "";
  if (!ui.patterns.panel.test(help)) {
    return undefined;
  }
  const above = rows.slice(0, -2);
  const from = above.findLastIndex((row) => ui.patterns.border.test(row));
  return { text: above.slice(from + 1).join("\n"), key: ui.keys.cancel };
}

/** The line AGY draws beneath a command it ran at once, with what follows of it. */
function beneath(rows: readonly string[], command: string, ui: TerminalProfile): LocalAnswer | undefined {
  const drawn = `${ui.labels.prompt} ${command}`;
  const at = rows.findLastIndex((row) => row === drawn || row.startsWith(`${drawn} `));
  const answer = rows.slice(at + 1);
  const first = answer[0]?.trimStart() ?? "";
  if (at < 0 || !first.startsWith(ui.labels.answer)) {
    return undefined;
  }
  const end = answer.findIndex(
    (row) => ui.patterns.border.test(row) || row.startsWith(`${ui.labels.prompt} `),
  );
  const lines = [first.slice(ui.labels.answer.length), ...answer.slice(1, end)];
  return { text: lines.map((line) => line.trim()).join("\n") };
}

/** What is drawn of a frame, without the blank rows. */
function drawnRows(frame: string): string[] {
  return frame
    .split("\n")
    .map((row) => row.trimEnd())
    .filter((row) => row !== "");
}

function localAnswer(
  frame: string,
  command: string,
  ui: TerminalProfile,
  view: View | undefined,
): LocalAnswer | undefined {
  const rows = drawnRows(frame);
  if (view === undefined) {
    return panelOf(rows, ui);
  }
  if (view.draft.startsWith(ui.labels.unknown)) {
    return { text: view.draft, key: ui.keys.clear };
  }
  if (view.draft !== "") {
    return undefined;
  }
  // AGY begins a new conversation on an empty screen, which is all it says of it.
  const isCleared = !rows.some((row) => row.startsWith(`${ui.labels.prompt} `));
  if (isCleared && ui.labels.clears.split(",").includes(command)) {
    return { text: "" };
  }
  return beneath(rows, command, ui);
}

/**
 * With its quota used up AGY puts a panel over its editor, and nothing can be typed until it is gone. Its first choice
 * is to spend credits, so a key may never choose there: AGY's cancel key is its "not now". The person has AGY's words
 * from the answer that failed, and Desktop has its own way to change the model.
 */
function closeQuota(connection: TerminalOwner, frame: string): boolean {
  const { ui } = connection.keyboard;
  const shown = panelOf(drawnRows(frame), ui)?.text.split("\n") ?? [];
  const isShown = shown.some((row) => ui.patterns.outOfQuota.test(row));
  if (isShown && !connection.isQuotaShown) {
    connection.put(ui.keys.cancel);
  }
  connection.isQuotaShown = isShown;
  return isShown;
}

/** Tells the oldest command AGY has not answered what its screen says to it. */
function answerLocal(connection: TerminalOwner, frame: string): void {
  const { keyboard } = connection;
  const [id, address] = [...keyboard.inputIds].find(([, { command }]) => command !== undefined) ?? [];
  if (id === undefined || address?.command === undefined) {
    return;
  }
  const answer = localAnswer(frame, address.command, keyboard.ui, editor(frame, keyboard.ui));
  if (answer === undefined) {
    return;
  }
  const step = Date.now();
  const { text, key } = answer;
  taken(keyboard, [id], { step, isJoined: false });
  if (key !== undefined) {
    connection.put(key);
  }
  if (text !== "") {
    const contentBlock = { kind: "text" as const, text, model: "" };
    connection.observe({ kind: "message", id: connection.currentOwner() ?? "", step, contentBlock });
  }
  // Desktop sends a message as the next one while an answer is being written, which goes on after this.
  const isIdle = address.kind === "submit";
  const result = { response: text, source: "screen" };
  connection.observe({ kind: "terminal", id, status: "success", isIdle, result });
}

export { answerLocal, closeQuota };
