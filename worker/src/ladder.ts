import type { Controller } from "./controllers.ts";
import type { createWatch } from "./debug.ts";

type Contact = { op: "NO" | "NC" | "RISING" | "FALLING"; variable: string }
  | { op: "=" | "<>" | "<" | ">" | "<=" | ">="; variable: string; right: string };
type Coil = { op: "OUT" | "NOT" | "SET" | "RESET"; variable: string }
  | { op: "TON" | "TOF" | "TP"; variable: string; preset: number }
  | { op: "CTU" | "CTD"; variable: string; preset: number; reset: string };
type Rung = { comment: string; branches: Contact[][]; coil: Coil };
export type Ladder = { locals: string[]; rungs: Rung[] };

const bit = (variable: string, op: "NO" | "NC" = "NO"): Contact => ({ op, variable });
const above = (variable: string, right: string): Contact => ({ op: ">", variable, right });
const out = (variable: string): Coil => ({ op: "OUT", variable });

export function exampleLadder(model: string): Ladder {
  if (model === "cooler") return {
    locals: [],
    rungs: [
      { comment: "Delay startup for two seconds", branches: [[bit("enabled"), above("temperature", "setpoint")]],
        coil: { op: "TON", variable: "demand", preset: 2000 } },
      { comment: "Run the compressor", branches: [[bit("demand.Q")]], coil: out("run_compressor") },
    ],
  };
  if (model === "filler") return {
    locals: [],
    rungs: [
      { comment: "Fill to target", branches: [[bit("enabled"), above("target_ml", "volume"), above("flow_ml_s", "0")]],
        coil: out("open_valve") },
      { comment: "Move the full bottle", branches: [[bit("enabled"), bit("hold_conveyor", "NC"),
        { op: ">=", variable: "volume", right: "target_ml" }, above("target_ml", "0")]], coil: out("advance_conveyor") },
    ],
  };
  return {
    locals: [],
    rungs: [1, 2, 3].map(n => {
      const manual = `door_${n}_override_enable`;
      const branches = [
        [bit(manual), bit(`door_${n}_position`)],
        [bit(manual, "NC"), above("water_level", `thresholds_threshold_${n}`)],
      ];
      if (n === 1) branches.push([bit(manual, "NC"), bit("open_gate_1"),
        { op: ">=", variable: "water_level", right: "close_level" }]);
      return { comment: `Gate ${n} · Manual or automatic`, branches, coil: out(`open_gate_${n}`) };
    }),
  };
}

function object(value: unknown, keys: string[], where: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k))) {
    throw new Error(`Invalid ${where}.`);
  }
}

function list(value: unknown, min: number, max: number, label: string): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    throw new Error(`${label} must contain ${min} to ${max} items.`);
  }
  return value;
}

// Only a closed set of operations, declared names and bounded literals are
// allowed in a diagram. The server always generates the executable ST itself.
export function compileLadder(input: unknown, controller: Controller) {
  const { inputs, outputs } = controller.info;
  const bool = new Set<string>();
  const numeric = new Set<string>();
  const writable = new Set<string>();
  const names = new Set<string>();
  const declarations: string[] = [];
  function declare(name: unknown, type: string, address?: string): asserts name is string {
    if (typeof name !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(name)) {
      throw new Error("Use a variable name starting with a letter and up to 32 letters, digits or underscores.");
    }
    if (names.has(name.toUpperCase())) throw new Error(`Duplicate ladder variable "${name}".`);
    names.add(name.toUpperCase());
    declarations.push(`  ${name}${address ? " AT " + address : ""} : ${type};`);
  }
  for (const { name, address } of [...inputs, ...outputs]) {
    const id = name.replaceAll(".", "_");
    const word = address.startsWith("%IW");
    declare(id, word ? "UINT" : "BOOL", address);
    (word ? numeric : bool).add(id);
    if (address.startsWith("%Q")) writable.add(id);
  }
  object(input, ["locals", "rungs"], "ladder diagram");
  const locals = list(input.locals, 0, 32, "Local relays").map(name => {
    declare(name, "BOOL");
    bool.add(name);
    writable.add(name);
    return name;
  });

  // Collect block names before resolving references. A contact above its
  // block uses the value from the preceding scan, as on a physical ladder.
  const rows = list(input.rungs, 1, 24, "Rungs").map((row, index) => {
    const label = `Rung ${index + 1}`;
    object(row, ["comment", "branches", "coil"], label);
    const { coil, comment, branches } = row;
    if (typeof comment !== "string" || comment.length > 96 || /[\r\n]/.test(comment)) {
      throw new Error(`${label} needs a single-line comment of up to 96 characters.`);
    }
    object(coil, ["op", "variable", "preset", "reset"], `${label} coil`);
    const { op, variable, preset } = coil;
    const counter = op === "CTU" || op === "CTD";
    const timer = op === "TON" || op === "TOF" || op === "TP";
    if (counter || timer) {
      declare(variable, op);
      bool.add(variable + ".Q");
      numeric.add(variable + (counter ? ".CV" : ".ET"));
      const [min, max] = counter ? [1, 32767] : [0, 86400000];
      if (typeof preset !== "number" || !Number.isInteger(preset) || preset < min || preset > max) {
        throw new Error(`${label} needs a whole-number preset between ${min} and ${max}.`);
      }
    } else if (typeof op !== "string" || !["OUT", "NOT", "SET", "RESET"].includes(op)
      || typeof variable !== "string" || !writable.has(variable)) {
      throw new Error(`${label} needs a writable output or local relay.`);
    }
    if (!counter && (coil.reset !== undefined || !timer && preset !== undefined)) {
      throw new Error(`Unexpected coil settings for ${label}.`);
    }
    return { label, comment, branches, coil: coil as Coil };
  });
  let contacts = 0;
  const rungs: Rung[] = rows.map(({ label, comment, branches, coil }) => {
    if ("reset" in coil && coil.reset !== "FALSE" && !bool.has(coil.reset)) {
      throw new Error(`${label} needs a valid counter reset input.`);
    }
    if ((coil.op === "CTU" || coil.op === "CTD") && typeof coil.reset !== "string") {
      throw new Error(`${label} needs a counter reset input.`);
    }
    return { comment, coil, branches: list(branches, 1, 4, label + " branches").map(branch =>
      list(branch, 0, 8, label + " contacts").map(cell => {
        if (++contacts > 80) throw new Error("Use at most 80 contacts in a diagram.");
        object(cell, ["op", "variable", "right"], `${label} contact`);
        const { op, variable, right } = cell;
        if (typeof variable === "string" && typeof op === "string") {
          if (["NO", "NC", "RISING", "FALLING"].includes(op) && bool.has(variable) && right === undefined) {
            return cell as Contact;
          }
          if (["=", "<>", ">", "<", ">=", "<="].includes(op) && numeric.has(variable)
            && typeof right === "string" && (numeric.has(right) || /^\d{1,10}$/.test(right) && Number(right) <= 2147483647)) {
            return cell as Contact;
          }
        }
        throw new Error(`${label} has an invalid contact. Check the operand names and types.`);
      })) };
  });
  const ladder = { locals, rungs };
  return { ladder, program: generate(ladder, declarations) };
}

