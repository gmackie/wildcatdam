import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse, stringify } from "yaml";
import { advance, compileScenario, loadModels, loadScenarios, start, validateDefinition } from "../src/scenarios.ts";
import { createZplc } from "../src/zplc.ts";

const config = readFileSync(new URL("../../config.yaml", import.meta.url), "utf8");
const definitions = readFileSync(new URL("../scenarios.yaml", import.meta.url), "utf8");
const models = loadModels(config);
const runtime = createZplc(new WebAssembly.Module(readFileSync(new URL("../vendor/zplc/runtime.wasm", import.meta.url))));
const catalog = loadScenarios(models, definitions, runtime);
const dam = catalog.get(1)!;
const runoff = catalog.get(2)!;

test("the editor can copy YAML settings without copying live values or resetting for a rename", () => {
  assert.deepEqual(dam.info.initial, {});
  assert.deepEqual(runoff.info.initial, { water_level: 58 });
  const { model, initial, cycle } = runoff.info;
  const saved = validateDefinition({ unit: 247, model, name: "  Spring  ", initial, cycle }, models);
  assert.equal(saved.name, "Spring");
  assert.equal(saved.description, "");
  const copy = compileScenario(saved, models.get(model)!);
  assert.equal(copy.version, runoff.version);
  const state = start(copy, 0);
  advance(copy, state, 20000);
  assert.equal(state.tables.input_registers[1], 9);
  assert.equal(copy.info.initial.water_level, 58);
  assert.equal(start(copy, 0).tables.input_registers[1], 2);
});

test("web definitions validate metadata, known points, bit values and register limits", () => {
  const validate = (patch: object) => validateDefinition({ unit: 6, model: "dam", name: "Lake", ...patch }, models);
  const initial = { "door_1.position": 1, water_level: 100, water_released: 65535 };
  const accepted = validate({ initial, description: "  Full pool  " });
  assert.deepEqual(accepted.initial, initial);
  assert.equal(accepted.description, "Full pool");
  for (const input of [null, [], "{}", 1]) assert.throws(() => validateDefinition(input, models), /object/);
  for (const patch of [
    { unit: "1" }, { unit: 0 }, { unit: 1.5 }, { unit: 248 }, { model: "unknown" }, { custom: true },
    { name: "  " }, { name: "x".repeat(81) }, { description: null }, { description: "x".repeat(501) },
    { initial: [] }, { initial: null }, { initial: { enabled: 1 } }, { initial: { water_level: 101 } },
    { initial: { "door_1.override_enable": 2 } }, { initial: { any_door_open: true } },
    { initial: { close_level: -1 } }, { initial: { close_level: 65536 } }, { initial: { close_level: "42" } },
    { initial: JSON.parse('{"__proto__":1}') },
  ]) assert.throws(() => validate(patch), JSON.stringify(patch));
});

test("web cycles have bounded phases, explicit values and a single source for environmental input", () => {
  const base = { unit: 6, name: "Walk-in", model: "cooler" };
  const phase = { seconds: 86400, value: 65535 };
  const cycle = { point: "ambient", phases: [phase] };
  const validate = (patch: object) => validateDefinition({ ...base, cycle, ...patch }, models);
  const valid = validate({ cycle: { ...cycle, phases: Array(32).fill(phase) } });
  assert.equal(valid.cycle?.phases.length, 32);
  assert.throws(() => validate({ model: "filler" }), /input register/);
  assert.throws(() => validate({ initial: { ambient: 18 } }), /both/);
  for (const invalid of [
    null, { ...cycle, point: "temperature" }, { ...cycle, extra: 1 }, { ...cycle, phases: [] },
    { ...cycle, phases: Array(33).fill(phase) },
  ]) assert.throws(() => validate({ cycle: invalid }));
  for (const invalid of [
    null, { ...phase, seconds: 0 }, { ...phase, seconds: 1.5 }, { ...phase, seconds: 86401 },
    { ...phase, value: 65536 }, { ...phase, value: -1 }, { ...phase, other: 0 }, { seconds: 1 },
  ]) assert.throws(() => validate({ cycle: { ...cycle, phases: [phase, invalid] } }), /phase 2/);
});

test("runoff changes the inflow for the next tick at each phase boundary, then repeats", () => {
  const state = start(runoff, 0);
  const inputs = state.tables.input_registers;
  for (const [tick, inflow] of [[0, 2], [19, 2], [20, 9], [59, 9], [60, 1], [119, 1], [120, 2]]) {
    advance(runoff, state, tick * 1000);
    assert.equal(inputs[1], inflow, `tick ${tick}`);
  }
  assert.deepEqual(state.history.slice(19, 22), [76, 74, 82]);
});

