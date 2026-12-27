import {
  expr as programExpr,
  isStateValue as programIsStateValue,
  isToken as programIsToken,
  MAX_ARRAY as programMaxArray,
  MAX_DEPTH as programMaxDepth,
  MAX_KEYS as programMaxKeys,
  validateExpr as programValidateExpr,
} from "@seatd/program/expr";

const expr: typeof programExpr = programExpr;
const isStateValue: typeof programIsStateValue = programIsStateValue;
const isToken: typeof programIsToken = programIsToken;
const MAX_ARRAY: typeof programMaxArray = programMaxArray;
const MAX_DEPTH: typeof programMaxDepth = programMaxDepth;
const MAX_KEYS: typeof programMaxKeys = programMaxKeys;
const validateExpr: typeof programValidateExpr = programValidateExpr;

export type {
  EvalScope,
  Expr,
  Fields,
  IfOptions,
  QuantifierOptions,
  Scalar,
  StateValue,
} from "@seatd/program/expr";
export { expr, isStateValue, isToken, MAX_ARRAY, MAX_DEPTH, MAX_KEYS, validateExpr };
