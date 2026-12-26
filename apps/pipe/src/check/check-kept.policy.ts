import {
  arrayField,
  isJsonRecord,
  numberField,
  parseJsonRecordLine,
  recordField,
  stringField,
} from "../acp/acp-json.policy.ts";
import type { JsonRecord, JsonValue } from "../acp/acp-json.types.ts";
import { SCENARIO_NAMES } from "./check-data.policy.ts";
import type { ScenarioRun, SentChange, Trouble } from "./check-result.types.ts";
import type { Observation, ObservationSource, SentMessage, SentRequest } from "./check-timeline.types.ts";

/*
 * What a kept run holds beside its timeline so its questions can be answered again without the agent: the harness
 * and every scenario run, as `runs.json`. A changed bound or rule is judged against a kept run by
 * `seatd-pipe --check --answer DIR`. A part that cannot be read is left out, never guessed at.
 */

const KEPT_RUNS_FILE = "runs.json";
const KEPT_TIMELINE_FILE = "timeline.jsonl";
const SOURCES: readonly ObservationSource[] = [
  "desktopIn",
  "desktopOut",
  "toAgent",
  "fromAgent",
  "transcript",
  "driver",
  "processes",
];

const TROUBLE_VERDICTS: readonly Trouble["verdict"][] = ["failed", "unanswered"];

interface KeptRuns {
  readonly harness: string;
  readonly runs: readonly ScenarioRun[];
}

function messageJson(message: SentMessage | undefined): JsonValue {
  if (message === undefined) {
    return null;
  }
  return { ...message };
}

function requestJson(request: SentRequest | undefined): JsonValue {
  if (request === undefined) {
    return null;
  }
  return { ...request };
}

function changeJson(change: SentChange | undefined): JsonValue {
  if (change === undefined) {
    return null;
  }
  return {
    model: change.model,
    effort: change.effort ?? null,
    modelRequest: requestJson(change.modelRequest),
    effortRequest: requestJson(change.effortRequest),
  };
}

function troubleJson(trouble: Trouble | undefined): JsonValue {
  if (trouble === undefined) {
    return null;
  }
  return { ...trouble };
}

function keptRunsText(kept: KeptRuns): string {
  const runs = kept.runs.map(
    (run): JsonRecord => ({
      name: run.name,
      first: messageJson(run.first),
      steered: messageJson(run.steered),
      later: messageJson(run.later),
      sendNow: requestJson(run.sendNow),
      change: changeJson(run.change),
      stopTask: requestJson(run.stopTask),
      anchorAt: run.anchorAt ?? null,
      endAt: run.endAt,
      stopped: run.stopped ?? null,
      notApplicable: run.notApplicable ?? null,
      trouble: troubleJson(run.trouble),
    }),
  );
  return `${JSON.stringify({ harness: kept.harness, runs })}\n`;
}

function messageOf(raw: JsonRecord, key: string): SentMessage | undefined {
  const message = recordField(raw, key);
  const label = stringField(message, "label");
  const uuid = stringField(message, "uuid");
  const marker = stringField(message, "marker");
  const reply = stringField(message, "reply");
  if (label === undefined || uuid === undefined || marker === undefined || reply === undefined) {
    return undefined;
  }
  return { label, uuid, marker, reply };
}

function requestOf(raw: JsonRecord | undefined, key: string): SentRequest | undefined {
  const request = recordField(raw, key);
  const label = stringField(request, "label");
  const requestId = stringField(request, "requestId");
  if (label === undefined || requestId === undefined) {
    return undefined;
  }
  return { label, requestId };
}

function changeOf(raw: JsonRecord): SentChange | undefined {
  const change = recordField(raw, "change");
  const model = stringField(change, "model");
  const modelRequest = requestOf(change, "modelRequest");
  if (model === undefined || modelRequest === undefined) {
    return undefined;
  }
  const effortRequest = requestOf(change, "effortRequest");
  return { model, effort: stringField(change, "effort"), modelRequest, effortRequest };
}

function troubleOf(raw: JsonRecord): Trouble | undefined {
  const trouble = recordField(raw, "trouble");
  const verdict = TROUBLE_VERDICTS.find((known) => known === stringField(trouble, "verdict"));
  const note = stringField(trouble, "note");
  if (verdict === undefined || note === undefined) {
    return undefined;
  }
  return { verdict, note };
}

function runOf(raw: JsonRecord): ScenarioRun | undefined {
  const name = SCENARIO_NAMES.find((known) => known === stringField(raw, "name"));
  const endAt = numberField(raw, "endAt");
  if (name === undefined || endAt === undefined) {
    return undefined;
  }
  return {
    name,
    first: messageOf(raw, "first"),
    steered: messageOf(raw, "steered"),
    later: messageOf(raw, "later"),
    sendNow: requestOf(raw, "sendNow"),
    change: changeOf(raw),
    stopTask: requestOf(raw, "stopTask"),
    anchorAt: numberField(raw, "anchorAt"),
    endAt,
    stopped: stringField(raw, "stopped"),
    notApplicable: stringField(raw, "notApplicable"),
    trouble: troubleOf(raw),
  };
}

/** A kept run's `runs.json`, or undefined when it does not name a harness. */
function readKeptRuns(text: string): KeptRuns | undefined {
  const raw = parseJsonRecordLine(text.trim());
  const harness = stringField(raw, "harness");
  if (raw === undefined || harness === undefined) {
    return undefined;
  }
  const runs = arrayField(raw, "runs")
    .filter(isJsonRecord)
    .map(runOf)
    .filter((run): run is ScenarioRun => run !== undefined);
  return { harness, runs };
}

/** A kept `timeline.jsonl`, each line that reads as an observation. */
function observationsOf(text: string): readonly Observation[] {
  const seen: Observation[] = [];
  for (const line of text.split("\n")) {
    const raw = parseJsonRecordLine(line);
    const at = numberField(raw, "at");
    const source = SOURCES.find((known) => known === stringField(raw, "source"));
    const record = recordField(raw, "record");
    if (at !== undefined && source !== undefined && record !== undefined) {
      seen.push({ at, source, record });
    }
  }
  return seen;
}

export type { KeptRuns };
export { KEPT_RUNS_FILE, KEPT_TIMELINE_FILE, keptRunsText, observationsOf, readKeptRuns };
