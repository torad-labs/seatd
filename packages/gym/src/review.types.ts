import type { Binding, Controller, Fields, Port, Reducer, Shape } from "@seatd/program";

interface ReviewFinding {
  readonly evidence: string;
  readonly cause: string;
  readonly strongestOtherCause: string;
  readonly proposedChange: string;
  readonly predictedResult: string;
  readonly verdict: string;
  readonly isNoChange: boolean;
}

interface ReviewAuditInput {
  readonly triggerEvent: string;
  readonly triesPath: string;
  readonly logsPath: string;
  readonly dataPath: string;
  readonly mlflowUri: string;
  readonly historyPath: string;
  readonly contextSummary: string;
}

type ReviewFindingValidation =
  | {
      readonly isOk: true;
      readonly finding: ReviewFinding;
    }
  | {
      readonly isOk: false;
      readonly reason: string;
      readonly detail: string;
    };

interface ValidateReviewFindingOptions {
  readonly sealedPaths?: readonly string[] | undefined;
  readonly verdictOptions?: readonly string[] | undefined;
}

type RentalHostVerdict =
  | {
      readonly isAllowed: true;
    }
  | {
      readonly isAllowed: false;
      readonly reason: "rental-host-refused";
      readonly detail: string;
    };

interface RentalHostCheckOptions {
  readonly hostname?: string | undefined;
  readonly allowedHosts?: readonly string[] | undefined;
  readonly isMarkedRental?: boolean | undefined;
}

interface ReviewPromptOptions {
  readonly skillPath?: string | undefined;
  readonly cwd?: string | undefined;
  readonly extraInstructions?: string | undefined;
  readonly verdictOptions?: readonly string[] | undefined;
}

interface TrainingReviewOutcomes {
  readonly completed?: string | undefined;
  readonly skipped?: string | undefined;
}

interface TrainingReviewConfig {
  readonly cwd: string;
  readonly sealedPaths?: readonly string[] | undefined;
  readonly readOnlyFrom?: string | readonly string[] | undefined;
  readonly extraInstructions?: string | undefined;
  readonly verdictOptions?: readonly string[] | undefined;
  readonly runnerCmd?: readonly string[] | undefined;
  readonly skillPath?: string | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly maxTurns?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly allowedHosts?: readonly string[] | undefined;
  readonly outcomes?: TrainingReviewOutcomes | undefined;
}

interface TrainingReviewRulesOptions {
  readonly when: string | Port;
  readonly reads?: Partial<Record<keyof ReviewAuditInput, string>> | undefined;
  readonly defaults?: Partial<ReviewAuditInput> | undefined;
  readonly settledEvent?: string | undefined;
  readonly statePrefix?: string | undefined;
}

interface AuthoredController extends Controller {
  readonly ports?: Readonly<Record<string, Shape>>;
}

interface TrainingReviewRules {
  readonly initial: Fields;
  readonly reducers: readonly Reducer[];
  readonly rules: readonly AuthoredController[];
  readonly settledPort: Port<{
    readonly reviewStatus: string;
    readonly proposedChange: string;
    readonly predictedResult: string;
    readonly verdict: string;
    readonly isNoChange: boolean;
    readonly skipReason: string;
  }>;
}

interface TrainingReviewUnit {
  readonly id: string;
  readonly config: TrainingReviewConfig;
  readonly capability: Binding<{
    readonly audit: {
      readonly input: {
        readonly triggerEvent: "string";
        readonly triesPath: "string";
        readonly logsPath: "string";
        readonly dataPath: "string";
        readonly mlflowUri: "string";
        readonly historyPath: "string";
        readonly contextSummary: "string";
      };
      readonly outcomes: Readonly<
        Record<
          string,
          | {
              readonly status: "string";
              readonly evidence: "string";
              readonly cause: "string";
              readonly strongestOtherCause: "string";
              readonly proposedChange: "string";
              readonly predictedResult: "string";
              readonly verdict: "string";
              readonly isNoChange: "boolean";
            }
          | {
              readonly status: "string";
              readonly reason: "string";
              readonly detail: "string";
            }
        >
      >;
    };
  }>;
  readonly completedEvent: string;
  readonly skippedEvent: string;
  rules(options: TrainingReviewRulesOptions): TrainingReviewRules;
}

export type {
  AuthoredController,
  RentalHostCheckOptions,
  RentalHostVerdict,
  ReviewAuditInput,
  ReviewFinding,
  ReviewFindingValidation,
  ReviewPromptOptions,
  TrainingReviewConfig,
  TrainingReviewOutcomes,
  TrainingReviewRules,
  TrainingReviewRulesOptions,
  TrainingReviewUnit,
  ValidateReviewFindingOptions,
};
