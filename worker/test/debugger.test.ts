import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { debugStatus } from "../src/debugger.ts";
import { exampleLadder, type Ladder } from "../src/ladder.ts";
import { advance, compileScenario, loadModels, start, validateDefinition, type Scenario } from "../src/scenarios.ts";
import { createZplc } from "../src/zplc.ts";
import manifest from "../vendor/zplc/runtime.json" with { type: "json" };

const models = loadModels(readFileSync(new URL("../../config.yaml", import.meta.url), "utf8"));
const wasm = new WebAssembly.Module(readFileSync(new URL("../vendor/zplc/runtime.wasm", import.meta.url)));
const runtime = createZplc(wasm);

function room(source: string | Ladder, engine = runtime) {
  const code = typeof source === "string" ? { program: source } : { ladder: source };
  const definition = validateDefinition({ unit: 7, name: "Room", model: "cooler", ...code }, models);
  return compileScenario(definition, models.get("cooler")!, engine);
}

function debug(plc: Scenario, state = start(plc, 0, true)) {
  const inspect = () => plc.debug!(state);
  const values = () => Object.fromEntries(inspect().variables.map(v => [v.name, v.value]));
  const point = (position: number, enabled = true, condition?: unknown) =>
    plc.configureDebug!(state, { action: "breakpoint", position, enabled, condition });
  const watch = (name: string, enabled = true) => plc.configureDebug!(state, { action: "watchpoint", name, enabled });
  const force = (name: string, value: unknown) => plc.configureDebug!(state, { action: "force", name, value });
  function step(next = false) {
    plc.step(state, next);
    assert.equal(state.fault, undefined);
    return inspect().stoppedAt;
  }
  return { state, inspect, values, point, watch, force, step };
}

test("conditions compare the current operands on every visit, including loop back edges and explicit steps", () => {
  const plc = room(`PROGRAM Main
VAR n : INT; limit : INT := 2; total : INT; END_VAR
n := 0;
WHILE n < 4 DO
  total := total + n;
  n := n + 1;
END_WHILE;
END_PROGRAM`);
  const { state, inspect, values, point, step } = debug(plc);
  const condition = { name: "n", op: ">=", other: "limit" };
  point(5, true, condition);
  point(6, true, { name: "total", op: ">", value: "90" });
  assert.equal(step(), 5);
  assert.deepEqual(values(), { n: 2, limit: 2, total: 1 });
  assert.deepEqual(inspect().condition, { position: 5, ...condition });
  assert.equal(step(true), 6);
  assert.equal(inspect().condition, undefined);
  assert.equal(step(), 5);
  assert.equal(values().n, 3);
  point(5, false);
  assert.deepEqual(inspect().condition, { position: 5, ...condition });
  assert.equal(step(), undefined);
  assert.equal(state.ticks, 1);
  assert.equal(values().total, 6);
  assert.deepEqual(inspect().conditions, [{ position: 6, name: "total", op: ">", value: 90 }]);
  point(6);
  assert.deepEqual(inspect().conditions, []);
  assert.equal(step(), 6);
  assert.equal(values().n, 0);
});

test("nested comparisons recheck both OR branches and the outer AND on each loop visit", () => {
  const plc = room(`PROGRAM Main
VAR n : INT; limit : INT := 2; END_VAR
n := 0;
WHILE n < 5 DO
  n := n + 1;
END_WHILE;
END_PROGRAM`);
  const { state, inspect, values, point, force, step } = debug(plc);
  const condition = { op: "AND", conditions: [
    { op: "OR", conditions: [{ name: "n", op: "<=", value: 1 }, { name: "n", op: "=", other: "limit" }] },
    { name: "n", op: ">", value: 0 },
  ] };
  point(5, true, condition);
  force("limit", 3);
  for (const n of [1, 3]) {
    assert.equal(step(), 5);
    assert.equal(values().n, n);
    assert.deepEqual(inspect().condition, { position: 5, ...condition });
  }
  assert.equal(step(), undefined);
  assert.equal(values().n, 5);
  assert.equal(state.ticks, 1);
});

