/*
 * AGY 1.6.7's screens while it asks for leave, as it draws them: the chat's own question in the place of its editor, an
 * agent's in a box over the free editor, and the page it opens for that agent.
 */

const ESCAPE = "\u001b[";
const CLEAR_SCREEN = `${ESCAPE}H${ESCAPE}2J`;
const COLUMNS = 80;
/** What the edge of an agent's box takes of a row. */
const EDGE = 3;
const border = "─".repeat(COLUMNS);
const FOOTER = "Gemini Helium · low";

/** AGY asks about a command of the chat's own. */
function asksCommand(command: string): string {
  return [
    "● Ran a command (ctrl+o to expand)",
    "",
    "Command",
    border,
    "",
    "Requesting permission for:",
    `   ${command}`,
    "",
    "Run this command?",
    "> 1. Yes, run command",
    "  2. Yes, and always allow in this conversation for commands that start with this",
    "  3. Yes, and always allow for commands that start with this (Persist to",
    "settings.json)",
    "  4. No, cancel",
    "",
    "  ↑/↓ navigate · tab amend · ctrl+g edit/expand command",
    `esc to cancel     ${FOOTER} · ⚑ 1 needs you · alt+[ agents`,
  ].join("\n");
}
/** AGY's editor with what is typed in it, under its notice and over its footer. */
function editorScreen(typed: string, notice: string, footer: string): string {
  return [`  ${notice}`, border, typed.split("\n").join("\r\n  "), border, footer].join("\r\n");
}
/** The panel AGY puts up once its quota is used up, over its editor. */
const QUOTA_PANEL = [
  "> say hi",
  "",
  "⚠ You've reached your quota limit. Resets 7:39 AM.",
  border,
  "Antigravity CLI  quota limit reached",
  "Quota limit reached  (Google AI)",
  "",
  "> Use AI credits",
  "  Use existing AI credits when plan quota runs out",
  "  Not now",
  "  Wait until quota resets 7:39 AM",
  "",
  "Keyboard: ↑/↓ navigate  enter select  esc close",
  "",
  `? for shortcuts   ${FOOTER}`,
].join("\n");
/** AGY asks about a tool of an MCP server, with more than one way to say no. */
function asksTool(tool: string): string {
  return [
    "MCP",
    border,
    "",
    tool,
    "",
    "Allow calling this tool?",
    "> 1. Yes, allow tool call",
    `  2. Yes, and always allow tool '${tool}' in this conversation`,
    `  3. Yes, and always allow tool '${tool}' (Persist to settings.json)`,
    "  4. No, deny tool call",
    `  5. No, and always deny tool '${tool}' in this conversation`,
    `  6. No, and always deny tool '${tool}' (Persist to settings.json)`,
    "",
    "  ↑/↓ navigate · tab amend",
    `esc to cancel     ${FOOTER}`,
  ].join("\n");
}
/** An agent the chat started asks about a command, over the chat's free editor. */
function agentAsks(agent: string, command: string, tool = "Bash"): string {
  return [
    ` ┃ self: ${agent} needs approval for ${tool}`,
    ` ┃ ${"─".repeat(COLUMNS - EDGE)}`,
    " ┃",
    ` ┃ ${command}`,
    " ┃",
    " ┃ ctrl+k approve · alt+j manage",
    border,
    ">",
    border,
    `  ● Agent(self: ${agent}) · Gemini Helium  Blocked · Bash · 4s`,
    border,
    `? for shortcuts     ${FOOTER} · 1 subagent · /agents · ⚑ 1 needs you · alt+[ a`,
  ].join("\n");
}
/** The page AGY opens for that agent, where the question has a no. AGY draws it first with no question on it. */
function agentPage(agent: string, command?: string): string {
  const inner = `  ${"─".repeat(COLUMNS - 2)}`;
  const top = [`  main › self: ${agent}`, "  ● running · Gemini Helium (Low) · 5s · 3 steps", inner];
  if (command === undefined) {
    return [...top, "  ↑/↓ scroll · pgup/pgdown page · esc back"].join("\n");
  }
  return [
    ...top,
    "  ⚠ Approval Required",
    "    > Bash",
    `      ${command}`,
    "",
    "      > 1. Yes, approve",
    "        2. No, deny",
    "",
    "  enter select · esc back",
  ].join("\n");
}

export { agentAsks, agentPage, asksCommand, asksTool, CLEAR_SCREEN, editorScreen, QUOTA_PANEL };
