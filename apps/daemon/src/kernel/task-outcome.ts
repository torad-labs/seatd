/** What became of the work a seat was given. */
export type TaskOutcome =
  | { readonly kind: "completion" | "intervention" }
  | { readonly kind: "retry"; readonly attempt: number }
  | {
      readonly kind: "verifier";
      readonly result: "pass" | "fail";
      readonly checkExitCode?: number;
      readonly checkCommit?: string;
      readonly checkDigest?: string;
      readonly checkKey?: string;
    }
  | {
      readonly kind: "budget_exceeded";
      readonly tokens: number;
      readonly budgetTokens: number;
      readonly budgetKey: string;
    };