test("ladder groups reject hidden operands in nested branches without replacing the saved breakpoint", () => {
  const { point, watch, inspect, step } = debug(room(exampleLadder("cooler")));
  const warm = { name: "temperature", op: ">", other: "setpoint" };
  const ready = { name: "demand.Q", op: "=", value: true };
  const condition = { op: "AND", conditions: [warm, ready] };
  point(2, true, condition);
  for (const hidden of [{ ...ready, name: "_ld0_in" }, { name: "enabled", op: "=", other: "_ld0_in" }]) {
    assert.throws(() => point(2, true, { op: "OR", conditions: [
      warm, { op: "AND", conditions: [ready, hidden] },
    ] }), /watchable/);
  }
  assert.deepEqual(inspect().conditions, [{ position: 2, ...condition }]);
  watch("demand.Q");
  assert.equal(step(), undefined);
  assert.equal(step(), undefined);
  assert.equal(step(), 1);
  assert.equal(inspect().changedBy, "write");
  assert.equal(step(), 2);
  assert.deepEqual(inspect().condition, { position: 2, ...condition });
});

test("an always-false breakpoint inside a loop still exhausts the scan watchdog", () => {
  const plc = room(`PROGRAM Main
VAR n : UINT; END_VAR
WHILE n < 5000 DO
  n := n + 1;
END_WHILE;
END_PROGRAM`);
  for (const watching of [false, true]) {
    const { state, point, watch, values } = debug(plc);
    point(4, true, { name: "n", op: ">", value: 5000 });
    if (watching) {
      watch("n");
      plc.step(state);
      assert.equal(values().n, 1);
      watch("n", false);
    }
    plc.step(state);
    assert.match(state.fault!, /watchdog/);
    assert.equal(state.stop, undefined);
    assert.equal(state.ticks, 0);
    assert.equal(values().n, null);
  }
});

test("watchpoints catch transient and final writes, ignore initialization and same-value stores, and resume once", () => {
  const source = `PROGRAM Main
VAR n : INT := 5; q AT %QX0.0 : BOOL; END_VAR
n := 5;
n := n + 1;
q := n = 6;
n := 5;
END_PROGRAM`;
  const plc = room(source);
  const d = debug(plc, start(plc, 0));
  d.watch("n");
  d.point(5, true, { name: "n", op: "=", value: 6 });
  advance(plc, d.state, 60_000);
  assert.equal(d.state.paused, true);
  assert.equal(d.inspect().stoppedAt, 4);
  assert.deepEqual(d.inspect().changes, [{ name: "n", before: 5, after: 6 }]);
  assert.equal(d.values().q, false);
  assert.deepEqual(debugStatus(d.state), { breakpoints: 1, forces: 0, watchpoints: 1, changedBy: "write", stoppedAt: 4 });
  const other = debug(plc);
  other.force("n", 100);
  other.step();
  const restored = debug(room(source, createZplc(wasm)), structuredClone(d.state));
  for (const device of [d, restored]) {
    assert.equal(device.step(), 5); // adjacent PC breakpoint still visited
    assert.deepEqual(device.inspect().condition, { position: 5, name: "n", op: "=", value: 6 });
    assert.equal(device.inspect().changes, undefined);
    assert.equal(device.step(), 6);
    assert.deepEqual(device.inspect().changes, [{ name: "n", before: 6, after: 5 }]);
    assert.equal(device.values().q, true);
    assert.equal(device.state.tables.discrete_inputs[0], 0);
    assert.equal(device.state.ticks, 0);
    device.watch("n", false);
    assert.equal(device.inspect().changes?.[0].after, 5);
    assert.equal(device.step(), undefined);
    assert.equal(device.state.ticks, 1);
    assert.equal(device.state.tables.discrete_inputs[0], 1);
  }
  assert.deepEqual(restored.inspect(), d.inspect());
});

