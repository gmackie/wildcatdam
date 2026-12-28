import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { compileToBinary } from "../vendor/zplc/compiler.js";
import { createWatch, type Value } from "../src/debug.ts";
import { cooler, type ProcessState } from "../src/models.ts";
import { createZplc, type Checkpoint } from "../src/zplc.ts";

function compile(source: string) {
  const { debugMap } = compileToBinary(source, { generateDebugMap: true });
  return createWatch(debugMap, source);
}

test("bound readers follow live packed bits, timers and all four memory regions", () => {
  const source = `TYPE Mode : (Idle, Active := 7); END_TYPE
PROGRAM Main
VAR CONSTANT threshold : INT := 2; END_VAR
VAR RETAIN ticks : UDINT; END_VAR
VAR
  gate AT %IX0.0 : BOOL;
  door AT %IX0.1 : BOOL;
  uptime AT %ID1021 : UDINT;
  drive AT %QX1.5 : BOOL;
  samples : ARRAY[-1..0] OF DINT;
  status : Mode;
  msg : STRING[8] := 'Héllo';
  wide : WSTRING[6] := "Hiα";
  delay : TON;
END_VAR
ticks := ticks + 1;
status := Active;
samples[-1] := -42;
delay(IN := gate, PT := T#1s);
drive := delay.Q;
END_PROGRAM`;
  const runtime = createZplc(new WebAssembly.Module(readFileSync(new URL("../vendor/zplc/runtime.wasm", import.meta.url))));
  const plc = runtime.compile(source, cooler);
  const { watch } = plc;
  const state: ProcessState & Checkpoint = { tables: structuredClone(cooler.initial), memory: {}, ticks: 0 };
  plc.scan(state);
  state.ticks++;
  plc.scan(state);
  const snapshot = watch(state);
  const input = state.plcInputs!;
  const image = state.plc!;
  const memory = {
    input, output: image.subarray(0, 4096), work: image.subarray(4096, 12288), retain: image.subarray(12288),
  };
  const readers = new Map(watch.watchable.map(name => [name, watch.reader(name, memory)]));
  const get = (name: string) => readers.get(name)!();
  assert.ok(readers.has("threshold") && !watch.forceable.includes("threshold"));
  assert.ok(readers.has("uptime") && !watch.forceable.includes("uptime"));
  for (const { name, value } of snapshot.variables) assert.equal(get(name), value, name);
  assert.equal(get("samples[-1]"), -42);
  assert.equal(get("ticks"), 2);
  assert.equal(get("drive"), true);
  assert.equal(get("status"), "Active");
  assert.equal(get("msg"), "Héllo");
  assert.equal(get("wide"), "Hiα");
  assert.ok(watch.matches(watch.validateCondition({ name: "delay.ET", op: ">=", other: "uptime" }), get));
  input[0] = 2;
  memory.output[1] = 1;
  assert.equal(get("gate"), false);
  assert.equal(get("door"), true);
  assert.equal(get("drive"), false);
  assert.throws(() => watch.reader("drive", { ...memory, output: new Uint8Array(1) }));
  assert.throws(() => watch.reader("unknown", memory));
});

test("numeric conditions preserve 64-bit order, cross-type equality and REAL precision", () => {
  const watch = compile(`PROGRAM Main
VAR a : ULINT; b : LINT; c : INT; d : LREAL; r : REAL; END_VAR END_PROGRAM`);
  const values: Record<string, Value> = { a: "9007199254740993", b: "9007199254740992", c: 10,
    d: 9007199254740992, r: Math.fround(0.1) };
  const matches = (input: unknown) => watch.matches(watch.validateCondition(input), name => values[name]);
  assert.ok(matches({ name: "a", op: ">", other: "b" }));
  assert.ok(matches({ name: "a", op: "<>", other: "d" }));
  assert.ok(matches({ name: "b", op: "=", other: "d" }));
  assert.ok(matches({ name: "a", op: ">=", value: "9007199254740993" }));
  assert.ok(matches({ name: "c", op: "<", value: "11" }));
  assert.ok(matches({ name: "r", op: "=", value: "0.1" }));
  assert.ok(!matches({ name: "a", op: "<=", value: "9007199254740992" }));
  values.b = "-12";
  assert.ok(matches({ name: "b", op: "<", other: "a" }));
  assert.ok(matches({ name: "b", op: ">", value: "-20" }));
  values.b = null;
  assert.ok(!matches({ name: "b", op: "<>", other: "a" }));
});

test("conditions use canonical enum labels and bounded, case-sensitive text", () => {
  const watch = compile(`TYPE Mode : (Idle, Active := 7); END_TYPE
PROGRAM Main
VAR status : Mode; requested : Mode; note : STRING[4]; wide : WSTRING[4]; large : STRING[256]; END_VAR
END_PROGRAM`);
  assert.deepEqual(watch.watchable, ["status", "requested", "note", "wide"]);
  assert.deepEqual(watch.validateCondition({ name: "status", op: "=", value: "active" }),
    { name: "status", op: "=", value: "Active" });
  const values: Record<string, Value> = { status: "Active", requested: "Idle", note: "Hi", wide: "Hi" };
  const matches = (input: unknown) => watch.matches(watch.validateCondition(input), name => values[name]);
  assert.ok(matches({ name: "status", op: "<>", other: "requested" }));
  assert.ok(matches({ name: "note", op: "=", other: "wide" }));
  assert.ok(!matches({ name: "note", op: "=", value: "hi" }));
  values.wide = "Hiα";
  assert.ok(matches({ name: "wide", op: "=", value: "Hiα" }));
  values.note = "";
  assert.ok(matches({ name: "note", op: "=", value: "" }));
  assert.throws(() => watch.validateCondition({ name: "note", op: "=", value: "Hiα" }));
  assert.throws(() => watch.validateCondition({ name: "wide", op: "<>", value: "12345" }));
});

