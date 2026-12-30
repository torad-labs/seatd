const FIRST_PRINTABLE = 32;
const DELETE_KEY = 127;
function safePaste(text: string): boolean {
  if (!text || text.startsWith("/") || text !== text.trim()) {
    return false;
  }
  for (const character of text) {
    const code = character.charCodeAt(0);
    if ((code < FIRST_PRINTABLE && character !== "\n") || code === DELETE_KEY) {
      return false;
    }
  }
  return true;
}
function acceptable(text: string): boolean {
  return safePaste(text) && !text.includes("\n");
}

export { acceptable, safePaste };