test("watchpoints use effective samples and held values, even when changing a force at a stop", () => {
  const plc = room(`PROGRAM Main
VAR target AT %IW3 : UINT; q AT %QX0.0 : BOOL; n : UINT; END_VAR
n := target;
q := target > 5;
END_PROGRAM`);
  const { state, point, watch, inspect, force, values, step } = debug(plc);
  watch("target");
  watch("q");
  assert.equal(step(), undefined); // first sample is the baseline
  assert.equal(state.ticks, 1);
  state.tables.holding_registers[0] = 8;
  force("n", 45);
  point(3, true, { name: "target", op: ">", value: 5 });
  assert.equal(step(), undefined);
  assert.equal(inspect().changedBy, "sample");
  assert.deepEqual(inspect().changes, [{ name: "target", before: 4, after: 8 }]);
  assert.equal(state.ticks, 1);
  assert.equal(step(), 3);
  state.tables.holding_registers[0] = 12;
  force("target", 2);
  force("q", true);
  assert.equal(step(), 3);
  assert.equal(inspect().changedBy, "force");
  assert.deepEqual(inspect().changes, [{ name: "target", before: 8, after: 2 }, { name: "q", before: false, after: true }]);
  assert.equal(step(), undefined); // attempted write to forced q is invisible
  assert.equal(state.ticks, 2);
  assert.equal(values().q, true);
  assert.equal(step(), undefined);
  assert.equal(state.ticks, 3);
  assert.equal(values().target, 2);
  plc.configureDebug!(state, { action: "releaseAll" });
  step();
  assert.deepEqual(inspect().changes, [{ name: "target", before: 2, after: 12 }]);
  assert.equal(step(), 3);
});

test("next line after a post-write stop and a force stop visits the adjacent line", () => {
  const plc = room(`PROGRAM Main
VAR n : UINT; m : UINT; END_VAR
n := n + 1;
m := n;
END_PROGRAM`);
  const { watch, force, point, inspect, step, state } = debug(plc);
  watch("n");
  watch("m");
  point(4, true, { name: "n", op: ">", value: 0 });
  assert.equal(step(), 3);
  force("m", 100);
  step();
  assert.equal(inspect().changedBy, "force");
  assert.equal(step(true), 4);
  assert.deepEqual(inspect().condition, { position: 4, name: "n", op: ">", value: 0 });
  assert.equal(step(), undefined);
  assert.equal(state.ticks, 1);
});

test("ladder watches report the writing rung and a conditional break sees the timer before rung 2", () => {
  const plc = room(exampleLadder("cooler"));
  const { inspect, point, watch, state, step } = debug(plc);
  assert.ok(inspect().watchable.every(name => !name.startsWith("_ld")));
  assert.throws(() => watch("_ld0_in"), /watchable/);
  assert.throws(() => point(2, true, { name: "enabled", op: "=", other: "_ld0_in" }), /watchable/);
  assert.throws(() => point(2, true, { name: "_ld0_in", op: "=", value: true }), /watchable/);
  point(2, true, { name: "demand.Q", op: "=", value: true });
  watch("demand.Q");
  watch("run_compressor");
  step();
  step();
  assert.equal(state.ticks, 2);
  assert.equal(step(), 1);
  assert.deepEqual(inspect().power, []);
  assert.deepEqual(inspect().changes, [{ name: "demand.Q", before: false, after: true }]);
  assert.equal(step(), 2);
  assert.deepEqual(inspect().condition, { position: 2, name: "demand.Q", op: "=", value: true });
  assert.equal(inspect().power!.length, 1);
  assert.equal(step(), 2);
  assert.equal(inspect().changes?.[0].name, "run_compressor");
  assert.equal(step(), undefined);
  assert.equal(state.tables.discrete_inputs[0], 1);
});

test("text changes with the same length and packed aliases stop on the exact write", () => {
  const plc = room(`PROGRAM Main
VAR s : STRING[8] := 'hello'; q AT %QX0.0 : BOOL; bits AT %QB0 : BYTE; END_VAR
s := 'hellO';
q := TRUE;
END_PROGRAM`);
  const { watch, step, inspect } = debug(plc);
  for (const name of ["s", "q", "bits"]) watch(name);
  assert.equal(step(), 3);
  assert.deepEqual(inspect().changes, [{ name: "s", before: "hello", after: "hellO" }]);
  assert.equal(step(), 4);
  assert.deepEqual(inspect().changes, [
    { name: "q", before: false, after: true }, { name: "bits", before: 0, after: 1 },
  ]);
  assert.equal(step(), undefined);
  assert.equal(step(), undefined);
});

