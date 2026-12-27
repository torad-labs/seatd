import { expr } from "@seatd/program/expr";
import type { Expr, Fields } from "@seatd/program/program";
import { bindRule, outcome, type Rule } from "./binding.ts";
import {
  addReducers,
  countStep,
  currentObservation,
  defaultRules,
  type EpisodePorts,
  type EpisodeState,
  fence,
  guard,
  terminalFence,
  type WorldEpisode,
} from "./episode-rules.ts";

interface Controls {
  actions: Rule[];
  initial: Fields;
}

function repeatAction(loop: string, ports: EpisodePorts, state: EpisodeState, remaining: Expr): Rule {
  const choose = ports.rules.find((rule) => rule.when === state.ready.name);
  if (!choose) {
    throw new Error("Missing observation handler");
  }
  return guard(
    { ...choose, id: loop, when: loop },
    currentObservation(state, remaining, true),
    ports.incomplete,
    "Stale observation",
  );
}

function guardedActions(
  name: string,
  config: WorldEpisode,
  ports: EpisodePorts,
  state: EpisodeState,
): Rule[] {
  const { world, limits } = config;
  const { input, incomplete, rules } = ports;
  const { epoch, turns, ready, advanced, valid } = state;
  const fresh = expr.and(
    expr.gt(expr.len(expr.event("epoch")), expr.lit(0)),
    expr.gt(expr.len(expr.event("observationVersion")), expr.lit(0)),
  );
  const stepValid = expr.and(fresh, expr.eq(expr.state(epoch), expr.event("epoch")));
  const remaining = expr.lt(expr.state(turns), expr.lit(limits.turns));
  const current = currentObservation(state, remaining);
  const actions = rules.map((rule) => {
    const resets = countStep(rule.intent, `${world.id}.reset`);
    const applies = countStep(rule.intent, `${world.id}.apply`);
    if (rule.when === input.name) {
      return guard(rule, expr.eq(expr.state(epoch), expr.lit("")), incomplete, "Repeated reset");
    }
    if (resets) {
      throw new Error("Reset must open a fresh episode");
    }
    if (rule.when === ready.name) {
      const reset = guard(rule, expr.and(fresh, expr.state(valid)), incomplete, "Unverified reset");
      return guard(
        reset,
        expr.eq(expr.event("goalAlreadyMet"), expr.lit(false)),
        incomplete,
        "Ineligible baseline",
      );
    }
    if (rule.when === advanced.name) {
      const within = expr.or(
        remaining,
        expr.and(
          expr.eq(expr.event("terminal"), expr.lit(true)),
          expr.lte(expr.state(turns), expr.lit(limits.turns)),
        ),
      );
      let step = rule;
      if (applies) {
        step = terminalFence(rule, `${world.id}.apply`, incomplete);
      }
      const bounded = guard(step, within, incomplete, "truncated");
      return guard(bounded, expr.and(stepValid, expr.state(valid)), incomplete, "Stale observation");
    }
    if (applies) {
      return guard(rule, current, incomplete, "Stale observation");
    }
    return rule;
  });
  if (rules.some((rule) => rule.emits?.includes(ready.name))) {
    actions.push(repeatAction(`${name}.observe`, ports, state, remaining));
  }
  return actions;
}

function fencePrefix(name: string, config: WorldEpisode, ports: EpisodePorts): string {
  const occupied = new Set([
    ...Object.keys(config.initial ?? {}),
    ...ports.reducers.map(({ id }) => id),
    ...ports.rules.map(({ id }) => id),
  ]);
  const keys = ["epoch", "revision", "revisions", "pages", "turns", "valid", "ended", "baseline", "advance"];
  const isOccupied = (candidate: string): boolean => keys.some((key) => occupied.has(`${candidate}.${key}`));
  let prefix = name;
  let suffix = 0;
  while (isOccupied(prefix)) {
    suffix += 1;
    prefix = `${name}.world${suffix}`;
  }
  return prefix;
}

function interactive(name: string, config: WorldEpisode, ports: EpisodePorts): Controls {
  const { world } = config;
  const { reset, apply, reducers } = ports;
  const ready = outcome(reset);
  const advanced = outcome(apply);
  if (advanced.schema.terminal !== "boolean") {
    throw new Error("An applied step must report natural termination");
  }
  if (ready.schema.goalAlreadyMet !== "boolean") {
    throw new Error("Reset must attest goalAlreadyMet");
  }
  fence(ready.schema);
  fence(apply.input);
  fence(advanced.schema);
  const prefix = fencePrefix(name, config, ports);
  const epoch = `${prefix}.epoch`;
  const revision = `${prefix}.revision`;
  const revisions = `${prefix}.revisions`;
  const pages = `${prefix}.pages`;
  const turns = `${prefix}.turns`;
  const valid = `${prefix}.valid`;
  const ended = `${prefix}.ended`;
  const state: EpisodeState = { epoch, revision, revisions, pages, turns, ready, advanced, valid, ended };
  const initial = {
    [epoch]: "",
    [revision]: "",
    [revisions]: [],
    [pages]: [],
    [turns]: 0,
    [valid]: false,
    [ended]: false,
  };
  for (const reducer of reducers) {
    if (Object.keys({ ...reducer.patch, ...reducer.compute }).some((key) => Object.hasOwn(initial, key))) {
      throw new Error("Episode fence state belongs to the world");
    }
  }
  defaultRules(name, config, ports, state);
  const actions = guardedActions(name, config, ports, state);
  const loop = `${name}.observe`;
  addReducers(prefix, state, reducers);
  const fenced = actions.map((rule) => {
    const scoped = bindRule(rule, {
      allowed: ports.allowed,
      locals: new Map([[ready.name, loop]]),
      routes: [],
      sealed: new Set(),
      fence: {
        advanced: advanced.name,
        action: `${world.id}.apply`,
        epoch: expr.state(epoch),
        observationVersion: expr.state(revision),
      },
    });
    return { ...scoped, when: rule.when };
  });
  return { actions: fenced, initial };
}

export { interactive };
