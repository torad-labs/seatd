import type { Fields } from "@seatd/program/reactions";

interface ChildResult {
  readonly status: "success" | "failure" | "incomplete" | "cancelled";
  readonly value?: Fields[string];
  readonly values?: Fields;
  readonly proofFields?: Fields;
  readonly reference?: string;
}

export type { ChildResult };
