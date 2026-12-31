import type { Binding, Controller, Expr, Fields, Port, Reducer, Shape } from "@seatd/program";
import type {
  REVIEW_AUDIT_INPUT_SHAPE,
  REVIEW_COMPLETED_SHAPE,
  REVIEW_SKIPPED_SHAPE,
} from "./review-shapes.policy.ts";

type ReviewPathInput = string | Expr;
type ReviewPathListInput = string | Expr | readonly (string | Expr)[];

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
  readonly cwd?: string | undefined;
  readonly sealedPaths?: string | readonly string[] | undefined;
  readonly readOnlyFrom?: string | readonly string[] | undefined;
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
  readonly cwd?: ReviewPathInput | undefined;
  readonly sealedPaths?: ReviewPathListInput | undefined;
  readonly readOnlyFrom?: ReviewPathListInput | undefined;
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
  readonly cwd?: ReviewPathInput | undefined;
  readonly sealedPaths?: ReviewPathListInput | undefined;
  readonly readOnlyFrom?: ReviewPathListInput | undefined;
  readonly reads?: Partial<Record<keyof ReviewAuditInput, string>> | undefined;
  readonly payload?: Partial<Record<keyof ReviewAuditInput, Expr>> | undefined;
  readonly defaults?: Partial<ReviewAuditInput> | undefined;
}

interface AuthoredController extends Controller {
  readonly ports?: Readonly<Record<string, Shape>>;
}

interface ReviewSettled {
  readonly reviewStatus: string;
  readonly proposedChange: string;
  readonly predictedResult: string;
  readonly verdict: string;
  readonly isNoChange: boolean;
  readonly skipReason: string;
}

interface TrainingReviewRules {
  readonly initial: Fields;
  readonly reducers: readonly Reducer[];
  readonly rules: readonly AuthoredController[];
  readonly settledPort: Port<ReviewSettled>;
}

interface TrainingReviewUnit {
  readonly id: string;
  readonly config: TrainingReviewConfig;
  readonly capability: Binding<{
    readonly audit: {
      readonly input: typeof REVIEW_AUDIT_INPUT_SHAPE;
      readonly outcomes: Readonly<
        Record<string, typeof REVIEW_COMPLETED_SHAPE | typeof REVIEW_SKIPPED_SHAPE>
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
  ReviewPathInput,
  ReviewPathListInput,
  ReviewPromptOptions,
  ReviewSettled,
  TrainingReviewConfig,
  TrainingReviewOutcomes,
  TrainingReviewRules,
  TrainingReviewRulesOptions,
  TrainingReviewUnit,
  ValidateReviewFindingOptions,
};
