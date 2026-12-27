import type { RecordedProtocolLine } from "@seatd/protocol/pipe-recording";
import {
  cliFrameKeyOf,
  compareVersions,
  isRecord,
  type ProtocolContract,
  recordField,
  stringField,
} from "./pipe-protocol-corpus.policy.ts";

/*
 * Pure contract validator for recorded Desktop Code <-> CLI protocol corpora (docs/architecture.md section 7):
 * checks 1:1 request/response pairing in both directions, flags unmapped frame types or control subtypes,
 * and warns when `claude_code_version` advances past the checked-in contract baseline.
 */

interface CorpusConformanceReport {
  readonly missingAppResponses: readonly string[];
  readonly missingCliResponses: readonly string[];
  readonly unknownAppSubtypes: readonly string[];
  readonly unknownCliFrames: readonly string[];
  readonly unknownCliSubtypes: readonly string[];
  readonly seenAppSubtypes: readonly string[];
  readonly seenCliFrames: readonly string[];
  readonly seenCliSubtypes: readonly string[];
  readonly versionWarnings: readonly string[];
}

interface CheckSets {
  readonly contract: ProtocolContract;
  readonly allowedApp: ReadonlySet<string>;
  readonly allowedCliFrames: ReadonlySet<string>;
  readonly allowedCliSubtypes: ReadonlySet<string>;
  readonly pendingApp: Map<string, string>;
  readonly pendingCli: Map<string, string>;
  readonly seenAppSubtypes: Set<string>;
  readonly seenCliFrames: Set<string>;
  readonly seenCliSubtypes: Set<string>;
  readonly unknownAppSubtypes: Set<string>;
  readonly unknownCliFrames: Set<string>;
  readonly unknownCliSubtypes: Set<string>;
  readonly versionWarnings: Set<string>;
}

function cliVersionInFrame(frame: Readonly<Record<string, unknown>>): string | undefined {
  return (
    stringField(frame, "claude_code_version") ??
    stringField(recordField(recordField(frame, "response"), "response"), "claude_code_version")
  );
}

function recordAppFrame(frame: Readonly<Record<string, unknown>>, sets: CheckSets): void {
  const type = stringField(frame, "type");
  if (type === "control_request") {
    const requestId = stringField(frame, "request_id");
    const subtype = stringField(recordField(frame, "request"), "subtype");
    if (requestId !== undefined && subtype !== undefined) {
      sets.pendingApp.set(requestId, subtype);
      sets.seenAppSubtypes.add(subtype);
      if (!sets.allowedApp.has(subtype)) {
        sets.unknownAppSubtypes.add(subtype);
      }
    }
  } else if (type === "control_response") {
    const requestId = stringField(recordField(frame, "response"), "request_id");
    if (requestId !== undefined) {
      sets.pendingCli.delete(requestId);
    }
  }
}

function recordCliControl(frame: Readonly<Record<string, unknown>>, sets: CheckSets): void {
  const type = stringField(frame, "type");
  if (type === "control_response") {
    const requestId = stringField(recordField(frame, "response"), "request_id");
    if (requestId !== undefined) {
      sets.pendingApp.delete(requestId);
    }
  } else if (type === "control_cancel_request") {
    const requestId = stringField(frame, "request_id");
    if (requestId !== undefined) {
      sets.pendingCli.delete(requestId);
    }
  } else if (type === "control_request") {
    const requestId = stringField(frame, "request_id");
    const subtype = stringField(recordField(frame, "request"), "subtype");
    if (requestId !== undefined && subtype !== undefined) {
      sets.pendingCli.set(requestId, subtype);
      sets.seenCliSubtypes.add(subtype);
      if (!sets.allowedCliSubtypes.has(subtype)) {
        sets.unknownCliSubtypes.add(subtype);
      }
    }
  }
}

function recordCliFrame(frame: Readonly<Record<string, unknown>>, sets: CheckSets): void {
  const key = cliFrameKeyOf(frame);
  if (key !== undefined) {
    sets.seenCliFrames.add(key);
    if (!sets.allowedCliFrames.has(key)) {
      sets.unknownCliFrames.add(key);
    }
  }
  const version = cliVersionInFrame(frame);
  if (version !== undefined && compareVersions(version, sets.contract.cliVersion) > 0) {
    sets.versionWarnings.add(
      `CLI version ${version} is newer than contract baseline ${sets.contract.cliVersion}`,
    );
  }
  recordCliControl(frame, sets);
}

/** Validates a recorded corpus against the protocol contract map and request/response pairing rules. */
function checkCorpusContract(
  records: readonly RecordedProtocolLine[],
  contract: ProtocolContract,
): CorpusConformanceReport {
  const sets: CheckSets = {
    contract,
    allowedApp: new Set(contract.appToCliControlRequests),
    allowedCliFrames: new Set(contract.cliToAppFrames),
    allowedCliSubtypes: new Set(contract.cliToAppControlRequests),
    pendingApp: new Map(),
    pendingCli: new Map(),
    seenAppSubtypes: new Set(),
    seenCliFrames: new Set(),
    seenCliSubtypes: new Set(),
    unknownAppSubtypes: new Set(),
    unknownCliFrames: new Set(),
    unknownCliSubtypes: new Set(),
    versionWarnings: new Set(),
  };
  for (const entry of records) {
    if (isRecord(entry.frame)) {
      if (entry.dir === "app->cli") {
        recordAppFrame(entry.frame, sets);
      } else {
        recordCliFrame(entry.frame, sets);
      }
    }
  }
  return {
    missingAppResponses: [...sets.pendingApp.entries()].map(([id, subtype]) => `${id}:${subtype}`),
    missingCliResponses: [...sets.pendingCli.entries()].map(([id, subtype]) => `${id}:${subtype}`),
    unknownAppSubtypes: [...sets.unknownAppSubtypes],
    unknownCliFrames: [...sets.unknownCliFrames],
    unknownCliSubtypes: [...sets.unknownCliSubtypes],
    seenAppSubtypes: [...sets.seenAppSubtypes],
    seenCliFrames: [...sets.seenCliFrames],
    seenCliSubtypes: [...sets.seenCliSubtypes],
    versionWarnings: [...sets.versionWarnings],
  };
}

export type { CorpusConformanceReport };
export { checkCorpusContract };
