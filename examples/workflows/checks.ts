import { cap, type ServiceCapability } from "@seatd/workflow/capabilities";

// Shared checker capability for verifying measurement receipts and open-question triage.
export const receiptChecker: ServiceCapability = cap.service("receipt-checker", {
  mode: "shared-service",
  revision: "1",
  capacity: 2,
  queue: 8,
  actions: ["receipt", "questions"],
});

export async function readReceipt(channel: string): Promise<{ readonly ok: boolean }> {
  const receipt: unknown = await Bun.file(channel).json();
  const ok = receipt !== null && typeof receipt === "object" && "ok" in receipt && receipt.ok === true;
  return { ok };
}

export function hasOpen(questions: readonly unknown[]): "open" | "none" {
  return questions.length > 0 ? "open" : "none";
}
