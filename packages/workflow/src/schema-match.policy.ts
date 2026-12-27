import {
  matchesFieldSchema as programMatchesFieldSchema,
  matchesShape as programMatchesShape,
  sameFieldSchema as programSameFieldSchema,
  sameShape as programSameShape,
} from "@seatd/program/schema-match";

const matchesFieldSchema: typeof programMatchesFieldSchema = programMatchesFieldSchema;
const matchesShape: typeof programMatchesShape = programMatchesShape;
const sameFieldSchema: typeof programSameFieldSchema = programSameFieldSchema;
const sameShape: typeof programSameShape = programSameShape;

export { matchesFieldSchema, matchesShape, sameFieldSchema, sameShape };