test("invalid changes leave conditions and watchpoints intact and the two clear actions are independent", () => {
  const plc = room(`PROGRAM Main
VAR n : INT; slots : ARRAY[0..16] OF UINT; END_VAR
n := 1;
END_PROGRAM`);
  const { state, point, inspect, watch } = debug(plc);
  point(3, true, { name: "n", op: "=", value: "9" });
  for (let i = 0; i < 16; i++) watch(`slots[${i}]`);
  const full = inspect();
  watch("slots[0]");
  assert.throws(() => watch("slots[16]"), /16 watchpoints/);
  assert.throws(() => watch("unknown"), /watchable/);
  assert.throws(() => watch("n", "yes" as unknown as boolean), /watchpoint/);
  assert.throws(() => point(3, true, null));
  assert.throws(() => point(3, true, { name: "n", op: "=", value: 65535 }));
  assert.deepEqual(inspect(), full);
  plc.configureDebug!(state, { action: "clearWatchpoints" });
  assert.deepEqual(inspect().conditions, full.conditions);
  watch("n");
  plc.configureDebug!(state, { action: "clearBreakpoints" });
  assert.deepEqual(inspect().watchpoints, ["n"]);
  assert.deepEqual(inspect().conditions, []);
  assert.deepEqual(inspect().breakpoints, []);
});

test("breakpoints stop before statements, next steps to an unmarked line, and a scan commits once", () => {
  const plc = room(`PROGRAM Main
VAR n : UINT; q AT %QX0.0 : BOOL; END_VAR
n := n + 1;
q := n = 1;
n := n + 10;
END_PROGRAM`);
  const { state, inspect, point, values, step } = debug(plc, start(plc, 0));
  assert.deepEqual(inspect().breakable, [3, 4, 5]);
  assert.throws(() => point(2), /executable/);
  point(5);
  point(3);
  point(3);
  assert.deepEqual(inspect().breakpoints, [3, 5]);
  advance(plc, state, 60000);
  assert.equal(state.paused, true);
  assert.deepEqual(debugStatus(state), { breakpoints: 2, forces: 0, stoppedAt: 3 });
  assert.deepEqual(values(), { n: 0, q: false });
  assert.equal(step(true), 4);
  assert.deepEqual(values(), { n: 1, q: false });
  assert.equal(step(), 5);
  assert.deepEqual(values(), { n: 1, q: true });
  assert.equal(state.plc, undefined);
  assert.equal(state.ticks, 0);
  assert.deepEqual(state.history, [12]);
  assert.equal(state.tables.discrete_inputs[0], 0);
  point(5, false);
  assert.equal(step(), undefined);
  assert.equal(state.ticks, 1);
  assert.deepEqual(state.history, [12, 10]);
  assert.equal(state.tables.discrete_inputs[0], 1);
  assert.equal(step(), 3);
  assert.deepEqual(values(), { n: 11, q: true });
  plc.configureDebug!(state, { action: "clearBreakpoints" });
  assert.equal(step(), undefined);
  assert.equal(debugStatus(state), undefined);
  assert.deepEqual(values(), { n: 22, q: false });
});

test("loop back edges revisit breakpoints and IF jumps only stop on the taken branch", () => {
  const plc = room(`PROGRAM Main
VAR i : UINT; total : UINT; END_VAR
i := 0;
WHILE i < 2 DO
  IF i = 1 THEN
    total := total + 10;
  ELSE
    total := total + 1;
  END_IF;
  i := i + 1;
END_WHILE;
END_PROGRAM`);
  const { point, step, values } = debug(plc);
  for (const line of [4, 5, 6, 8]) point(line);
  assert.deepEqual(Array.from({ length: 8 }, () => step()), [4, 5, 8, 4, 5, 6, 4, undefined]);
  assert.deepEqual(values(), { i: 2, total: 11 });
  const single = debug(plc);
  assert.deepEqual(Array.from({ length: 11 }, () => single.step(true)), [3, 4, 5, 8, 10, 4, 5, 6, 10, 4, undefined]);
  assert.deepEqual(single.values(), values());
});

