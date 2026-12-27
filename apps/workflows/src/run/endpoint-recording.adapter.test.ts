import { expect, test } from "bun:test";
import {
  action,
  applied,
  args,
  catalog,
  endpoint,
  envelope,
  fact,
  launch,
  receipt,
  recording,
  request,
  transport,
} from "./_recording.ts";
import { catalogOf } from "./endpoint-catalog.policy.ts";
import { Recording } from "./endpoint-recording.adapter.ts";

test("requires the pinned catalog, including the application and request envelopes", () => {
  expect(() => catalogOf(endpoint, { ...catalog, adapter: "other" })).toThrow("catalog");
  expect(() => catalogOf(endpoint, { ...catalog, revision: "v2" })).toThrow("catalog");
  expect(() => catalogOf(endpoint, { ...catalog, facts: {} })).toThrow("catalog");
  const actions = { index: { type: "object" } };
  expect(() => catalogOf(endpoint, { ...catalog, actions })).toThrow("catalog");
});

test("neither delivery nor application alone proves an action; duplicate evidence agrees", () => {
  const journal = recording();
  expect(journal.evidence.confirmed(transport)).toBeUndefined();
  journal.observe(fact);
  expect(journal.evidence.confirmed({ ...transport, outcome: "accepted" })).toBeUndefined();
  expect(journal.evidence.confirmed(transport)).toEqual(receipt);
  journal.observe({ ...fact, seq: 5 });
  const payload = { id: args.id, receipt: { ...receipt, outcome: "other" } };
  expect(() => journal.observe({ ...fact, seq: 6, payload })).toThrow("Conflicting");
});

test("a repeated action or a frame after closure breaks the recording", () => {
  expect(() => recording().observe({ ...action, seq: 4 })).toThrow("Conflicting endpoint action");
  const journal = recording();
  journal.observe({ ...envelope, seq: 4, kind: "closed", code: 0, isSealed: true });
  expect(() => journal.observe({ ...fact, seq: 5 })).toThrow("Discontinuous");
});

test("stale and inferred facts cannot answer the operation", () => {
  expect(() => recording().observe({ ...fact, source: "other" })).toThrow("Discontinuous");
  expect(() => recording().observe({ ...fact, generation: 2 })).toThrow("generation");
  expect(() => recording().observe({ ...fact, catalogRev: 2 })).toThrow("catalog");
  expect(() => recording().observe({ ...fact, evidence: "inferred" })).toThrow("Conflicting");
  const stale = { ...request, fingerprint: "changed" };
  const payload = { id: args.id, receipt: { ...receipt, request: stale } };
  expect(() => recording().observe({ ...fact, payload })).toThrow("Conflicting");
  expect(() => recording().evidence.confirmed({ ...transport, sender: "other" })).toThrow("transport");
});

test("the pre-write fence is not an application or a final refusal", () => {
  const journal = new Recording(launch, { frame: catalogOf(endpoint, catalog), offset: 0 }, request);
  journal.observe(action);
  journal.observe({ ...applied, status: "uncertain" });
  expect(journal.evidence.confirmed({ ...transport, outcome: "uncertain" })).toBeUndefined();
  journal.observe(fact);
  expect(journal.evidence.confirmed(transport)).toBeUndefined();
  journal.observe({ ...applied, seq: 5 });
  expect(journal.evidence.confirmed(transport)).toEqual(receipt);
});
