import type { CellValue } from '../core/types';

type BivariantCallback<Args extends unknown[], R> = {
  bivarianceHack(...args: Args): R;
}['bivarianceHack'];

export interface CustomScalarFunction {
  name: string;
  arity: number; // -1 for varargs
  deterministic: boolean;
  directOnly: boolean;
  safeIntegers: boolean;
  fn: BivariantCallback<unknown[], unknown>;
}

export interface CustomAggregateFunction<T = unknown> {
  name: string;
  arity: number; // -1 for varargs
  deterministic: boolean;
  directOnly: boolean;
  safeIntegers: boolean;
  start: T | (() => T) | undefined;
  step: BivariantCallback<[accumulator: T, ...args: unknown[]], T | undefined>;
  inverse?: BivariantCallback<
    [accumulator: T, ...args: unknown[]],
    T | undefined
  > | null;
  result?: BivariantCallback<[accumulator: T], unknown> | null;
}

export interface CustomFunctionRegistry {
  findScalar(name: string, argCount: number): CustomScalarFunction | undefined;
  findAggregate(
    name: string,
    argCount: number,
  ): CustomAggregateFunction | undefined;
  hasAggregateName(name: string): boolean;
  enterBusy(): void;
  exitBusy(): void;
}

const registryStack: (CustomFunctionRegistry | null)[] = [];

export function pushCustomRegistry(
  registry: CustomFunctionRegistry | null,
): void {
  registryStack.push(registry);
}

export function popCustomRegistry(): void {
  registryStack.pop();
}

export function getActiveCustomRegistry(): CustomFunctionRegistry | null {
  return registryStack.length > 0
    ? registryStack[registryStack.length - 1]
    : null;
}

const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;

export function toJsFunctionArg(
  val: CellValue,
  safeIntegers: boolean,
): CellValue {
  if (val === null || val === undefined) return null;
  if (val instanceof Uint8Array) return val;
  if (typeof val === 'bigint') {
    return safeIntegers ? val : Number(val);
  }
  if (typeof val === 'number') {
    if (safeIntegers && Number.isInteger(val) && !Object.is(val, -0)) {
      return BigInt(val);
    }
    return val;
  }
  return val;
}

export function fromJsFunctionResult(
  res: unknown,
  safeIntegers: boolean,
): CellValue {
  if (res === null || res === undefined) return null;
  if (typeof res === 'string') return res;
  if (typeof res === 'boolean') return res ? 1 : 0;
  if (typeof res === 'number') {
    if (!Number.isFinite(res)) return null;
    return res;
  }
  if (typeof res === 'bigint') {
    if (safeIntegers && (res < INT64_MIN || res > INT64_MAX)) {
      throw new RangeError(
        `BigInt value ${res} is out of signed 64-bit integer range`,
      );
    }
    const wrapped = BigInt.asIntN(64, res);
    if (
      wrapped >= BigInt(Number.MIN_SAFE_INTEGER) &&
      wrapped <= BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      return Number(wrapped);
    }
    return wrapped;
  }
  if (res instanceof Uint8Array) return res;
  if (res instanceof ArrayBuffer) return new Uint8Array(res);
  if (ArrayBuffer.isView(res)) {
    return new Uint8Array(res.buffer, res.byteOffset, res.byteLength);
  }
  throw new TypeError(
    `SQL function returned unsupported type: ${typeof res === 'object' ? (res?.constructor?.name ?? 'Object') : typeof res}`,
  );
}

export function invokeCustomScalar(
  registry: CustomFunctionRegistry,
  entry: CustomScalarFunction,
  args: CellValue[],
): CellValue {
  const jsArgs = new Array<unknown>(args.length);
  for (let i = 0; i < args.length; i++) {
    jsArgs[i] = toJsFunctionArg(args[i], entry.safeIntegers);
  }
  registry.enterBusy();
  try {
    const res = entry.fn.apply(undefined, jsArgs);
    return fromJsFunctionResult(res, entry.safeIntegers);
  } finally {
    registry.exitBusy();
  }
}

export function initCustomAggregateState(
  registry: CustomFunctionRegistry,
  entry: CustomAggregateFunction,
): unknown {
  if (typeof entry.start === 'function') {
    registry.enterBusy();
    try {
      return (entry.start as () => unknown).call(undefined);
    } finally {
      registry.exitBusy();
    }
  }
  return entry.start === undefined ? null : entry.start;
}

export function stepCustomAggregateState(
  registry: CustomFunctionRegistry,
  entry: CustomAggregateFunction,
  acc: unknown,
  args: CellValue[],
): unknown {
  const jsArgs = new Array<unknown>(args.length);
  for (let i = 0; i < args.length; i++) {
    jsArgs[i] = toJsFunctionArg(args[i], entry.safeIntegers);
  }
  registry.enterBusy();
  try {
    const next = entry.step(acc, ...jsArgs);
    return next === undefined ? acc : next;
  } finally {
    registry.exitBusy();
  }
}

export function inverseCustomAggregateState(
  registry: CustomFunctionRegistry,
  entry: CustomAggregateFunction,
  acc: unknown,
  args: CellValue[],
): unknown {
  const inverseFn = entry.inverse;
  if (!inverseFn) return acc;
  const jsArgs = new Array<unknown>(args.length);
  for (let i = 0; i < args.length; i++) {
    jsArgs[i] = toJsFunctionArg(args[i], entry.safeIntegers);
  }
  registry.enterBusy();
  try {
    const next = inverseFn(acc, ...jsArgs);
    return next === undefined ? acc : next;
  } finally {
    registry.exitBusy();
  }
}

export function finalizeCustomAggregateState(
  registry: CustomFunctionRegistry,
  entry: CustomAggregateFunction,
  acc: unknown,
): CellValue {
  if (entry.result) {
    registry.enterBusy();
    try {
      const res = entry.result.call(undefined, acc);
      return fromJsFunctionResult(res, entry.safeIntegers);
    } finally {
      registry.exitBusy();
    }
  }
  return fromJsFunctionResult(acc, entry.safeIntegers);
}
