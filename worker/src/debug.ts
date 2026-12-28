import { parse, type ArrayType, type DebugMap, type DebugVariable } from "../vendor/zplc/compiler.js";

// ZPLC logical addresses, independent of the Wasm heap pointers. The saved
// input image stands alone. OPI, WORK and RETAIN share one contiguous image.
const regions = {
  IPI: { base: 0x0000, end: 0x1000, area: "input" },
  OPI: { base: 0x1000, end: 0x2000, area: "output" },
  WORK: { base: 0x2000, end: 0x4000, area: "local" },
  RETAIN: { base: 0x4000, end: 0x5000, area: "retain" },
} as const;

type Area = typeof regions[keyof typeof regions]["area"];
export type Value = boolean | number | string | null;
type Comparison = {
  name: string;
  op: "=" | "<>" | "<" | "<=" | ">" | ">=";
  value?: NonNullable<Value>;
  other?: string;
};
export type Condition = Comparison | { op: "AND" | "OR"; conditions: Condition[] };
export const conditionLimits = Object.freeze({ comparisons: 16, depth: 4 });
type LiveMemory = Record<"input" | "output" | "work" | "retain", Uint8Array>;
type Scalar = "bool" | "unsigned" | "signed" | "float";
export type Force = { name: string; value: NonNullable<Value>; address: number; bytes: Uint8Array; bit?: number };
type Field = { name: string; type: string; offset: number; size: number; bit?: number };
type Watch = {
  label: { name: string; type: string; area: Area; address?: string; line?: number };
  region: DebugVariable["region"];
  scalar?: Scalar;
  address: number;
  size: number;
  bit?: number;
  enumeration?: { base: string; labels: Map<number, string> };
};

function* elements(name: string, size: number, { dimensions, elementType }: ArrayType): Generator<Field> {
  const widths = dimensions.map(d => d.upperBound - d.lowerBound + 1);
  const count = widths.reduce((a, b) => a * b, 1);
  const stride = size / count;
  if (!Number.isInteger(stride) || stride < 1 || !widths.length || widths.some(w => w < 1)) return;

  // The last dimension varies fastest. Use ST indices, including negative lower bounds.
  for (let i = 0; i < count; i++) {
    const indices = [];
    let n = i;
    for (let j = widths.length - 1; j >= 0; j--) {
      indices[j] = dimensions[j].lowerBound + n % widths[j];
      n = Math.floor(n / widths[j]);
    }
    yield { name: `${name}[${indices.join(",")}]`, type: elementType, offset: i * stride, size: stride };
  }
}

function* fields(name: string, variable: DebugVariable): Generator<Field> {
  const { type, size, children, bitOffset } = variable;
  if (typeof type !== "string") {
    if (type?.kind === "ArrayType" && typeof type.elementType === "string") yield* elements(name, size, type);
  } else if (children) {
    const timer = ["TON", "TOF", "TP"].includes(type);
    const systemBlock = timer || ["CTU", "CTD", "CTUD", "R_TRIG", "F_TRIG"].includes(type);
    for (const [key, child] of Object.entries(children)) {
      if (systemBlock && key.startsWith("_")) continue;
      // ZPLC maps the underlying DINT slot for these unsigned millisecond values.
      const time = timer && (key === "PT" || key === "ET");
      yield { ...child, name: `${name}.${key}`, type: time ? "TIME" : child.type };
    }
  } else {
    yield { name, type, offset: 0, size, bit: bitOffset };
  }
}

function address(area: Area, offset: number, size: number, bit?: number) {
  // Only a bit offset distinguishes explicit %M placement from automatic locals.
  if (area === "local" && bit !== undefined) return `%MX${offset}.${bit}`;
  if (area !== "input" && area !== "output") return;
  const prefix = area === "input" ? "%I" : "%Q";
  if (bit !== undefined) return `${prefix}X${offset}.${bit}`;
  const width = size === 1 ? "B" : size === 2 ? "W" : size === 4 ? "D" : undefined;
  if (width && offset % size === 0) return prefix + width + offset / size;
}

