import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse, stringify } from "yaml";
import { advance, compileScenario, loadModels, loadScenarios, start, validateDefinition } from "../src/scenarios.ts";
import { createZplc } from "../src/zplc.ts";
import manifest from "../vendor/zplc/runtime.json" with { type: "json" };

const config = readFileSync(new URL("../../config.yaml", import.meta.url), "utf8");
const models = loadModels(config);
const wasm = readFileSync(new URL("../vendor/zplc/runtime.wasm", import.meta.url));
const module = new WebAssembly.Module(wasm);
const runtime = createZplc(module);

function room(program: string, engine = runtime) {
  const definition = validateDefinition({ unit: 7, model: "cooler", name: "Test", program }, models);
  return compileScenario(definition, models.get("cooler")!, engine);
}

test("the pinned compiler and Wasm core match the build manifest", () => {
  const js = readFileSync(new URL("../vendor/zplc/compiler.js", import.meta.url));
  assert.equal(createHash("sha256").update(wasm).digest("hex"), manifest.sha256);
  assert.equal(createHash("sha256").update(js).digest("hex"), manifest.compilerSha256);
});

test("every starter program matches the native model across control changes and register limits", () => {
  for (const [model, device] of models) {
    const base = { unit: 8, name: model, description: "", model };
    const reference = compileScenario(base, device);
    const plc = compileScenario({ ...base, program: device.controller.info.program }, device, runtime);
    const a = start(reference, 0);
    const b = start(plc, 0);
    for (let tick = 0; tick < 120; tick++) {
      for (const { tables } of [a, b]) {
        if (model === "dam") {
          if (tick === 12) tables.coils.splice(0, 6, 1, 0, 1, 1, 1, 1);
          if (tick === 16) tables.coils.fill(0);
          if (tick === 50) tables.input_registers[1] = 9;
        } else {
          tables.coils[1] = Number(tick >= 7 && tick < 18);
          tables.coils[0] = Number(tick < 30 || tick > 35);
          if (tick === 60) {
            tables.input_registers[0] = 65535;
            tables.holding_registers[0] = 65534;
            tables.holding_registers[1] = 50000;
          }
        }
      }
      reference.step(a);
      plc.step(b);
      assert.equal(b.fault, undefined);
      assert.deepEqual(b.tables, a.tables, `${model} tick ${tick}`);
    }
    assert.equal(b.ticks, 120);
    assert.deepEqual(b.history, a.history);
  }
});

test("the dam's PLC inputs follow point names when Modbus addresses move", () => {
  const moved = parse(config);
  moved.device.coils[2].addr = moved.device.input_registers[0].addr = 9;
  const preset = { unit: 1, name: "Dam", description: "", model: "dam", controller: "zplc" };
  const dam = loadScenarios(stringify(moved), stringify([preset]), runtime).get(1)!;
  const state = start(dam, 0);
  state.tables.coils[9] = state.tables.coils[5] = 1;
  state.tables.input_registers[9] = 76;
  dam.step(state);
  assert.deepEqual(state.tables.discrete_inputs.slice(0, 4), [1, 1, 1, 1]);
  assert.equal(state.tables.input_registers[9], 71);
});

test("the program is part of a unit's version and invalid sources cannot be installed", () => {
  const source = models.get("cooler")!.controller.info.program;
  const original = room(source);
  assert.equal(room(source.replaceAll("\n", "\r\n")).version, original.version);
  assert.notEqual(room(source + "\n").version, original.version);
  const renamed = compileScenario({ ...original.info, name: "Renamed" }, models.get("cooler")!, runtime);
  assert.equal(renamed.version, original.version);
  for (const program of [null, {}, [], 123, "", "  ", "x".repeat(8193)]) {
    assert.throws(() => validateDefinition({ unit: 7, name: "A", model: "cooler", program }, models), /Structured Text/);
  }
  assert.throws(() => room("PROGRAM Bad\nthis is not ST\nEND_PROGRAM"), /2:/);
  assert.throws(() => room("PROGRAM One END_PROGRAM PROGRAM Two END_PROGRAM"), /one PROGRAM/);
});

test("timers and system registers use the simulation clock across pauses and restarts", () => {
  const source = `PROGRAM Main
VAR
  firstScan AT %IX4089.0 : BOOL;
  running AT %IX4089.2 : BOOL;
  uptime AT %ID1021 : UDINT;
  command AT %QX0.0 : BOOL;
  delay : TON;
END_VAR
delay(IN := running, PT := T#2s);
command := firstScan OR (delay.Q AND (uptime >= 2000));
END_PROGRAM`;
  const plc = room(source);
  const state = start(plc, 0, true);
  plc.step(state);
  assert.equal(advance(plc, state, 90000), false);
  plc.step(state);
  const restored = structuredClone(state);
  room(source, createZplc(module)).step(restored);
  assert.equal(restored.fault, undefined);
  assert.deepEqual(restored.history, [12, 10, 11, 9]);
  const replay = start(plc, 0);
  advance(plc, replay, 3000);
  assert.deepEqual(replay.history, restored.history);
});

test("output latches, WORK and RETAIN are isolated even when sharing one compiled program", () => {
  const plc = room(`PROGRAM Main
VAR RETAIN n : UINT := 5; END_VAR
VAR
  command AT %QX0.0 : BOOL;
  scans : UINT;
END_VAR
n := n + 1;
scans := scans + 1;
command := (n = 7 AND scans = 2) OR (command AND (scans = 3));
END_PROGRAM`);
  const a = start(plc, 0);
  const b = start(plc, 0);
  plc.step(a);
  plc.step(a);
  plc.step(b);
  const other = room("PROGRAM Other VAR q AT %QX0.0 : BOOL; END_VAR q := FALSE; END_PROGRAM");
  other.step(start(other, 0));
  plc.step(a);
  plc.step(b);
  plc.step(a);
  assert.deepEqual(a.history, [12, 13, 11, 9, 10]);
  assert.deepEqual(b.history, [12, 13, 11]);
  const reset = start(plc, 0);
  plc.step(reset);
  assert.deepEqual(reset.history, [12, 13]);
});

test("a failed scan discards partial outputs and stops catch-up at the last good tick", () => {
  const plc = room(`PROGRAM Main
VAR
  target AT %IW3 : UINT;
  q AT %QX0.0 : BOOL;
END_VAR
q := FALSE;
q := (20 / target) > 1;
END_PROGRAM`);
  const state = start(plc, 0);
  plc.step(state);
  state.tables.holding_registers[0] = 0;
  const before = structuredClone(state);
  advance(plc, state, 300000);
  assert.match(state.fault!, /scan 2.*division by zero at 7:1/);
  assert.equal(state.paused, true);
  assert.equal(state.ticks, 1);
  assert.deepEqual(state.history, before.history);
  assert.deepEqual(state.tables, before.tables);
  assert.deepEqual(state.plc, before.plc);
  assert.deepEqual(state.plcInputs, before.plcInputs);
});
