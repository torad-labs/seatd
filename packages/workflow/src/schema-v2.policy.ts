import {
  normalizeFieldSchema as programNormalizeFieldSchema,
  validateSchemaRegistry as programValidateSchemaRegistry,
  validateShape as programValidateShape,
} from "@seatd/program/schema-v2";

const normalizeFieldSchema: typeof programNormalizeFieldSchema = programNormalizeFieldSchema;
const validateSchemaRegistry: typeof programValidateSchemaRegistry = programValidateSchemaRegistry;
const validateShape: typeof programValidateShape = programValidateShape;

export type {
  ArraySchema,
  FieldSchema,
  LiteralSchema,
  NullableSchema,
  ObjectSchema,
  RefSchema,
  ScalarSchema,
  SchemaNode,
  SchemaRegistry,
  Shape,
  UnionSchema,
} from "@seatd/program/schema-v2";
export { normalizeFieldSchema, validateSchemaRegistry, validateShape };
