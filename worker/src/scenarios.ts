import { parse } from "yaml";
import { cooler, dam, filler, checkValue, type Model, type ProcessState } from "./models.ts";
import type { Checkpoint, Zplc } from "./zplc.ts";
import { compileLadder, ladderWatch, rungLines, type Ladder } from "./ladder.ts";
import type { DebugCommand } from "./debugger.ts";

type Program = ReturnType<Zplc["compile"]>;
type Cycle = { point: string; phases: { seconds: number; value: number }[] };
export type Definition = {
  unit: number;
  name: string;
  description: string;
  model: string;
  initial?: Record<string, number>;
  cycle?: Cycle;
  program?: string;
  ladder?: Ladder;
};

export type Scenario = {
  info: Definition & { initial: Record<string, number> } & Pick<Model, "points" | "metric">;
  initial: Model["initial"];
  step(state: Simulation, next?: boolean): void;
  configureDebug?: (state: Checkpoint, command: DebugCommand) => void;
  debug?: (state: Checkpoint) => ReturnType<Program["watch"]> & ReturnType<Program["describe"]>
    & { power?: ReturnType<typeof ladderWatch>["power"] };
  version: string;
};

export type Simulation = ProcessState & Checkpoint & {
  fault?: string;
  paused: boolean;
  lastTick: number;
  history: number[];
};

export function phaseAt(cycle: Cycle, tick: number) {
  const duration = cycle.phases.reduce((sum, p) => sum + p.seconds, 0);
  let offset = tick % duration;
  for (const [index, phase] of cycle.phases.entries()) {
    if (offset < phase.seconds) return { index, remaining: phase.seconds - offset, value: phase.value };
    offset -= phase.seconds;
  }
  throw new Error("Invalid cycle duration");
}

export function loadModels(configYaml: string): Map<string, Model> {
  return new Map([["dam", dam(parse(configYaml).device)], ["cooler", cooler], ["filler", filler]]);
}

function record(input: unknown, label: string, fields?: string[]): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`Expected an object for ${label}.`);
  }
  if (fields) {
    const extra = Object.keys(input).find(key => !fields.includes(key));
    if (extra !== undefined) throw new Error(`Unknown field "${extra}" in ${label}.`);
  }
  return input as Record<string, unknown>;
}

// Both sources use the same model and point checks. Only web submissions have
// editor limits, so existing YAML files can retain long cycles and descriptions.
function readDefinition(input: unknown, models: Map<string, Model>, web: boolean): Definition {
  const data = record(input, "scenario", web ? ["unit", "name", "description", "model", "initial", "cycle", "program", "ladder"] : undefined);
  const { unit, name, model } = data;
  const description = web && data.description === undefined ? "" : data.description;
  if (typeof unit !== "number" || !Number.isInteger(unit) || unit < 1 || unit > 247) {
    throw new Error("Invalid Modbus unit. Choose a whole number from 1 to 247.");
  }
  if (typeof name !== "string" || !name.trim() || (web && name.trim().length > 80)) {
    throw new Error("Enter a scenario name between 1 and 80 characters.");
  }
  if (typeof description !== "string" || (web && description.trim().length > 500)) {
    throw new Error("Enter a description of up to 500 characters.");
  }
  if (typeof model !== "string" || !models.has(model)) throw new Error("Unknown model. Choose a model from the list.");
  const process = models.get(model)!;
  const definition: Definition = {
    unit, model, name: web ? name.trim() : name, description: web ? description.trim() : description,
  };
  if (!web && data.controller !== undefined) {
    if (data.controller !== "zplc" || data.program !== undefined || data.ladder !== undefined) {
      throw new Error("Use controller: zplc for the example or supply a program.");
    }
    definition.program = process.controller.info.program;
  }
  if (data.ladder !== undefined) {
    const compiled = compileLadder(data.ladder, process.controller);
    if (data.program !== undefined && data.program !== compiled.program) {
      throw new Error("Send a ladder diagram or a Structured Text program, not both.");
    }
    Object.assign(definition, compiled);
  } else if (data.program !== undefined) {
    if (typeof data.program !== "string" || !data.program.trim() || data.program.length > 8192) {
      throw new Error("Enter a ZPLC Structured Text program with up to 8192 characters.");
    }
    definition.program = data.program.replace(/\r\n?/g, "\n");
  }
  if (data.initial !== undefined) {
    const initial: Record<string, number> = {};
    for (const [key, value] of Object.entries(record(data.initial, "initial values"))) {
      const point = process.points.find(p => p.name === key);
      if (!point) throw new Error(`Unknown point "${key}" for ${model}.`);
      checkValue(point.table, value, key);
      if (web && key === "water_level" && value > 100) throw new Error("Water level must be between 0 and 100.");
      initial[key] = value;
    }
    definition.initial = initial;
  }

  if (data.cycle !== undefined) {
    const { point, phases } = record(data.cycle, "cycle", web ? ["point", "phases"] : undefined);
    if (!process.environment || point !== process.environment) {
      throw new Error(process.environment
        ? `A cycle can only control the ${process.environment} input register.`
        : "This model has no environmental input register for a cycle.");
    }
    if (!Array.isArray(phases) || !phases.length || (web && phases.length > 32)) {
      throw new Error("A cycle needs between 1 and 32 phases.");
    }
    if (Object.hasOwn(definition.initial ?? {}, point)) {
      throw new Error(`Point ${point} cannot have both an initial value and a cycle.`);
    }
    const steps = Array.from(phases, (phase, i) => {
      const label = `phase ${i + 1}`;
      const { seconds, value } = record(phase, label, web ? ["seconds", "value"] : undefined);
      if (typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds < 1 || (web && seconds > 86400)) {
        throw new Error(`Invalid duration for ${label}. Use 1 to 86400 whole seconds.`);
      }
      checkValue("input_registers", value, label);
      return { seconds, value };
    });
    definition.cycle = { point, phases: steps };
  }
  return definition;
}

