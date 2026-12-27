import { on, program, reduce, spec } from "@seatd/program/program";
import type {
  CaptureClass,
  CaptureSpec,
  LabelRule,
  PrepareConfig,
  PreparePlan,
  TrialsConfig,
  TrialsPlan,
  ViewSpec,
} from "./gym.types.ts";
import { isPositive, isPresent, slotsFor } from "./roles.ts";

const DEFAULT_RETENTION = 128;

/** Build a preparation-only lesson (no participant answers, scores or model updates). */
function prepare(name: string, config: PrepareConfig): PreparePlan {
  if (!(isPresent(name) && isPresent(config.source) && isPresent(config.split) && isPresent(config.seed))) {
    throw new Error("Prepare requires non-empty name, source, split and seed");
  }
  if (!isPositive(config.timeoutMs)) {
    throw new Error("Prepare requires positive timeoutMs");
  }
  if (config.generator !== undefined) {
    return generated(name, config, config.generator);
  }
  const source = program({
    name,
    initial: { source: config.source, split: config.split, seed: config.seed, manifest: "" },
    reducers: [reduce({ id: "recordManifest", when: "audited" }, { manifest: "manifest" })],
    rules: [
      on({ id: "prepareStart", when: "program.started" }, ({ request }) =>
        request("prepare", { source: "source", split: "split", seed: "seed" }),
      ),
      on({ id: "prepareAudited", when: "audited" }, ({ stop }) => stop("success")),
      on({ id: "fail.rejected", when: "rejected" }, ({ stop }) => stop("failure")),
    ],
  });
  const contract = spec({
    scope: name,
    limit: 1,
    proof: "audited",
    effects: {
      prepare: {
        input: { source: "string", split: "string", seed: "string" },
        outcomes: { audited: { manifest: "string" }, rejected: {} },
      },
    },
  });
  return {
    source,
    objective: { action: "prepare", timeoutMs: config.timeoutMs, endpoint: config.endpoint, contract },
  };
}

function generated(name: string, config: PrepareConfig, generator: string): PreparePlan {
  if (!isPresent(generator)) {
    throw new Error("Missing preparation generator");
  }
  const source = program({
    name,
    initial: {
      source: config.source,
      split: config.split,
      seed: config.seed,
      generator,
      digest: "",
      manifest: "",
    },
    reducers: [
      reduce({ id: "pinInput", when: "sealed" }, { digest: "digest" }),
      reduce({ id: "pinAudit", when: "audited" }, { manifest: "manifest" }),
    ],
    rules: [
      on({ id: "resolve", when: "program.started" }, ({ request }) =>
        request("generate", { source: "source", split: "split", seed: "seed", generator: "generator" }),
      ),
      on({ id: "audit", when: "sealed" }, ({ request }) =>
        request("audit", { digest: "digest", split: "split" }),
      ),
      on({ id: "publish", when: "audited" }, ({ request }) =>
        request("publish", { digest: "digest", manifest: "manifest" }),
      ),
      on({ id: "complete", when: "published" }, ({ stop }) => stop("success")),
      ...["invalid", "rejected", "unpublished"].map((when) =>
        on({ id: `fail.${when}`, when }, ({ stop }) => stop("failure")),
      ),
    ],
  });
  const contract = spec({
    scope: name,
    limit: 3,
    proof: "published",
    effects: {
      generate: {
        input: { source: "string", split: "string", seed: "string", generator: "string" },
        outcomes: { sealed: { digest: "string" }, invalid: {} },
      },
      audit: {
        input: { digest: "string", split: "string" },
        outcomes: { audited: { manifest: "string" }, rejected: {} },
      },
      publish: {
        input: { digest: "string", manifest: "string" },
        outcomes: { published: {}, unpublished: {} },
      },
    },
  });
  return {
    source,
    objective: { action: "generate", timeoutMs: config.timeoutMs, endpoint: config.endpoint, contract },
  };
}

/** Declare an ordered multi-slot trial worklist executed by the batch scheduler. */
function trials(name: string, config: TrialsConfig): TrialsPlan {
  const repeats = config.repeats ?? 1;
  const bounds = [config.concurrency, config.maxSteps, config.timeoutMs, config.trials.length, repeats];
  if (!(isPresent(name) && bounds.every(isPositive))) {
    throw new Error("Trials require non-empty name, trials and positive bounds");
  }
  const replacements = config.replacements ?? 0;
  if (!Number.isSafeInteger(replacements) || replacements < 0) {
    throw new Error("Expected a nonnegative replacement allowance");
  }
  const maxActions = config.trials.length * repeats * (config.maxSteps + 1);
  if (!Number.isSafeInteger(maxActions)) {
    throw new Error("Trial action budget overflow");
  }
  const slots = slotsFor(name, config.trials, config.maxSteps, repeats);
  return {
    name,
    replacements,
    batch: { version: 1, capacity: config.concurrency, slots, maxActions },
    maxSteps: config.maxSteps,
    timeoutMs: config.timeoutMs,
  };
}

/** Declare Layer-2 signal/label rules (pure data compatible with @seatd/signals). */
function labels(rules: readonly LabelRule[]): readonly LabelRule[] {
  const seen = new Set<string>();
  return rules.map((rule) => {
    if ("on" in rule) {
      if (!(isPresent(rule.on) && isPresent(rule.label)) || seen.has(rule.label)) {
        throw new Error("Invalid or duplicate signal profile");
      }
      seen.add(rule.label);
      return rule;
    }
    if (!(isPresent(rule.id) && isPresent(rule.action) && isPresent(rule.field) && isPresent(rule.units))) {
      throw new Error(`Invalid label rule: ${rule.id}`);
    }
    if (seen.has(rule.id) || rule.values.length === 0) {
      throw new Error(`Duplicate or empty label rule: ${rule.id}`);
    }
    seen.add(rule.id);
    return rule;
  });
}

/** Declare allowed evidence capture classes and retention (separate from training consent). */
function capture(classes: readonly CaptureClass[], options?: { readonly retention?: number }): CaptureSpec {
  const unique = [...new Set(classes)];
  const retention = options?.retention ?? DEFAULT_RETENTION;
  if (unique.length === 0 || !isPositive(retention)) {
    throw new Error("Capture requires at least one evidence class and positive retention");
  }
  return { classes: unique, retention };
}

/** Declare a reproducible Layer-2 dataset/credit view backed by @seatd/signals tap deltas. */
function view(
  name: string,
  config: {
    readonly purpose: ViewSpec["purpose"];
    readonly subscriber: string;
    readonly fields: readonly string[];
    readonly rules: readonly LabelRule[];
    readonly capture: CaptureSpec;
    readonly isRequired?: true;
  },
): ViewSpec {
  if (!(isPresent(name) && isPresent(config.subscriber)) || config.fields.length === 0) {
    throw new Error(`Invalid view specification: ${name}`);
  }
  return {
    name,
    purpose: config.purpose,
    subscriber: config.subscriber,
    fields: [...config.fields],
    retention: config.capture.retention,
    rules: labels(config.rules),
    capture: config.capture,
    ...(config.isRequired !== undefined && { isRequired: config.isRequired }),
  };
}

export { capture, labels, prepare, trials, view };
