import type { Scalar, StateValue } from "./expr.policy.ts";

function normalizeZero(value: number): number {
  if (value === 0) {
    return 0;
  }
  return value;
}

function evalBinaryMath(
  op: "add" | "sub" | "mul" | "div" | "mod",
  left: StateValue,
  right: StateValue,
): number {
  if (typeof left !== "number" || typeof right !== "number") {
    throw new Error(`Arithmetic ${op} requires numeric operands`);
  }
  let computed: number;
  if (op === "add") {
    computed = left + right;
  } else if (op === "sub") {
    computed = left - right;
  } else if (op === "mul") {
    computed = left * right;
  } else {
    if (right === 0) {
      throw new Error(`Division by zero in ${op}`);
    }
    if (op === "div") {
      computed = left / right;
    } else {
      computed = left % right;
    }
  }
  if (!Number.isFinite(computed)) {
    throw new Error(`Non-finite arithmetic result in ${op}`);
  }
  return normalizeZero(computed);
}

type Comparison = "gt" | "gte" | "lt" | "lte";

function compareOrdered(op: Comparison, left: string | number, right: string | number): boolean {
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

function evalNumericCmp(op: Comparison, left: StateValue, right: StateValue): boolean {
  return typeof left === "number" && typeof right === "number" && compareOrdered(op, left, right);
}

function scalar(value: StateValue, op: string): Scalar | null {
  if (value !== null && typeof value === "object") {
    throw new Error(`Expected scalar operands for ${op}`);
  }
  return value;
}

function scalarOperation(op: "add" | Comparison, a: StateValue, b: StateValue): Scalar {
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
    const sum = Number(left) + Number(right);
    if (!Number.isFinite(sum)) {
      throw new Error("Non-finite arithmetic result in add");
    }
    return normalizeZero(sum);
  }
  if (typeof left === "string" && typeof right === "string") {
    return compareOrdered(op, left, right);
  }
  return evalNumericCmp(op, Number(left), Number(right));
}

export { evalBinaryMath, evalNumericCmp, scalarOperation };
