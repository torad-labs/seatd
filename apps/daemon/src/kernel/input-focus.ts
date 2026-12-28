import type { InputBox } from "./input-box.ts";

/** Whether the frame says the keyboard is in another part of the program, though the box may be drawn. */
export function isInputUnfocused(frame: string, box: InputBox | undefined): boolean {
  const unfocused = box?.unfocused;
  if (unfocused === undefined) {
    return false;
  }
  unfocused.lastIndex = 0;
  return unfocused.test(frame);
}
