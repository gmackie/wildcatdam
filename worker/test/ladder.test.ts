import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { exampleLadder, type Ladder } from "../src/ladder.ts";
import { compileScenario, loadModels, start, validateDefinition } from "../src/scenarios.ts";
import { createZplc } from "../src/zplc.ts";

const models = loadModels(readFileSync(new URL("../../config.yaml", import.meta.url), "utf8"));
const runtime = createZplc(new WebAssembly.Module(readFileSync(new URL("../vendor/zplc/runtime.wasm", import.meta.url))));

function build(model: string, ladder = exampleLadder(model)) {
  const definition = validateDefinition({ unit: 7, name: "Test", model, ladder }, models);
  return compileScenario(definition, models.get(model)!, runtime);
}

test("a seal-in contact sees the old output and holds it across the dam's deadband", () => {
  const dam = build("dam");
  const state = start(dam, 0);
  state.tables.input_registers[0] = 70;
  dam.step(state);
  const first = dam.debug!(state);
  assert.deepEqual(first.power![0], {
    branches: [[false, false], [true, true], [true, false, false]], energized: true, output: true,
  });
  assert.ok(first.variables.every(v => !v.name.startsWith("_ld")));
  state.tables.input_registers[0] = 45;
  dam.step(state);
  assert.deepEqual(dam.debug!(state).power![0].branches[2], [true, true, true]);
  assert.equal(state.tables.discrete_inputs[1], 1);
});

test("a later reset does not overwrite the monitored output of an earlier rung", () => {
  const room = build("cooler", { locals: ["relay"], rungs: [
    { comment: "", branches: [[]], coil: { op: "SET", variable: "relay" } },
    { comment: "", branches: [[{ op: "NO", variable: "relay" }]], coil: { op: "OUT", variable: "run_compressor" } },
    { comment: "", branches: [[]], coil: { op: "RESET", variable: "relay" } },
  ] });
  const state = start(room, 0);
  room.step(state);
  const watch = room.debug!(state);
  assert.deepEqual(watch.power!.map(r => r.output), [true, true, false]);
  assert.equal(watch.variables.find(v => v.name === "relay")?.value, false);
  assert.equal(state.tables.discrete_inputs[0], 1);
});

test("timer input, output and elapsed time follow each unit's own completed scans", () => {
  const room = build("cooler");
  const a = start(room, 0);
  const b = start(room, 0);
  assert.equal(room.debug!(a).power, null);
  room.step(a);
  room.step(a);
  const second = room.debug!(a);
  assert.deepEqual(second.power![0], { branches: [[true, true]], energized: true, output: false });
  assert.equal(second.variables.find(v => v.name === "demand.ET")?.value, 1000);
  room.step(b);
  room.step(a);
  assert.equal(room.debug!(a).power![1].output, true);
  assert.equal(room.debug!(b).power![1].output, false);
  assert.deepEqual(a.history, [12, 13, 14, 12]);
});

test("edge contacts pulse for one scan and the counter resets on its reset input", () => {
  const room = build("cooler", { locals: ["closed"], rungs: [
    { comment: "", branches: [[{ op: "RISING", variable: "door_open" }]],
      coil: { op: "CTU", variable: "entries", preset: 2, reset: "enabled" } },
    { comment: "", branches: [[{ op: "FALLING", variable: "door_open" }]], coil: { op: "OUT", variable: "closed" } },
  ] });
  const state = start(room, 0);
  function scan(door: number, reset = 0) {
    state.tables.coils = [reset, door];
    room.step(state);
    const { variables, power } = room.debug!(state);
    return [power![0].energized, power![1].energized, variables.find(v => v.name === "entries.CV")?.value, power![0].output];
  }
  scan(0);
  assert.deepEqual(scan(1), [true, false, 1, false]);
  assert.deepEqual(scan(1), [false, false, 1, false]);
  assert.deepEqual(scan(0), [false, true, 1, false]);
  assert.deepEqual(scan(1), [true, false, 2, true]);
  assert.deepEqual(scan(1, 1), [false, false, 0, false]);
});

test("validate diagram structure, names, operand types, presets and generated source", () => {
  const ladder: Ladder = exampleLadder("filler");
  const row = ladder.rungs[0];
  const validate = (patch: object) => validateDefinition({ unit: 7, name: "Test", model: "filler", ladder, ...patch }, models);
  const generated = validate({});
  const plain = validateDefinition({ unit: 7, name: "Test", model: "filler", program: generated.program }, models);
  const st = compileScenario(plain, models.get("filler")!, runtime);
  assert.notEqual(build("filler").version, st.version);
  assert.deepEqual(validate({ program: generated.program }), generated);
  assert.throws(() => validate({ program: "PROGRAM Main END_PROGRAM" }));
  assert.throws(() => validate({ ladder: { ...ladder, locals: ["Enabled"] } }));
  for (const change of [
    { comment: "two\nlines" }, { branches: [] }, { branches: [[{ op: "NO", variable: "volume" }]] },
    { branches: [[{ op: "=", variable: "volume", right: "missing" }]] },
    { coil: { op: "OUT", variable: "enabled" } }, { coil: { op: "TON", variable: "dwell", preset: -1 } },
    { coil: { op: "CTD", variable: "left", preset: 1, reset: "volume" } },
  ]) assert.throws(() => validate({ ladder: { locals: [], rungs: [{ ...row, ...change }] } }), JSON.stringify(change));
});
