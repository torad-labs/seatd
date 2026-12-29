import type {
  AdapterCatalog,
  AdapterFact,
  EvidenceKind,
  Fields,
  InterfaceName,
  PayloadSchema,
} from "./pipe-interfaces.types.ts";
import { CORE, isCoreFact, isCoreName, isName, isUniqueNames } from "./pipe-interfaces-core.ts";

const KINDS: readonly EvidenceKind[] = ["protocol", "process", "transcript", "inferred", "read"];
const DOMAIN = /^[a-z][\w.-]*\/[a-z][\w.-]*@[1-9]\d*$/u;
const TYPES = ["object", "string", "number", "integer", "array", "boolean", "null"];

function isObject(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isInterface(value: string): value is InterfaceName {
  return Object.values(CORE).some((name) => name === value) || DOMAIN.test(value);
}
function isEvidenceKind(value: unknown): value is EvidenceKind {
  return KINDS.some((kind) => kind === value);
}
function isSchema(value: unknown): boolean {
  if (
    !isObject(value) ||
    value.type !== "object" ||
    Object.keys(value).some((key) => !["type", "required", "properties", "description"].includes(key))
  ) {
    return false;
  }
  if (value.required !== undefined && !isUniqueNames(value.required)) {
    return false;
  }
  if (value.properties === undefined) {
    return true;
  }
  return (
    isObject(value.properties) &&
    Object.values(value.properties).every(
      (field) =>
        isObject(field) &&
        typeof field.type === "string" &&
        TYPES.includes(field.type) &&
        Object.keys(field).every((key) => key === "type" || key === "description"),
    )
  );
}
function isMap(value: unknown): boolean {
  return isObject(value) && Object.entries(value).every(([name, schema]) => isName(name) && isSchema(schema));
}
function isAdapterCatalog(value: unknown): value is AdapterCatalog {
  return (
    isObject(value) &&
    isName(value.adapter) &&
    isName(value.revision) &&
    isUniqueNames(value.interfaces) &&
    value.interfaces.every(isInterface) &&
    isMap(value.facts) &&
    isMap(value.actions) &&
    isUniqueNames(value.evidenceKinds) &&
    value.evidenceKinds.every(isEvidenceKind)
  );
}
function matchesType(value: unknown, type: string): boolean {
  if (type === "object") {
    return isObject(value);
  }
  if (type === "array") {
    return Array.isArray(value);
  }
  if (type === "null") {
    return value === null;
  }
  if (type === "integer") {
    return Number.isSafeInteger(value);
  }
  if (type === "number") {
    return Number.isFinite(value);
  }
  return typeof value === type;
}
function acceptsPayload(
  schemas: Readonly<Record<string, PayloadSchema>>,
  name: string,
  payload: Fields,
): boolean {
  const schema = schemas[name];
  if (!(Object.hasOwn(schemas, name) && isObject(payload))) {
    return false;
  }
  return (
    (schema?.required ?? []).every((key) => Object.hasOwn(payload, key)) &&
    Object.entries(schema?.properties ?? {}).every(
      ([key, field]) => !Object.hasOwn(payload, key) || matchesType(payload[key], field.type),
    )
  );
}
function isAdapterFact(value: unknown): value is AdapterFact {
  return (
    isObject(value) &&
    isName(value.id) &&
    isName(value.name) &&
    isName(value.revision) &&
    typeof value.generation === "number" &&
    Number.isSafeInteger(value.generation) &&
    value.generation > 0 &&
    isUniqueNames(value.parents) &&
    isEvidenceKind(value.evidence) &&
    isObject(value.payload)
  );
}
function isCatalogFact(value: unknown, catalog: AdapterCatalog): value is AdapterFact {
  return (
    isAdapterFact(value) &&
    value.revision === catalog.revision &&
    catalog.evidenceKinds.includes(value.evidence) &&
    acceptsPayload(catalog.facts, value.name, value.payload) &&
    (!(isCoreName(value.name) && catalog.interfaces.includes(CORE[value.name])) || isCoreFact(value))
  );
}

export {
  acceptsPayload,
  isAdapterCatalog,
  isAdapterFact,
  isCatalogFact,
  isEvidenceKind,
  isInterface,
  isObject,
};
