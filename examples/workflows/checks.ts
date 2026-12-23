import type { CallResult, Invocation } from "@seatd/workflow/plan";

// This example's channel is a JSON receipt file owned by the measuring service.
export async function readReceipt({ inputs: [channel] }: Invocation): Promise<CallResult> {
  if (typeof channel !== "string") {
    throw new Error("Missing receipt channel");
  }
  const receipt: unknown = await Bun.file(channel).json();
  const ok = receipt !== null && typeof receipt === "object" && "ok" in receipt && receipt.ok === true;
  return { outcome: "accepted", output: { ok } };
}

export function hasOpen({ inputs: [questions] }: Invocation): CallResult {
  if (!Array.isArray(questions)) {
    throw new Error("Expected an array of questions");
  }
  return { outcome: questions.length > 0 ? "open" : "none", output: {} };
}
