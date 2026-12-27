import { frame } from "./_screen-state.ts";

/** Synthetic truncations of owned captures, not additional alleged actual CLI recordings. */
const ACTIVE_STARTS = [
  ["working", "• Working"],
  ["question", "  Question"],
  ["approval", "  Would"],
  ["menu", "  Select"],
] as const;
const DIALOG_DETAIL =
  /^[ \t]*(?:(?:Environment|Reason):|\$ |(?:›[ \t]*)?\d+\. |tab to add notes|Press enter|enter select|↓)/u;

function partialFrame(prefix: string, composer: string): string {
  return `${prefix}\n[partial redraw]\n[another incomplete row]\n\n${composer}`;
}

function headerFragments(header: string): string[] {
  const indent = header.length - header.trimStart().length;
  const word = header.trimStart().split(" ")[0] ?? "";
  return Array.from({ length: word.length }, (_, index) => header.slice(0, indent + index + 1));
}

export async function partialUiFrames(composer: string): Promise<readonly string[]> {
  const frames: string[] = [];
  for (const [name, start] of ACTIVE_STARTS) {
    const rows = (await frame(name, "txt")).trimEnd().split("\n");
    const at = rows.findIndex((row) => row.startsWith(start));
    if (at < 0) {
      throw new Error(`owned ${name} capture has no active UI header`);
    }
    const active = rows.slice(at);
    const header = active[0] ?? "";
    for (const fragment of headerFragments(header)) {
      frames.push(partialFrame(fragment, composer));
    }
    // Cut at every row boundary after the header, never just the reviewer's chosen boundary.
    for (let end = 1; end < active.length; end += 1) {
      frames.push(partialFrame(active.slice(0, end).join("\n"), composer));
    }
    // Lost headers do not make remaining option/confirmation fragments evidence of rest.
    for (const row of active.filter((candidate) => DIALOG_DETAIL.test(candidate))) {
      frames.push(partialFrame(row, composer));
    }
  }
  return frames;
}
