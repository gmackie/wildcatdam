import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { compileToBinary } from "../vendor/zplc/compiler.js";
import { createWatch } from "../src/debug.ts";
import { loadModels } from "../src/scenarios.ts";
import { createZplc, type Checkpoint } from "../src/zplc.ts";
import type { ProcessState } from "../src/models.ts";

const config = readFileSync(new URL("../../config.yaml", import.meta.url), "utf8");
const model = loadModels(config).get("cooler")!;
const runtime = createZplc(new WebAssembly.Module(readFileSync(new URL("../vendor/zplc/runtime.wasm", import.meta.url))));

function fixture(program: string) {
  const { zplcFile } = compileToBinary(program, { generateDebugMap: true });
  assert.deepEqual(zplcFile, compileToBinary(program).zplcFile);
  const { watch, scan } = runtime.compile(program, model);
  const state: ProcessState & Checkpoint = { tables: structuredClone(model.initial), memory: {}, ticks: 0 };
  function step() {
    scan(state);
    state.ticks++;
    return Object.fromEntries(watch(state).variables.map(v => [v.name, v.value]));
  }
  return { watch, step, state };
}

test("watch addresses, lines and bit masks come from the program's debug map", () => {
  const { watch, step, state } = fixture(`PROGRAM Chamber
VAR
  enabled AT %IX0.0 : BOOL;
  opened AT %IX0.1 : BOOL;
  temperature AT %IW1 : UINT;
  run AT %QX0.0 : BOOL;
  alert AT %QX0.1 : BOOL;
  flag AT %MX17.4 : BOOL;
END_VAR
run := FALSE;
alert := TRUE;
flag := alert;
END_PROGRAM`);
  assert.ok(watch(state).variables.every(v => v.value === null));
  step();
  const bytes = Uint8Array.of(17, 1, 0, 12, 0);
  const scan = watch({ plc: state.plc, plcInputs: bytes.subarray(1) });
  assert.deepEqual(scan, watch(state));
  assert.equal(scan.truncated, false);
  assert.deepEqual(scan.variables, [
    { name: "enabled", type: "BOOL", line: 3, area: "input", address: "%IX0.0", value: true },
    { name: "opened", type: "BOOL", line: 4, area: "input", address: "%IX0.1", value: false },
    { name: "temperature", type: "UINT", line: 5, area: "input", address: "%IW1", value: 12 },
    { name: "run", type: "BOOL", line: 6, area: "output", address: "%QX0.0", value: false },
    { name: "alert", type: "BOOL", line: 7, area: "output", address: "%QX0.1", value: true },
    { name: "flag", type: "BOOL", line: 8, area: "local", address: "%MX17.4", value: true },
  ]);
  const stale = watch({ plc: state.plc });
  assert.deepEqual(stale.variables.map(v => v.value), [null, null, null, false, true, true]);
});

test("watch global, local and retained scalar values without losing precision", () => {
  const { watch, step, state } = fixture(`VAR_GLOBAL total : UINT := 50123; END_VAR
PROGRAM Main
VAR RETAIN scans : DINT := -30; END_VAR
VAR
  reading : REAL := -3.5;
  precise : LREAL := 0.25;
  big : LINT := -9007199254740993;
  unsigned : ULINT := 18446744073709551615;
  narrow : SINT := -42;
  wordbits : DWORD := 4294967295;
  duration : TIME := T#49d;
  msg : STRING[8] := 'Héllo';
  wide : WSTRING[6] := "Hiα";
END_VAR
scans := scans + 1;
END_PROGRAM`);
  assert.deepEqual(step(), {
    total: 50123, scans: -29, reading: -3.5, precise: 0.25, big: "-9007199254740993",
    unsigned: "18446744073709551615", narrow: -42, wordbits: 4294967295, duration: 4233600000,
    msg: "Héllo", wide: "Hiα",
  });
  const first = watch(state);
  assert.equal(first.variables.find(v => v.name === "scans")?.area, "retain");
  assert.equal(first.variables.find(v => v.name === "total")?.area, "local");
  assert.equal(step().scans, -28);
  assert.equal(first.variables.find(v => v.name === "scans")?.value, -29);
});

test("timers and counters expose their public fields in the saved scan", () => {
  const { watch, step, state } = fixture(`PROGRAM Main
VAR delay : TON; cycles : CTU; END_VAR
delay(IN := TRUE, PT := T#2s);
cycles(CU := delay.Q, R := FALSE, PV := 3);
END_PROGRAM`);
  const first = step();
  assert.equal(first["delay.ET"], 0);
  assert.equal(first["delay.Q"], false);
  assert.equal(first["cycles.CV"], 0);
  assert.equal(step()["delay.ET"], 1000);
  const third = step();
  assert.equal(third["delay.Q"], true);
  assert.equal(third["delay.ET"], 2000);
  assert.equal(third["cycles.CV"], 1);
  assert.equal(watch(state).variables.find(v => v.name === "delay.ET")?.type, "TIME");
  assert.ok(Object.keys(third).every(name => !name.includes("._")));
});

test("expand direct struct fields and array indices in storage order", () => {
  const { step } = fixture(`TYPE Reading : STRUCT ok : BOOL; count : INT; END_STRUCT END_TYPE
PROGRAM Main
VAR probe : Reading; samples : ARRAY[-1..0, 2..3] OF INT; END_VAR
probe.ok := TRUE;
probe.count := -12;
samples[0,2] := 198;
END_PROGRAM`);
  assert.deepEqual(step(), {
    "probe.ok": true, "probe.count": -12,
    "samples[-1,2]": 0, "samples[-1,3]": 0, "samples[0,2]": 198, "samples[0,3]": 0,
  });
});

test("enum constants are labels rather than live memory slots", () => {
  const { step } = fixture(`TYPE Mode : (LOW, HIGH); END_TYPE
PROGRAM Main VAR chosen : Mode; END_VAR chosen := HIGH; END_PROGRAM`);
  assert.deepEqual(step(), { chosen: "HIGH" });
});

test("missing images and unsupported types cannot expose unrelated bytes", () => {
  assert.deepEqual(createWatch(undefined)({}), { variables: [], truncated: false });
  const watch = createWatch({ programName: "Main", pou: { Main: { vars: {
    invalid: { addr: 4095, type: "WORD", region: "IPI", size: 2 },
    nested: { addr: 8192, type: "Group", region: "WORK", size: 16 },
    end: { addr: 4099, type: "BYTE", region: "OPI", size: 1 },
    header: { addr: 4096, type: "STRING", region: "OPI", size: 6 },
  } } } });
  assert.deepEqual(watch({ plc: Uint8Array.of(200, 0, 1, 0, 65, 0) }).variables.map(v => v.value), [null, 0, null]);
  assert.ok(watch({ plc: Uint8Array.of(1) }).variables.every(v => v.value === null));
});

test("limit expansion of large arrays and repeated long variable names", () => {
  for (const name of ["samples", "s".repeat(100)]) {
    const { debugMap } = compileToBinary(`PROGRAM P VAR ${name}: ARRAY[1..2048] OF INT; END_VAR END_PROGRAM`,
      { generateDebugMap: true });
    const result = createWatch(debugMap)({});
    assert.ok(result.truncated);
    assert.equal(result.variables[0].name, name + "[1]");
    if (name === "samples") assert.equal(result.variables.length, 512);
    else assert.ok(result.variables.length < 512);
  }
});