export function validateDefinition(input: unknown, models: Map<string, Model>): Definition {
  return readDefinition(input, models, true);
}

export function compileScenario(definition: Definition, model: Model, runtime?: Zplc): Scenario {
  const { cycle, program } = definition;
  const { points, metric } = model;
  const initial = structuredClone(model.initial);
  const find = (key: string) => {
    const point = points.find(p => p.name === key);
    if (!point) throw new Error(`Unknown point ${key} on unit ${definition.unit}`);
    return point;
  };
  for (const [key, value] of Object.entries(definition.initial ?? {})) {
    const { table, addr } = find(key);
    initial[table][addr] = value;
  }
  let drive: ((state: Simulation) => void) | undefined;
  if (cycle !== undefined) {
    const { table, addr } = find(cycle.point);
    initial[table][addr] = phaseAt(cycle, 0).value;
    drive = state => { state.tables[table][addr] = phaseAt(cycle, state.ticks).value; };
  }

  const primary = find(metric.name);
  const info = { ...definition, initial: definition.initial ?? {}, points, metric };
  // Preserve existing checkpoints for scenarios without a program.
  const version: unknown[] = [1, info.model, points, initial, cycle];
  let plc: Program | undefined;
  if (program !== undefined) {
    if (!runtime) throw new Error("A ZPLC runtime is required for Structured Text.");
    plc = runtime.compile(program, model, definition.ladder ? rungLines(program) : undefined);
    const { inputs, outputs } = model.controller.info;
    version.push(runtime.version, program, inputs, outputs);
    if (definition.ladder) version.push("ladder-v1");
  }
  return {
    info, initial,
    configureDebug: plc?.configure,
    debug: plc && (state => {
      const values = plc.watch(state.stop ?? state);
      const completedBefore = state.stop ? state.stop.position ?? 1 : undefined;
      const snapshot = definition.ladder ? ladderWatch(definition.ladder, values, completedBefore) : values;
      return { ...snapshot, ...plc.describe(state) };
    }),
    version: JSON.stringify(version),
    step(state: Simulation, next = false) {
      if (state.fault) return;
      let commands: number | undefined;
      if (plc) {
        try {
          commands = plc.scan(state, next);
          if (commands === undefined) {
            state.paused = true;
            return;
          }
        } catch (error) {
          delete state.stop;
          state.paused = true;
          state.fault = `ZPLC scan ${state.ticks + 1} failed: ${error instanceof Error ? error.message : "runtime error"}.`;
          return;
        }
      }
      model.step(state, commands);
      state.ticks++;
      drive?.(state);
      state.history.push(state.tables[primary.table][primary.addr]);
      if (state.history.length > 121) state.history.shift();
    },
  };
}

export function loadScenarios(config: string | Map<string, Model>, scenariosYaml: string, runtime?: Zplc): Map<number, Scenario> {
  const models = typeof config === "string" ? loadModels(config) : config;
  const definitions: unknown = parse(scenariosYaml);
  if (!Array.isArray(definitions) || !definitions.length) throw new Error("Expected a list of scenarios");
  const catalog = new Map<number, Scenario>();
  for (const input of definitions) {
    const definition = readDefinition(input, models, false);
    const { unit, model } = definition;
    if (catalog.has(unit)) throw new Error(`Invalid or duplicate Modbus unit: ${unit}`);
    catalog.set(unit, compileScenario(definition, models.get(model)!, runtime));
  }
  return catalog;
}

export function start(scenario: Scenario, now: number, paused = false): Simulation {
  const { metric, points } = scenario.info;
  const primary = points.find(p => p.name === metric.name)!;
  const tables = structuredClone(scenario.initial);
  return {
    tables, memory: {}, ticks: 0, paused, lastTick: now,
    history: [tables[primary.table][primary.addr]],
  };
}

// Do no work while idle. Replay up to five minutes on demand, dropping older idle time.
export function advance(scenario: Scenario, state: Simulation, now: number): boolean {
  const elapsed = Math.floor((now - state.lastTick) / 1000);
  if (state.paused || elapsed <= 0) return false;
  for (let n = 0; n < Math.min(elapsed, 300) && !state.paused; n++) scenario.step(state);
  state.lastTick += elapsed * 1000;
  return true;
}