test("catch-up preserves fractional seconds, limits idle work and bounds history", () => {
  const state = start(dam, 500);
  assert.equal(advance(dam, state, 1499), false);
  assert.equal(advance(dam, state, 2800), true);
  assert.equal(advance(dam, state, 3500), true);
  assert.deepEqual(state.history, [10, 13, 16, 19]);
  advance(dam, state, 903900);
  assert.equal(state.ticks, 303);
  assert.equal(state.history.length, 121);
  assert.equal(state.lastTick, 903500);
  assert.equal(advance(dam, state, 904499), false);
});

test("paused units step independently and never mutate another unit or the reset state", () => {
  const state = start(dam, 0, true);
  const other = start(runoff, 0);
  state.tables.holding_registers[0] = 25;
  assert.equal(advance(dam, state, 60000), false);
  dam.step(state);
  assert.equal(state.ticks, 1);
  assert.equal(other.ticks, 0);
  assert.equal(other.tables.holding_registers[0], 40);
  assert.equal(start(dam, 0).tables.holding_registers[0], 40);
});

test("door 1 remembers manual position at the close level and preserves fractional release across wrap", () => {
  const state = start(dam, 0);
  const { coils, input_registers: inputs, discrete_inputs: doors } = state.tables;
  inputs[0] = 50;
  state.memory.released = 65535.5;
  coils[0] = coils[3] = 1;
  dam.step(state);
  assert.deepEqual(inputs.slice(0, 3), [52, 3, 0]);
  assert.equal(state.memory.released, 65536);
  coils[3] = 0;
  inputs[0] = 40;
  dam.step(state);
  assert.deepEqual(doors.slice(0, 4), [1, 1, 0, 0]);
  inputs[0] = 39;
  dam.step(state);
  assert.deepEqual(doors.slice(0, 4), [0, 0, 0, 0]);
});

test("initial values, controls, measurements and history follow relocated dam points", () => {
  const configMap = parse(config);
  const device = configMap.device;
  device.coils[2].addr = device.discrete_inputs[3].addr = 9;
  device.holding_registers[3].addr = device.input_registers[0].addr = 9;
  const moved = loadScenarios(stringify(configMap), definitions, runtime).get(2)!;
  assert.notEqual(moved.version, runoff.version);
  const state = start(moved, 0);
  const { coils, discrete_inputs: doors, input_registers: inputs } = state.tables;
  coils[9] = coils[5] = 1;
  moved.step(state);
  assert.deepEqual([doors[9], inputs[9], inputs[2]], [1, 56, 3]);
  assert.deepEqual(state.history, [58, 56]);
});

test("invalid units, point maps, initial values and cycles fail at load time", () => {
  const base = parse(definitions)[0];
  const load = (patch: object) => loadScenarios(config, stringify([{ ...base, ...patch }]));
  assert.throws(() => loadScenarios(config, stringify([base, base])), /duplicate Modbus unit/);
  assert.throws(() => load({ unit: 248 }), /Invalid/);
  assert.throws(() => load({ model: "unknown" }), /Unknown model/);
  assert.throws(() => load({ initial: { level: 2 } }), /Unknown point/);
  assert.throws(() => load({ initial: { "door_1.position": 2 } }), /Invalid coils value/);
  const cycle = (point: string, seconds: number) => ({ point, phases: [{ seconds, value: 3 }] });
  assert.throws(() => load({ cycle: cycle("close_level", 1) }), /input register/);
  assert.throws(() => load({ cycle: cycle("water_level", 1) }), /input register/);
  assert.throws(() => load({ cycle: cycle("surge_rate", 1), initial: { surge_rate: 2 } }), /both/);
  assert.throws(() => load({ cycle: cycle("surge_rate", 0) }), /duration/);
  const bad = parse(config);
  bad.device.coils[0].addr = bad.device.coils[1].addr;
  assert.throws(() => loadScenarios(stringify(bad), definitions), /duplicate coils address/);
});

test("the cold room cycles through the deadband and warms with the door open", () => {
  const cooler = catalog.get(4)!;
  const state = start(cooler, 0);
  advance(cooler, state, 8000);
  assert.deepEqual(state.history, [12, 10, 8, 6, 4, 5, 6, 7, 5]);
  assert.deepEqual(state.tables.discrete_inputs, [1, 0]);
  state.tables.coils = [0, 1];
  advance(cooler, state, 10000);
  assert.equal(state.tables.input_registers[0], 13);
  assert.deepEqual(state.tables.discrete_inputs, [0, 1]);
});

test("the filler caps volume and counts a full bottle once when the conveyor resumes", () => {
  const filler = catalog.get(5)!;
  const state = start(filler, 0);
  state.tables.holding_registers[0] = 125;
  state.tables.coils[1] = 1;
  advance(filler, state, 4000);
  assert.deepEqual(state.history, [0, 50, 100, 125, 125]);
  assert.deepEqual(state.tables.discrete_inputs, [0, 1]);
  state.tables.coils[1] = 0;
  advance(filler, state, 6000);
  assert.deepEqual(state.tables.input_registers, [50, 1]);
  assert.deepEqual(state.tables.discrete_inputs, [1, 0]);
});