function text(view: DataView, wide: boolean) {
  if (view.byteLength < 4) return null;
  // The header counts characters, followed by single-byte or UTF-16LE data and a terminator.
  const length = view.getUint16(0, true);
  const capacity = view.getUint16(2, true);
  if (length > capacity || 4 + (capacity + 1) * (wide ? 2 : 1) > view.byteLength) return null;
  let result = "";
  for (let i = 0; i < length; i++) {
    result += String.fromCharCode(wide ? view.getUint16(4 + 2 * i, true) : view.getUint8(4 + i));
  }
  return result;
}

const stringType = /^W?STRING(\[\d+\])?$/;

// Decode and force from the same checked type/width pairs. Unknown layouts
// can still be listed but never used as destinations for a force.
function scalarType(type: string, size: number, bit?: number): Scalar | undefined {
  if (type === "BOOL" && size === 1) return "bool";
  if (bit !== undefined) return;
  if (size === 1) {
    if (type === "BYTE" || type === "USINT") return "unsigned";
    if (type === "SINT") return "signed";
  } else if (size === 2) {
    if (type === "UINT" || type === "WORD") return "unsigned";
    if (type === "INT") return "signed";
  } else if (size === 4) {
    if (["UDINT", "DWORD", "TIME", "TOD", "TIME_OF_DAY"].includes(type)) return "unsigned";
    if (type === "DINT" || type === "DATE") return "signed";
    if (type === "REAL") return "float";
  } else if (size === 8) {
    if (type === "ULINT" || type === "LWORD") return "unsigned";
    if (["LINT", "DT", "DATE_AND_TIME"].includes(type)) return "signed";
    if (type === "LREAL") return "float";
  }
}

function read({ label, scalar, size, bit, enumeration }: Watch, view: DataView): Value {
  if (!scalar) return stringType.test(label.type) ? text(view, label.type.startsWith("W")) : null;
  if (scalar === "bool") {
    const byte = view.getUint8(0);
    return bit === undefined ? !!byte : !!(byte & (1 << bit));
  }
  if (scalar === "float") return finite(size === 4 ? view.getFloat32(0, true) : view.getFloat64(0, true));
  const signed = scalar === "signed";
  if (size === 8) return (signed ? view.getBigInt64(0, true) : view.getBigUint64(0, true)).toString();
  const raw = size === 1 ? (signed ? view.getInt8(0) : view.getUint8(0))
    : size === 2 ? (signed ? view.getInt16(0, true) : view.getUint16(0, true))
    : (signed ? view.getInt32(0, true) : view.getUint32(0, true));
  return enumeration?.labels.get(raw) ?? raw;
}

function finite(value: number) {
  return Number.isFinite(value) ? value : String(value);
}

function comparisonType({ scalar, enumeration }: Watch) {
  if (enumeration) return enumeration;
  if (!scalar) return "STRING";
  return scalar === "bool" ? "BOOL" : "NUMBER";
}

function stringCapacity({ label, size }: Watch) {
  return (size - 4) / (label.type.startsWith("W") ? 2 : 1) - 1;
}

function numeric(value: NonNullable<Value>) {
  // Only wide integers and non-finite floats are serialized as strings.
  return typeof value === "string" && /^-?\d+$/.test(value) ? BigInt(value) : Number(value);
}

