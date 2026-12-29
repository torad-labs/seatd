import { type ProcessStart, parseProcessStart } from "./process-start.ts";

/** The ProcessStart a test writes as these digits. */
export function startOf(text: string): ProcessStart {
  const start = parseProcessStart(text);
  if (start === undefined) {
    throw new Error(`${text} is no start`);
  }
  return start;
}
