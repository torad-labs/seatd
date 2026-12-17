import { isJsonRecord, parseJsonRecordLine } from "../acp/acp-json.policy.ts";
import type { JsonRecord, JsonValue } from "../acp/acp-json.types.ts";

/*
 * A check's records never hold a credential, live or dead. Every line is scrubbed as it is written, before it
 * reaches a file: a field named as a credential (`Authorization`, `apiKey`, `access_token`, `GITHUB_TOKEN`…), a
 * header or environment entry of such a name, a `Bearer` or `Basic` value in any text, and a token in a URL's query.
 * Only the record is scrubbed: the bytes between the translator and the agent pass unchanged. A count such as
 * `inputTokens` is no credential and is kept, since the questions never read one and a reader may.
 */

const SCRUBBED = "[scrubbed]";
/** Field names that hold a credential, as headers, JSON and config files spell them. */
const CREDENTIAL_NAME =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[-_]?key|password|passwd|secret|client[-_]?secret|private[-_]?key|token|(?:access|refresh|id|auth|session|bearer)[-_]?token)$/iu;
/** Environment variable names that hold one: upper case, ending in TOKEN, SECRET, PASSWORD, API_KEY or KEY_ID. */
const CREDENTIAL_VARIABLE = /^[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|CREDENTIALS?)$/u;
const SCHEME_VALUE = /\b(?<scheme>Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gu;
const QUERY_VALUE =
  /(?<name>[?&](?:access_token|refresh_token|id_token|token|api_key|apikey|key|sig|signature)=)[^&#\s"']+/giu;

function isCredentialName(name: string): boolean {
  return CREDENTIAL_NAME.test(name) || CREDENTIAL_VARIABLE.test(name);
}

/** `text` with every credential it carries in the open replaced. */
function scrubbedText(text: string): string {
  return text.replace(SCHEME_VALUE, `$<scheme> ${SCRUBBED}`).replace(QUERY_VALUE, `$<name>${SCRUBBED}`);
}

/** A `{name, value}` entry (a header, an environment variable) whose name says its value is a credential. */
function isCredentialEntry(record: JsonRecord): boolean {
  const { name } = record;
  return typeof name === "string" && "value" in record && isCredentialName(name);
}

function scrubbedRecord(record: JsonRecord): JsonRecord {
  const isEntry = isCredentialEntry(record);
  const scrubbed: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(record)) {
    if (isCredentialName(key) || (isEntry && key === "value")) {
      scrubbed[key] = SCRUBBED;
    } else if (value !== undefined) {
      scrubbed[key] = scrubbedValue(value);
    }
  }
  return scrubbed;
}

/** `value` with every credential in it replaced, at any depth. */
function scrubbedValue(value: JsonValue): JsonValue {
  if (typeof value === "string") {
    return scrubbedText(value);
  }
  if (Array.isArray(value)) {
    return value.map(scrubbedValue);
  }
  if (isJsonRecord(value)) {
    return scrubbedRecord(value);
  }
  return value;
}

/** One line as a record keeps it: a JSON object scrubbed field by field, any other text scrubbed as text. */
function scrubbedLine(line: string): string {
  const record = parseJsonRecordLine(line);
  if (record === undefined) {
    return scrubbedText(line);
  }
  return JSON.stringify(scrubbedRecord(record));
}

export { scrubbedLine, scrubbedRecord, scrubbedText };