test("reject malformed conditions, incompatible types and out-of-range literals", () => {
  const watch = compile(`TYPE Mode : (Idle, Active); END_TYPE
TYPE Phase : (Ready, Done); END_TYPE
PROGRAM Main VAR n : UINT; status : Mode; stage : Phase; gate : BOOL; msg : STRING; END_VAR END_PROGRAM`);
  const valid = { name: "n", op: "=", value: 1 };
  for (const invalid of [
    null, [], "n = 1", {}, { name: "n", op: "=" }, { ...valid, other: "n" }, { ...valid, extra: true },
    { ...valid, name: "missing" }, { name: "n", op: "=", other: "missing" }, { ...valid, op: "==" },
    { ...valid, value: 65536 }, { ...valid, value: "1 + 1" }, { ...valid, value: false },
    { name: "gate", op: "=", value: "false" }, { name: "gate", op: "<", value: true },
    { name: "gate", op: "=", other: "n" }, { name: "msg", op: ">", value: "Hi" },
    { name: "status", op: ">=", value: "Idle" }, { name: "status", op: "=", value: 0 },
    { name: "status", op: "=", other: "stage" }, { name: "msg", op: "=", other: "status" },
  ]) assert.throws(() => watch.validateCondition(invalid), JSON.stringify(invalid));
});

test("mixed AND and OR groups short-circuit in order against fresh typed values", () => {
  const watch = compile(`PROGRAM Main
VAR enabled : BOOL; n : ULINT; threshold : LINT; alarm : BOOL; END_VAR END_PROGRAM`);
  const condition = watch.validateCondition({ op: "AND", conditions: [
    { name: "enabled", op: "=", value: true },
    { op: "OR", conditions: [
      { name: "n", op: ">", other: "threshold" },
      { name: "alarm", op: "=", value: true },
    ] },
  ] });
  const values: Record<string, Value> = {
    enabled: false, n: "9007199254740993", threshold: "9007199254740992", alarm: true,
  };
  function check(expected: boolean, names: string[]) {
    const reads: string[] = [];
    assert.equal(watch.matches(condition, name => { reads.push(name); return values[name]; }), expected);
    assert.deepEqual(reads, names);
  }
  check(false, ["enabled"]);
  values.enabled = true;
  check(true, ["enabled", "n", "threshold"]);
  values.n = values.threshold;
  check(true, ["enabled", "n", "threshold", "alarm"]);
  values.alarm = false;
  check(false, ["enabled", "n", "threshold", "alarm"]);
  values.n = null;
  values.alarm = true;
  check(true, ["enabled", "n", "threshold", "alarm"]);
});

test("group shape, nesting depth and the total number of comparisons are bounded", () => {
  const watch = compile("PROGRAM Main VAR n : UINT; END_VAR END_PROGRAM");
  const leaf = { name: "n", op: "=", value: 1 };
  const group = (...conditions: unknown[]) => ({ op: "AND", conditions });
  const pair = group(leaf, leaf);
  for (const malformed of [
    group(), group(leaf), { op: "AND" }, { op: "OR", conditions: leaf }, { ...pair, op: "XOR" },
    { ...pair, op: "and" }, { ...pair, name: "n" }, { ...pair, value: 1 }, { ...pair, extra: true },
    group(leaf, null), group(leaf, [leaf]), group(leaf, "n = 1"),
  ]) assert.throws(() => watch.validateCondition(malformed), JSON.stringify(malformed));
  const fourLevels = group(leaf, group(leaf, group(leaf, pair)));
  assert.deepEqual(watch.validateCondition(fourLevels), fourLevels);
  assert.throws(() => watch.validateCondition(group(leaf, fourLevels)), /4 levels/);
  const sixteen = group(...Array(8).fill(pair));
  assert.deepEqual(watch.validateCondition(sixteen), sixteen);
  assert.throws(() => watch.validateCondition(group(sixteen, leaf)), /16 comparisons/);
});

test("nested groups normalize typed operands and report the invalid comparison in display order", () => {
  const watch = compile(`TYPE Mode : (Idle, Active); END_TYPE
PROGRAM Main VAR n : UINT; status : Mode; enabled : BOOL; END_VAR END_PROGRAM`);
  const enabled = { name: "enabled", op: "=", value: true };
  const validate = (last: unknown) => watch.validateCondition({ op: "OR", conditions: [
    enabled, { op: "AND", conditions: [{ name: "n", op: ">=", value: "2" }, last] },
  ] });
  assert.deepEqual(validate({ name: "status", op: "=", value: "active" }), {
    op: "OR", conditions: [enabled, { op: "AND", conditions: [
      { name: "n", op: ">=", value: 2 }, { name: "status", op: "=", value: "Active" },
    ] }],
  });
  assert.throws(() => validate({ name: "n", op: ">", value: -1 }), /Comparison 3 .*65535/);
  assert.throws(() => validate({ name: "n", op: "=", other: "enabled" }), /Comparison 3 .*compatible/);
  assert.throws(() => validate({ name: "unknown", op: "=", value: true }), /Comparison 3 .*watchable/);
});