function encodeForce({ label, size, scalar, address, bit, enumeration }: Watch, input: unknown): Force {
  const { name, type } = label;
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  if (scalar === "bool") {
    if (typeof input !== "boolean") throw new Error("Choose TRUE or FALSE for BOOL.");
    bytes[0] = Number(input);
    return { name, address, bytes, bit, value: input };
  }
  if (scalar === "float") {
    const decimal = typeof input === "string" && /^[+-]?(\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.exec(input);
    const number = decimal ? Number(input) : input;
    if (typeof number !== "number" || !Number.isFinite(number)) throw new Error(`Enter a finite number for ${type}.`);
    const value = size === 4 ? Math.fround(number) : number;
    const underflow = value === 0 && (number !== 0 || decimal && /[1-9]/.test(decimal[1]));
    if (!Number.isFinite(value) || underflow) throw new Error(`Value outside the ${type} range.`);
    if (size === 4) view.setFloat32(0, value, true);
    else view.setFloat64(0, value, true);
    return { name, address, bytes, value };
  }
  if (enumeration) {
    const key = typeof input === "string" ? input.toUpperCase() : "";
    const member = [...enumeration.labels].find(([, label]) => label.toUpperCase() === key);
    if (!member) throw new Error(`Enter a declared label for ${type}.`);
    input = member[0];
  }
  // Parse decimal text directly so 64-bit values never pass through a JS number.
  if (!(typeof input === "number" && Number.isSafeInteger(input)) &&
      !(typeof input === "string" && input.length <= 21 && /^[+-]?\d+$/.test(input))) {
    throw new Error(`Use an exact decimal integer for ${type}.`);
  }
  const n = BigInt(input);
  const span = 1n << BigInt(size * 8);
  const min = scalar === "signed" ? -(span / 2n) : 0n;
  const max = min + span - 1n;
  if (n < min || n > max) throw new Error(`Use a ${type} value from ${min} to ${max}.`);
  if (size === 1) view.setUint8(0, Number(n));
  else if (size === 2) view.setUint16(0, Number(n), true);
  else if (size === 4) view.setUint32(0, Number(n), true);
  else view.setBigUint64(0, n, true);
  const value = enumeration?.labels.get(Number(n)) ?? (size === 8 ? n.toString() : Number(n));
  return { name, address, bytes, value };
}

// Resolve names and memory ranges only once, when the program is compiled.
export function createWatch(debugMap: DebugMap | undefined, source = "") {
  const vars = debugMap?.pou[debugMap.programName]?.vars ?? {};
  // ZPLC gives enum constants placeholder WORK addresses. They are literals,
  // so resolve actual enum variables through the compiler's type definitions.
  const constants = new Set<string>();
  const readOnly = new Set<string>();
  const enums = new Map<string, Watch["enumeration"]>();
  if (/\b(TYPE|CONSTANT)\b/i.test(source)) {
    const unit = parse(source);
    // VAR CONSTANT declarations have ordinary addresses in the debug map.
    for (const block of [...unit.globalVars, ...unit.programs.flatMap(p => p.varBlocks)]) {
      for (const v of block.variables) if (v.section === "CONSTANT") readOnly.add(v.name.toUpperCase());
    }
    for (const block of unit.functionBlocks) {
      for (const v of block.locals) if (v.section === "CONSTANT") readOnly.add((block.name + "." + v.name).toUpperCase());
    }
    for (const type of unit.typeDefinitions) {
      if (type.kind !== "EnumDecl") continue;
      const labels = new Map<number, string>();
      for (const { name, value } of type.values) {
        constants.add(name.toUpperCase());
        labels.set(value, name);
      }
      enums.set(type.name.toUpperCase(), { base: type.baseType, labels });
    }
  }
  const watches: Watch[] = [];
  const protectedFields: Watch[] = [];
  // Bound repeated names on arrays and overlapping STRING addresses as well
  // as the number of rows.
  let remaining = 32768;
  let truncated = false;
  symbols: for (const [name, variable] of Object.entries(vars)) {
    if (constants.has(name.toUpperCase())) continue;
    const { addr, region, size, declarationLine } = variable;
    if (!Object.hasOwn(regions, region)) continue;
    const { base, end, area } = regions[region];
    if (!Number.isInteger(addr) || !Number.isInteger(size) || addr < base || size < 1 || addr + size > end) continue;
    for (const field of fields(name, variable)) {
      const { bit, offset } = field;
      if (typeof field.type !== "string" || !Number.isInteger(offset) || offset < 0) continue;
      if (!Number.isInteger(field.size) || field.size < 1 || offset + field.size > size) continue;
      if (bit !== undefined && (!Number.isInteger(bit) || bit < 0 || bit > 7)) continue;
      remaining -= field.name.length + field.type.length + (stringType.test(field.type) ? field.size : 0);
      if (watches.length === 512 || remaining < 0) {
        truncated = true;
        break symbols;
      }
      const label: Watch["label"] = { name: field.name, type: field.type, area };
      const pin = address(area, addr - base + offset, field.size, bit);
      if (pin) label.address = pin;
      if (declarationLine) label.line = declarationLine;
      const enumeration = enums.get(field.type.toUpperCase());
      const scalar = scalarType(enumeration?.base ?? field.type, field.size, bit);
      const watch = { label, region, address: addr + offset, size: field.size, bit, enumeration, scalar };
      watches.push(watch);
      if (readOnly.has(name.toUpperCase()) || (variable.children && typeof variable.type === "string" &&
          readOnly.has((variable.type + field.name.slice(name.length)).toUpperCase()))) {
        protectedFields.push(watch);
      }
    }
  }

  const targets = new Map<string, Watch>();
  const readable = new Map<string, Watch>();
  for (const watch of watches) {
    const { label, address, size, bit, scalar } = watch;
    // Breakpoint reads can happen repeatedly within a scan. Bound the amount
    // of string data decoded on every visit, including for WSTRING.
    if (scalar) readable.set(label.name, watch);
    else if (stringType.test(label.type)) {
      const capacity = stringCapacity(watch);
      if (Number.isInteger(capacity) && capacity >= 0 && capacity <= 255) readable.set(label.name, watch);
    }
    // The top 16 input bytes hold the controller clock, task ID and flags.
    if (!scalar || label.area === "input" && address + size > 0x0ff0) continue;
    // A writable alias can share a byte with a declared constant.
    if (protectedFields.some(p => address < p.address + p.size && p.address < address + size &&
        (bit === undefined || p.bit === undefined || p.bit === bit))) continue;
    targets.set(label.name, watch);
  }

  function variable(name: string) {
    const watch = readable.get(name);
    if (!watch) throw new Error("Choose a watchable variable from the saved program.");
    return watch;
  }

  function reader(name: string, memory: LiveMemory): () => Value {
    const watch = variable(name);
    const { area, base } = regions[watch.region];
    const image = memory[area === "local" ? "work" : area];
    const offset = watch.address - base;
    if (offset + watch.size > image.byteLength) throw new Error("Variable exceeds its ZPLC memory region.");
    // Bind a view once. The shared Wasm heap is only live during this scan.
    const view = new DataView(image.buffer, image.byteOffset + offset, watch.size);
    if (watch.scalar) return () => read(watch, view);
    // Most instructions leave watched strings alone. Avoid allocating a new
    // string on every opcode. Include the header and handle unaligned slots.
    const bytes = image.subarray(offset, offset + watch.size);
    const saved = bytes.slice();
    const cache = new DataView(saved.buffer);
    let value = read(watch, view);
    function unchanged() {
      let i = 0;
      for (; i + 4 <= bytes.length; i += 4) if (view.getUint32(i) !== cache.getUint32(i)) return false;
      for (; i < bytes.length; i++) if (bytes[i] !== saved[i]) return false;
      return true;
    }
    return () => {
      if (!unchanged()) {
        saved.set(bytes);
        value = read(watch, view);
      }
      return value;
    };
  }

  function validateComparison(input: unknown): Comparison {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.keys(input).some(k => !["name", "op", "value", "other"].includes(k)) ||
        Object.hasOwn(input, "other") === Object.hasOwn(input, "value")) {
      throw new Error("Compare a variable to one value or one other variable.");
    }
    const { name, op, value, other } = input as Comparison;
    const watch = variable(name);
    const type = comparisonType(watch);
    if (!["=", "<>", "<", "<=", ">", ">="].includes(op)) throw new Error("Choose a valid comparison operator.");
    if (type !== "NUMBER" && op !== "=" && op !== "<>") throw new Error(`Use = or <> for ${watch.label.type}.`);
    if (Object.hasOwn(input, "other")) {
      if (typeof other !== "string" || comparisonType(variable(other)) !== type) {
        throw new Error("Choose two variables with compatible types.");
      }
      return { name, op, other };
    }
    if (type === "STRING") {
      if (typeof value !== "string" || value.length > stringCapacity(watch) ||
          (!watch.label.type.startsWith("W") && /[^\u0000-\u00ff]/.test(value))) {
        throw new Error(`Enter a ${watch.label.type} value of up to ${stringCapacity(watch)} characters.`);
      }
      return { name, op, value };
    }
    // Use the same literal bounds and REAL rounding as forces, even for a
    // read-only variable. No bytes are written when evaluating a condition.
    return { name, op, value: encodeForce(watch, value).value };
  }

  // Check every branch on save, including variables that a short-circuit
  // might skip at runtime. Number comparisons in the order shown in Studio.
  function validateCondition(input: unknown, checkVariable?: (name: string) => void): Condition {
    let count = 0;
    function visit(node: unknown, depth: number): Condition {
      if (node && typeof node === "object" && !Array.isArray(node) && Object.hasOwn(node, "conditions")) {
        const { op, conditions: children } = node as Record<string, unknown>;
        if ((op !== "AND" && op !== "OR") || Object.keys(node).some(k => k !== "op" && k !== "conditions")) {
          throw new Error("A condition group needs only an AND or OR operator and its conditions.");
        }
        if (!Array.isArray(children) || children.length < 2) throw new Error("Each group needs at least two conditions.");
        if (depth >= conditionLimits.depth) throw new Error(`Use up to ${conditionLimits.depth} levels of condition groups.`);
        const conditions: Condition[] = [];
        for (const child of children) conditions.push(visit(child, depth + 1));
        return { op, conditions };
      }
      if (++count > conditionLimits.comparisons) {
        throw new Error(`Use up to ${conditionLimits.comparisons} comparisons per breakpoint.`);
      }
      try {
        const comparison = validateComparison(node);
        checkVariable?.(comparison.name);
        if (comparison.other !== undefined) checkVariable?.(comparison.other);
        return comparison;
      } catch (error) {
        if (!depth || !(error instanceof Error)) throw error;
        throw new Error(`Comparison ${count} · ${error.message}`);
      }
    }
    return visit(input, 0);
  }

  function matches(condition: Condition, get: (name: string) => Value): boolean {
    if ("conditions" in condition) {
      return condition.op === "AND"
        ? condition.conditions.every(child => matches(child, get))
        : condition.conditions.some(child => matches(child, get));
    }
    const { name, op, value, other } = condition;
    const left = get(name);
    const right = other === undefined ? value : get(other);
    if (left == null || right == null) return false;
    if (comparisonType(variable(name)) !== "NUMBER") return op === "=" ? left === right : left !== right;
    const a = numeric(left), b = numeric(right);
    // JS relational comparisons preserve precision across bigint and number.
    switch (op) {
      case "=": return a <= b && a >= b;
      case "<>": return !(a <= b && a >= b);
      case "<": return a < b;
      case "<=": return a <= b;
      case ">": return a > b;
      case ">=": return a >= b;
    }
  }

  const snapshot = ({ plc, plcInputs }: { plc?: Uint8Array; plcInputs?: Uint8Array }) => ({
    variables: watches.map(watch => {
      const input = watch.label.area === "input";
      const image = input ? plcInputs : plc;
      const offset = watch.address - (input ? 0 : regions.OPI.base);
      const value = image && offset + watch.size <= image.byteLength
        ? read(watch, new DataView(image.buffer, image.byteOffset + offset, watch.size)) : null;
      return { ...watch.label, value };
    }),
    truncated,
  });
  return Object.assign(snapshot, {
    watchable: [...readable.keys()], reader, validateCondition, matches,
    forceable: [...targets.keys()],
    encode(name: string, value: unknown) {
      const target = targets.get(name);
      if (!target) throw new Error("Choose a forceable variable from this program.");
      return encodeForce(target, value);
    },
  });
}
