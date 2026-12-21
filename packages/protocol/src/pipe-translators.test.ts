import { expect, test } from "bun:test";
import type { AdapterCatalog } from "./pipe-interfaces.types.ts";
import {
  isTranslatorRequirements,
  isTranslatorStreamEvent,
  mergeTranslatorRequirements,
  negotiateTranslator,
} from "./pipe-translators.ts";
import type { TranslatorRequirements } from "./pipe-translators.types.ts";

const FULL_CATALOG: AdapterCatalog = {
  adapter: "claude-stream",
  revision: "1",
  interfaces: ["conversation@1", "prompt@1", "task@1", "usage@1"],
  facts: {
    turnOpened: { type: "object", required: ["turn", "opener"] },
    turnEnded: { type: "object", required: ["turn", "status"] },
  },
  actions: {
    input: { type: "object", required: ["text"] },
    interrupt: { type: "object", required: ["turn"] },
    permission: { type: "object", required: ["decision"] },
  },
  evidenceKinds: ["protocol"],
};

const DESKTOP_REQUIREMENTS: TranslatorRequirements = {
  translator: "desktop",
  requiredInterfaces: ["conversation@1"],
  optionalInterfaces: ["prompt@1", "task@1", "usage@1", "drain@1"],
  requiredActions: ["input"],
  optionalActions: ["interrupt", "permission", "set_model"],
};

const TIME_ONE = 100;
const TIME_TWO = 200;
const TIME_THREE = 300;
const SEQ_THREE = 3;

test("negotiateTranslator accepts matching required capabilities and reports missing optional ones as unavailable", () => {
  const verdict = negotiateTranslator(FULL_CATALOG, DESKTOP_REQUIREMENTS);
  expect(verdict).toEqual({
    ok: true,
    translator: "desktop",
    adapter: "claude-stream",
    revision: "1",
    available: {
      interfaces: ["conversation@1", "prompt@1", "task@1", "usage@1"],
      actions: ["input", "interrupt", "permission"],
    },
    unavailable: {
      interfaces: ["drain@1"],
      actions: ["set_model"],
    },
  });
});

test("negotiateTranslator refuses cleanly naming every missing required interface, version mismatch, and action", () => {
  const partialCatalog: AdapterCatalog = {
    adapter: "minimal-runner",
    revision: "2",
    interfaces: ["progress@1", "torad/conversation@2"],
    facts: { progress: { type: "object" } },
    actions: {},
    evidenceKinds: ["process"],
  };
  const strictRequirements: TranslatorRequirements = {
    translator: "editor",
    requiredInterfaces: ["conversation@1", "torad/conversation@1"],
    optionalInterfaces: ["usage@1"],
    requiredActions: ["input", "interrupt"],
    optionalActions: [],
  };
  const verdict = negotiateTranslator(partialCatalog, strictRequirements);
  expect(verdict.ok).toBe(false);
  expect(verdict).toMatchObject({
    ok: false,
    translator: "editor",
    adapter: "minimal-runner",
    revision: "2",
    missing: {
      interfaces: ["conversation@1", "torad/conversation@1"],
      actions: ["input", "interrupt"],
    },
  });
  let reason = "";
  if (!verdict.ok) {
    ({ reason } = verdict);
  }
  expect(reason).toContain("conversation@1");
  expect(reason).toContain("torad/conversation@1");
  expect(reason).toContain("input");
  expect(reason).toContain("interrupt");
});

test("negotiateTranslator refuses overlapping required and optional capabilities", () => {
  const overlapping: TranslatorRequirements = {
    translator: "bad",
    requiredInterfaces: ["conversation@1"],
    optionalInterfaces: ["conversation@1"],
    requiredActions: ["input"],
    optionalActions: [],
  };
  expect(isTranslatorRequirements(overlapping)).toBe(false);
  expect(negotiateTranslator(FULL_CATALOG, overlapping)).toMatchObject({
    ok: false,
    reason: "invalid translator requirements",
  });
});

test("negotiateTranslator refuses an invalid adapter catalog without throwing", () => {
  const broken: AdapterCatalog = {
    adapter: "",
    revision: "1",
    interfaces: [],
    facts: {},
    actions: {},
    evidenceKinds: [],
  };
  expect(negotiateTranslator(broken, DESKTOP_REQUIREMENTS)).toMatchObject({
    ok: false,
    reason: "invalid adapter catalog",
  });
});

test("mergeTranslatorRequirements promotes optional capabilities to required when an add-on requires them", () => {
  const addon: TranslatorRequirements = {
    translator: "agy-workflow",
    requiredInterfaces: ["task@1", "agy/workflow@1"],
    optionalInterfaces: ["drain@1"],
    requiredActions: ["stop_task"],
    optionalActions: ["interrupt"],
  };
  expect(mergeTranslatorRequirements(DESKTOP_REQUIREMENTS, addon)).toEqual({
    translator: "desktop+agy-workflow",
    requiredInterfaces: ["conversation@1", "task@1", "agy/workflow@1"],
    optionalInterfaces: ["prompt@1", "usage@1", "drain@1"],
    requiredActions: ["input", "stop_task"],
    optionalActions: ["interrupt", "permission", "set_model"],
  });
});

test("isTranslatorStreamEvent validates stream event kinds and rejects malformed envelopes", () => {
  expect(
    isTranslatorStreamEvent({
      kind: "output",
      child: 1,
      seq: 1,
      at: TIME_ONE,
      descriptor: "stdout",
      text: "hello\n",
    }),
  ).toBe(true);
  expect(
    isTranslatorStreamEvent({
      kind: "closed",
      child: 1,
      seq: 2,
      at: TIME_TWO,
      isComplete: true,
    }),
  ).toBe(true);
  expect(
    isTranslatorStreamEvent({
      kind: "catalog",
      child: 1,
      seq: SEQ_THREE,
      at: TIME_THREE,
      catalog: FULL_CATALOG,
    }),
  ).toBe(true);
  expect(isTranslatorStreamEvent({ kind: "unknown", child: 1, seq: 1, at: 1 })).toBe(false);
  expect(
    isTranslatorStreamEvent({
      kind: "output",
      child: -1,
      seq: 1,
      at: 1,
      descriptor: "stdout",
      text: "",
    }),
  ).toBe(false);
});