test("a stopped scan restores its locals, inputs and clock after another unit and a runtime restart", () => {
  const source = `PROGRAM Main
VAR target AT %IW3 : UINT; a : UINT; b : UINT; delay : TON; END_VAR
a := a + target;
b := a + target;
delay(IN := TRUE, PT := T#3s);
END_PROGRAM`;
  const plc = room(source);
  const first = debug(plc);
  first.step();
  first.point(4);
  assert.equal(first.step(), 4);
  first.state.tables.holding_registers[0] = 100;
  const other = debug(plc);
  other.force("target", 8);
  for (let i = 0; i < 6; i++) other.step();
  assert.equal(other.values().a, 48);
  assert.equal(first.values().a, 8);
  const restored = debug(room(source, createZplc(wasm)), structuredClone(first.state));
  room(models.get("cooler")!.controller.info.program);
  for (const device of [first, restored]) {
    assert.equal(device.step(), undefined);
    assert.equal(device.values().target, 4);
    assert.equal(device.values().b, 12);
    assert.equal(device.values()["delay.ET"], 1000);
    assert.equal(device.step(), 4);
    assert.equal(device.values().a, 108);
  }
  assert.deepEqual(restored.inspect(), first.inspect());
});

test("resume inside a function preserves the return address and the caller's expression", () => {
  const source = `FUNCTION AddOne : INT
VAR_INPUT value : INT; END_VAR
AddOne := value + 1;
END_FUNCTION
PROGRAM Main
VAR n : INT; END_VAR
n := 3;
n := n * 4 + AddOne(n);
END_PROGRAM`;
  const first = debug(room(source));
  first.point(3);
  assert.equal(first.step(), 3);
  assert.equal(first.values().n, 3);
  const restored = debug(room(source, createZplc(wasm)), structuredClone(first.state));
  assert.equal(restored.step(), undefined);
  assert.equal(restored.values().n, 16);
});

test("the scan watchdog accumulates work across stops and rolls back a resumed fault", () => {
  const plc = room(`PROGRAM Main
VAR door AT %IX0.1 : BOOL; q AT %QX0.0 : BOOL; n : UINT; i : UINT; END_VAR
q := NOT q;
IF door THEN
  n := 0;
  WHILE n < 8 DO
    i := 0;
    WHILE i < 100 DO
      i := i + 1;
    END_WHILE;
    n := n + 1;
  END_WHILE;
END_IF;
END_PROGRAM`);
  const { state, point, step, values } = debug(plc);
  step();
  const good = values();
  state.tables.coils[1] = 1;
  const prior = structuredClone(state);
  point(7);
  assert.equal(step(), 7);
  assert.equal(values().q, false);
  assert.equal(step(), 7);
  assert.equal(values().n, 1);
  for (let i = 0; i < 8 && !state.fault; i++) plc.step(state);
  assert.match(state.fault!, /watchdog/);
  assert.equal(state.stop, undefined);
  assert.equal(state.paused, true);
  assert.deepEqual(values(), good);
  for (const key of ["ticks", "history", "tables", "plc", "plcInputs"] as const) assert.deepEqual(state[key], prior[key]);
});

test("numeric and packed input forces change execution without mutating live controls", () => {
  const plc = room(`PROGRAM Main
VAR enabled AT %IX0.0 : BOOL; target AT %IW3 : UINT; n : UINT; q AT %QX0.0 : BOOL; END_VAR
n := 2;
q := enabled AND (n > target);
END_PROGRAM`);
  const { state, point, force, inspect, step, values } = debug(plc);
  point(4);
  force("n", "9");
  force("target", 8);
  force("enabled", false);
  assert.ok(inspect().forces.every(f => f.pending));
  assert.equal(step(), 4);
  assert.deepEqual(values(), { enabled: false, target: 8, n: 9, q: false });
  assert.ok(inspect().forces.every(f => !f.pending));
  assert.equal(state.tables.coils[0], 1);
  assert.equal(state.tables.holding_registers[0], 4);
  plc.configureDebug!(state, { action: "release", name: "enabled" });
  force("target", 10);
  assert.equal(values().target, 8);
  assert.equal(step(), undefined);
  assert.deepEqual(values(), { enabled: true, target: 10, n: 9, q: false });
  plc.configureDebug!(state, { action: "release", name: "target" });
  assert.equal(step(), 4);
  assert.equal(values().target, 4);
  assert.equal(step(), undefined);
  assert.equal(state.tables.discrete_inputs[0], 1);
  plc.configureDebug!(state, { action: "releaseAll" });
  assert.equal(values().n, 9);
  assert.equal(step(), 4);
  assert.equal(values().n, 2);
  assert.equal(step(), undefined);
  assert.equal(state.tables.discrete_inputs[0], 0);
});

