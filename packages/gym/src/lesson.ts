import { compose, fragment } from "@seatd/workflow/fragments";
import {
  type CheckObjective,
  type CleanupIntent,
  type Controller,
  type Effect,
  type Fields,
  on,
  program,
  type Reducer,
  type Route,
  reduce,
  type Shape,
  type Source,
  spec,
} from "@seatd/workflow/program";
import type { LessonConfig, LessonPlan, WrapExerciseConfig } from "./gym.types.ts";
import { isPresent, validateExaminerRole, validateWorldRole } from "./roles.ts";

const MAX_REQUESTS = 64;
const closedShape: Shape = { evidence: "string", observationVersion: "string", end: "string" };
const observationShape: Shape = { epoch: "string", observationVersion: "string" };

function startWithCleanup(action: string, cleanup?: CleanupIntent): Controller {
  return on({ id: "begin", when: "program.started" }, ({ request }) => {
    if (cleanup !== undefined) {
      return request(action, { subject: "subject" }, { onExit: [cleanup] });
    }
    return request(action, { subject: "subject" });
  });
}

function failOn(when: string): Controller {
  return on({ id: `fail.${when}`, when }, ({ stop }) => stop("failure"));
}

const remember: Reducer = reduce({ id: "pin", when: "program.started" }, { subject: "subject" });
const finish = on({ id: "complete", when: "closed" }, ({ stop }) => stop("success"));

function stepController(when: "ready" | "advanced"): Controller {
  return on({ id: `act.${when}`, when }, ({ request }) =>
    request("step", { subject: "subject", epoch: "epoch", observationVersion: "observationVersion" }),
  );
}

function assertParticipantCannotSelfCertify(
  rules: readonly Controller[],
  proofEvent: string,
  sealedFields: readonly string[],
): void {
  const forbidden = new Set(sealedFields);
  for (const rule of rules) {
    const { intent } = rule;
    if (
      intent.kind === "stop" &&
      (intent.disposition === "success" || intent.disposition === "graduated") &&
      rule.when !== proofEvent
    ) {
      throw new Error(`Participant rule ${rule.id} cannot self-certify completion on ${rule.when}`);
    }
    if (intent.kind === "request") {
      for (const readKey of Object.values(intent.reads)) {
        if (forbidden.has(readKey)) {
          throw new Error(`Participant rule ${rule.id} cannot read sealed field: ${readKey}`);
        }
      }
    }
  }
}

function activeRoutesFor(effects: Record<string, Effect>, routes: readonly Route[]): Route[] {
  const active: Route[] = [];
  for (const route of routes) {
    if (Object.hasOwn(effects, route.action)) {
      const target = route.redirect ?? route.intercept;
      if (target !== undefined && !Object.hasOwn(effects, target)) {
        const sourceEffect = effects[route.action];
        if (sourceEffect !== undefined) {
          effects[target] = { input: sourceEffect.input, outcomes: sourceEffect.outcomes };
        }
      }
      active.push(route);
    }
  }
  return active;
}

function buildLessonBody(
  config: LessonConfig,
  resetAction: string,
  cleanup?: CleanupIntent,
): {
  readonly action: string;
  readonly limit: number;
  readonly initial: Fields;
  readonly reducers: readonly ReturnType<typeof reduce>[];
  readonly baseRules: readonly Controller[];
  readonly effects: Record<string, Effect>;
} {
  const { environment: env, trials: trialPlan, mode } = config;
  if (mode === "native") {
    return {
      action: "episode",
      limit: 1,
      initial: { subject: "" },
      reducers: [remember],
      baseRules: [startWithCleanup("episode", cleanup), finish, failOn("interrupted")],
      effects: {
        episode: {
          cap: env.world.id,
          input: { subject: "string" },
          outcomes: { closed: closedShape, interrupted: {} },
        },
      },
    };
  }
  return {
    action: resetAction,
    limit: trialPlan.maxSteps + 1,
    initial: { subject: "", epoch: "", observationVersion: "" },
    reducers: [
      remember,
      reduce({ id: "baseline", when: "ready" }, { epoch: "epoch", observationVersion: "observationVersion" }),
      reduce({ id: "update", when: "advanced" }, { observationVersion: "observationVersion" }),
    ],
    baseRules: [
      startWithCleanup(resetAction, cleanup),
      stepController("ready"),
      stepController("advanced"),
      finish,
      failOn("unclean"),
      failOn("interrupted"),
    ],
    effects: {
      [resetAction]: {
        cap: env.world.id,
        input: { subject: "string" },
        outcomes: { ready: observationShape, unclean: {} },
      },
      step: {
        cap: env.world.id,
        input: { subject: "string", ...observationShape },
        outcomes: { advanced: { observationVersion: "string" }, closed: closedShape, interrupted: {} },
      },
    },
  };
}