// Capture the flow during execution. Re-evaluating a network from the final
// variable values would be wrong for seal-in contacts, edges or repeated coils.
function generate(ladder: Ladder, declarations: string[]) {
  const body: string[] = [];
  function stage(id: string, expression: string) {
    declarations.push(`  ${id} : BOOL;`);
    body.push(`${id} := ${expression};`);
    return id;
  }
  ladder.rungs.forEach(({ branches, coil, comment }, i) => {
    const prefix = `_ld${i}`;
    body.push("", `// Rung ${i + 1}  ${comment}`.trimEnd());
    const ends = branches.map((branch, b) => {
      let flow = "TRUE";
      branch.forEach((contact, c) => {
        const id = `${prefix}_${b}_${c}`;
        const { op, variable } = contact;
        let condition = variable;
        if (op === "RISING" || op === "FALLING") {
          declarations.push(`  ${id}_edge : ${op === "RISING" ? "R_TRIG" : "F_TRIG"};`);
          body.push(`${id}_edge(CLK := ${variable});`);
          condition = id + "_edge.Q";
        } else if (op === "NC") condition = "NOT " + variable;
        else if ("right" in contact) condition = `(${variable} ${op} ${contact.right})`;
        flow = stage(id, flow === "TRUE" ? condition : flow + " AND " + condition);
      });
      return flow;
    });
    const power = stage(prefix + "_in", ends.join(" OR "));
    const { variable, op } = coil;
    if ("reset" in coil) {
      const count = op === "CTU" ? "CU" : "CD";
      const reset = op === "CTU" ? "R" : "LD";
      body.push(`${variable}(${count} := ${power}, ${reset} := ${coil.reset}, PV := ${coil.preset});`);
    } else if ("preset" in coil) {
      body.push(`${variable}(IN := ${power}, PT := T#${coil.preset}ms);`);
    } else if (op === "SET" || op === "RESET") {
      body.push(`IF ${power} THEN ${variable} := ${op === "SET" ? "TRUE" : "FALSE"}; END_IF;`);
    } else {
      body.push(`${variable} := ${op === "NOT" ? "NOT " : ""}${power};`);
    }
    stage(prefix + "_out", variable + ("preset" in coil ? ".Q" : ""));
  });
  return ["PROGRAM Main", "VAR", ...declarations, "END_VAR", ...body, "END_PROGRAM"].join("\n");
}

// Each generated rung starts on the line after its numbered comment. Resolve
// from the saved source so the line numbers also match older checkpoints.
export function rungLines(program: string) {
  return program.split("\n").flatMap((line, i) => /^\/\/ Rung \d+\b/.test(line) ? [i + 2] : []);
}

export function ladderWatch(ladder: Ladder, snapshot: ReturnType<ReturnType<typeof createWatch>>, stoppedAt?: number) {
  const values = new Map(snapshot.variables.map(v => [v.name, v.value]));
  const variables = snapshot.variables.filter(v => !v.name.startsWith("_ld"));
  // Don't show last scan's power for rungs we haven't reached this scan.
  const completed = stoppedAt ? ladder.rungs.slice(0, stoppedAt - 1) : ladder.rungs;
  const power = typeof values.get("_ld0_in") === "boolean" ? completed.map(({ branches }, i) => ({
    branches: branches.map((branch, b) => branch.map((_, c) => values.get(`_ld${i}_${b}_${c}`))),
    energized: values.get(`_ld${i}_in`),
    output: values.get(`_ld${i}_out`),
  })) : null;
  return { ...snapshot, variables, power };
}
