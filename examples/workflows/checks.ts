import { port } from "@seatd/program";

export const receipt = {
  input: { channel: "string" },
  outcomes: { "receipt.checked": { ok: "boolean" } },
} as const;

export const checked = port<{ ok: boolean }>("receipt.checked", receipt.outcomes["receipt.checked"]);
