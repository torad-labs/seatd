import type { Scalar, StateValue } from "./expr.policy.ts";

function evalBinaryMath(op: "add" | "sub" | "mul", left: StateValue, right: StateValue): number {
  if (typeof left !== "number" || typeof right !== "number") {
    throw new Error(`Arithmetic ${op} requires numeric operands`);
  }
  if (op === "add") {
    return left + right;
  }
  if (op === "sub") {
    return left - right;
  }
  return left * right;
}

function evalNumericCmp(op: "gt" | "gte" | "lt" | "lte", left: StateValue, right: StateValue): boolean {
  if (typeof left !== "number" || typeof right !== "number") {
    return false;
  }
  if (op === "gt") {
    return left > right;
  }
  if (op === "gte") {
    return left >= right;
  }
  if (op === "lt") {
    return left < right;
  }
  return left <= right;
}

function scalar(value: StateValue, op: string): Scalar | null {
  if (value !== null && typeof value === "object") {
    throw new Error(`Expected scalar operands for ${op}`);
  }
  return value;
}

function compareStrings(op: "lt" | "lte" | "gt" | "gte", left: string, right: string): boolean {
  if (op === "lt") {
    return left < right;
  }
  if (op === "lte") {
    return left <= right;
  }
  if (op === "gt") {
    return left > right;
  }
  return left >= right;
}

function scalarOperation(op: "add" | "lt" | "lte" | "gt" | "gte", a: StateValue, b: StateValue): Scalar {
  const left = scalar(a, op);
  const right = scalar(b, op);
  // Paths and indexes use null for missing data. It is not a numeric zero.
  if (left === null || right === null) {
    if (op === "add") {
      throw new Error("Arithmetic add requires present operands");
    }
    return false;
  }
  if (op === "add") {
    if (typeof left === "string" || typeof right === "string") {
      return `${left}${right}`;
    }
    return Number(left) + Number(right);
  }
  if (typeof left === "string" && typeof right === "string") {
    return compareStrings(op, left, right);
  }
  return evalNumericCmp(op, Number(left), Number(right));
}

export { evalBinaryMath, evalNumericCmp, scalarOperation };
