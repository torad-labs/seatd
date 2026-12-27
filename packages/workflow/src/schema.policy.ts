import {
  isRecord as programIsRecord,
  json as programJson,
  matches as programMatches,
  positive as programPositive,
  text as programText,
  validOutput as programValidOutput,
} from "@seatd/program/schema";

const isRecord: typeof programIsRecord = programIsRecord;
const json: typeof programJson = programJson;
const matches: typeof programMatches = programMatches;
const positive: typeof programPositive = programPositive;
const text: typeof programText = programText;
const validOutput: typeof programValidOutput = programValidOutput;

export type { Fields, ResultSchema, ValueKind } from "@seatd/program/schema";
export { isRecord, json, matches, positive, text, validOutput };
