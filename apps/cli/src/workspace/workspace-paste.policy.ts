const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";

/** Within an open paste, even the first end-marker byte remains provisional. */
function shouldRetainWorkspaceEscape(text: string, isPasting: boolean): boolean {
  return (
    text.startsWith("\u001b[<") ||
    ((text.length > 1 || isPasting) &&
      [PASTE_START, PASTE_END].some((marker) => marker.length > text.length && marker.startsWith(text)))
  );
}

export { PASTE_END, PASTE_START, shouldRetainWorkspaceEscape };