/** Compose a multi-role Gym lesson lowering directly to a unified ProgramPlan v2 Source + CheckObjective. */
function lesson(name: string, config: LessonConfig): LessonPlan {
  if (!isPresent(name)) {
    throw new Error("Lesson requires a non-empty name");
  }
  const { environment: env, trials: trialPlan, mode } = config;
  const resetAction = env.world.resetAction ?? "reset";
  let cleanup: CleanupIntent | undefined;
  if (env.world.cleanupAction !== undefined) {
    cleanup = { action: env.world.cleanupAction, cap: env.world.id, reads: { subject: "subject" } };
  }
  const extraRules = config.participantRules ?? [];
  assertParticipantCannotSelfCertify(extraRules, "closed", env.examiner.sealedFields);
  const body = buildLessonBody(config, resetAction, cleanup);
  const activeRoutes = activeRoutesFor(body.effects, env.routes);
  const contract = spec({ scope: name, limit: body.limit, proof: "closed", effects: body.effects });
  let duties:
    | readonly { readonly id: string; readonly action: string; readonly after: readonly string[] }[]
    | undefined;
  if (env.world.cleanupAction !== undefined) {
    duties = [{ id: "cleanup.world", action: env.world.cleanupAction, after: [] }];
  }
  const source = program({
    name,
    clusters: [env.cluster],
    specs: env.specs,
    scopes: [trialPlan.scope],
    initial: body.initial,
    reducers: body.reducers,
    rules: [...body.baseRules, ...extraRules],
  });
  const objective: CheckObjective = {
    action: body.action,
    timeoutMs: trialPlan.timeoutMs,
    endpoint: env.world.endpoint,
    caps: env.caps,
    clusters: [env.cluster],
    specs: env.specs,
    scopes: [trialPlan.scope],
    ...(duties !== undefined && { duties }),
    ...(activeRoutes.length > 0 && { routes: activeRoutes }),
    ...(env.participant.policy !== undefined && { policy: env.participant.policy }),
    contract,
  };
  return {
    mode,
    environment: env,
    source,
    objective,
    batch: {
      ...trialPlan.batch,
      maxActions: trialPlan.batch.slots.length * (body.limit + (duties?.length ?? 0)),
    },
    ...(config.capture !== undefined && { capture: config.capture }),
    labels: config.labels ?? [],
    views: config.views ?? [],
  };
}

/** Wrap an existing Seatd fragment as an exercise participant under a sealed examiner monitor. */
function wrapExercise(
  name: string,
  config: WrapExerciseConfig,
): { readonly source: Source; readonly objective: CheckObjective } {
  const worldCap = validateWorldRole(config.world);
  const routes = validateExaminerRole(config.examiner);
  const effects: Record<string, Effect> = { ...config.effects };
  const activeRoutes = activeRoutesFor(effects, routes);
  const wrapped = compose(name, [fragment(name, config.participant)]);
  const source: Source = {
    ...wrapped,
    caps: [worldCap],
    specs: [config.examiner.monitor],
  };
  const contract = spec({ scope: name, limit: MAX_REQUESTS, proof: config.proofEvent, effects });
  const objective: CheckObjective = {
    action: config.action,
    timeoutMs: config.timeoutMs,
    caps: [worldCap],
    specs: [config.examiner.monitor],
    ...(activeRoutes.length > 0 && { routes: activeRoutes }),
    contract,
  };
  return { source, objective };
}

export { activeRoutesFor, failOn, lesson, remember, wrapExercise };