test("packed outputs are held through stores and reads while adjacent bits stay writable", () => {
  const plc = room(`PROGRAM Main
VAR q AT %QX0.0 : BOOL; copy AT %QX0.1 : BOOL; flag AT %QX0.2 : BOOL; byteOut AT %QB0 : BYTE; END_VAR
q := FALSE;
copy := q;
flag := NOT flag;
END_PROGRAM`);
  const { state, point, force, inspect, step, values } = debug(plc);
  force("q", true);
  assert.throws(() => force("byteOut", 0), /overlaps/);
  assert.deepEqual(inspect().forces, [{ name: "q", value: true, pending: true }]);
  step();
  assert.deepEqual(values(), { q: true, copy: true, flag: true, byteOut: 7 });
  assert.equal(state.tables.discrete_inputs[0], 1);
  step();
  assert.equal(values().byteOut, 3);
  force("copy", false);
  step();
  assert.equal(values().byteOut, 5);
  point(3);
  assert.equal(step(), 3);
  const reset = debug(plc);
  assert.equal(debugStatus(reset.state), undefined);
  assert.equal(reset.step(), undefined);
  assert.equal(reset.values().byteOut, 4);
  reset.force("byteOut", 10);
  assert.throws(() => reset.force("copy", true), /overlaps/);
  assert.equal(step(), undefined);
  assert.equal(values().byteOut, 1);
});

test("ladder stops show only completed rungs and allow forcing a timer output", () => {
  const plc = room(exampleLadder("cooler"));
  const { state, point, force, inspect, step } = debug(plc);
  assert.deepEqual(inspect().breakable, [1, 2]);
  assert.ok(inspect().forceable.every(name => !name.startsWith("_ld")));
  assert.throws(() => force("_ld0_in", true), /forceable/);
  point(1);
  assert.equal(step(), 1);
  assert.deepEqual(inspect().power, []);
  assert.equal(step(true), 2);
  assert.deepEqual(inspect().power, [{ branches: [[true, true]], energized: true, output: false }]);
  force("demand.Q", true);
  assert.equal(step(), undefined);
  assert.equal(inspect().power![1].output, true);
  assert.equal(state.tables.discrete_inputs[0], 1);
  assert.equal(step(), 1);
  assert.deepEqual(inspect().power, []);
  assert.equal(step(true), 2);
  assert.equal(inspect().power![0].output, true);
});

test("exceeding ZPLC debug limits leaves existing settings intact and replacements still work", () => {
  const { maxBreakpoints, maxForces } = manifest.debug;
  const statements = Array.from({ length: maxBreakpoints + 1 }, () => "n := n + 1;").join("\n");
  const plc = room(`PROGRAM Main
VAR n : UINT; slots : ARRAY[0..${maxForces}] OF INT; END_VAR
${statements}
END_PROGRAM`);
  const { state, point, force, inspect, step, values } = debug(plc);
  for (let i = 0; i < maxBreakpoints; i++) point(i + 3);
  for (let i = 0; i < maxForces; i++) force(`slots[${i}]`, i + 1);
  const full = inspect();
  assert.throws(() => point(3 + maxBreakpoints), /breakpoints/);
  assert.throws(() => force(`slots[${maxForces}]`, 1), /forces/);
  assert.deepEqual(inspect(), full);
  point(3);
  force("slots[0]", 999);
  assert.equal(step(), 3);
  assert.equal(values()["slots[0]"], 999);
  assert.equal(values()[`slots[${maxForces}]`], 0);
  plc.configureDebug!(state, { action: "clearBreakpoints" });
  assert.equal(step(), undefined);
  assert.equal(values().n, maxBreakpoints + 1);
});
