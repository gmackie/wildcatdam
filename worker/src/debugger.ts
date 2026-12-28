import manifest from "../vendor/zplc/runtime.json" with { type: "json" };
import type { DebugMap } from "../vendor/zplc/compiler.js";
import { conditionLimits, type Condition, type Force, type Value, type createWatch } from "./debug.ts";

export type DebugCommand =
  | { action: "breakpoint"; position: number; enabled: boolean; condition?: unknown }
  | { action: "watchpoint"; name: string; enabled: boolean }
  | { action: "clearBreakpoints" | "clearWatchpoints" | "releaseAll" }
  | { action: "force"; name: string; value: unknown }
  | { action: "release"; name: string };

export type Change = { name: string; before: Value; after: Value };
export type StopReason = {
  position?: number;
  condition?: Condition;
  changes?: Change[];
  changedBy?: "sample" | "write" | "force";
};

export type DebugState = {
  breakpoints?: number[];
  conditions?: (Condition & { position: number })[];
  watchpoints?: string[];
  forces?: (Force & { pending: boolean })[];
  stop?: StopReason & {
    // Older checkpoints always stopped before the instruction at this PC.
    skipBreakpoint?: boolean;
    context: Uint8Array;
    remaining: number;
    plc: Uint8Array;
    plcInputs: Uint8Array;
    sampled: Uint8Array;
  };
};

export function debugStatus(state: DebugState) {
  const breakpoints = state.breakpoints?.length ?? 0;
  const watchpoints = state.watchpoints?.length;
  const forces = state.forces?.length ?? 0;
  const stoppedAt = state.stop?.position;
  const changedBy = state.stop?.changedBy;
  if (breakpoints || watchpoints || forces || state.stop) {
    return { breakpoints, forces, stoppedAt, ...(watchpoints && { watchpoints }), ...(changedBy && { changedBy }) };
  }
}

// The previous committed or interrupted image is the baseline. Rebind on
// each scan/resume so units sharing the same VM cannot share watch history.
export function observe(names: string[], reader: (name: string) => () => Value) {
  const entries = names.map(name => ({ name, read: reader(name), before: null as Value }));
  function changes() {
    let found: Change[] | undefined;
    for (const entry of entries) {
      const after = entry.read();
      const { name, before } = entry;
      if (before !== null && after !== null && before !== after) (found ??= []).push({ name, before, after });
      entry.before = after;
    }
    return found;
  }
  return changes;
}

function overlaps(a: Force, b: Force) {
  if (a.bit !== undefined && b.bit !== undefined) return a.address === b.address && a.bit === b.bit;
  return a.address < b.address + b.bytes.length && b.address < a.address + a.bytes.length;
}

type Lines = DebugMap["pou"][string]["sourceMap"];

// The compiler may map a branch's closing jump back to its IF/WHILE line.
// Break on the first instruction of a source line, never on that closing jump.
export function createDebugger(lines: Lines, watch: ReturnType<typeof createWatch>, rungLines?: number[]) {
  const pcs = new Map<number, number>();
  const positions = new Map<number, number>();
  for (const { line, pc, length } of lines ?? []) {
    const position = rungLines ? rungLines.indexOf(line) + 1 : line;
    if (position > 0 && length > 0 && !pcs.has(position)) {
      pcs.set(position, pc);
      positions.set(pc, position);
    }
  }
  const breakable = [...pcs.keys()].sort((a, b) => a - b);
  const visible = (name: string) => !rungLines || !name.startsWith("_ld");
  const forceable = watch.forceable.filter(visible);
  const watchable = watch.watchable.filter(visible);

  function checkVariable(name: string) {
    if (!watchable.includes(name)) throw new Error("Choose a watchable variable from the saved program.");
  }

  // The instruction that changed a variable may be in the middle of a
  // statement, including one of several generated statements in a rung.
  function writtenAt(pc: number) {
    const line = lines?.find(s => pc >= s.pc && pc < s.pc + s.length)?.line;
    if (!line || !rungLines) return line;
    return (rungLines.findLastIndex(first => first <= line) + 1) || undefined;
  }

  function configure(state: DebugState, command: DebugCommand) {
    const points = state.breakpoints ?? [];
    const forces = state.forces ?? [];
    switch (command.action) {
      case "clearBreakpoints":
        delete state.breakpoints;
        delete state.conditions;
        break;
      case "breakpoint": {
        const { position, enabled } = command;
        if (!pcs.has(position) || typeof enabled !== "boolean") throw new Error("Choose an executable line or rung.");
        const next = points.filter(p => p !== position);
        if (enabled) next.push(position);
        if (next.length > manifest.debug.maxBreakpoints) throw new Error(`Use up to ${manifest.debug.maxBreakpoints} breakpoints.`);
        const conditions = (state.conditions ?? []).filter(c => c.position !== position);
        if (enabled && command.condition !== undefined) {
          const condition = watch.validateCondition(command.condition, checkVariable);
          conditions.push({ position, ...condition });
        }
        state.conditions = conditions.sort((a, b) => a.position - b.position);
        state.breakpoints = next.sort((a, b) => a - b);
        break;
      }
      case "clearWatchpoints":
        delete state.watchpoints;
        break;
      case "watchpoint": {
        const { name, enabled } = command;
        checkVariable(name);
        if (typeof enabled !== "boolean") throw new Error("Enable or disable the watchpoint.");
        const next = new Set(state.watchpoints);
        if (enabled) next.add(name);
        else next.delete(name);
        if (next.size > 16) throw new Error("Use up to 16 watchpoints.");
        state.watchpoints = [...next];
        break;
      }
      case "releaseAll":
        delete state.forces;
        break;
      case "release":
      case "force": {
        if (!forceable.includes(command.name)) throw new Error("Choose a forceable variable from the saved program.");
        const next = forces.filter(f => f.name !== command.name);
        if (command.action === "force") {
          const force = watch.encode(command.name, command.value);
          if (next.length >= manifest.debug.maxForces) throw new Error(`Use up to ${manifest.debug.maxForces} simultaneous forces.`);
          const alias = next.find(f => overlaps(f, force));
          if (alias) throw new Error(`This variable overlaps the force on ${alias.name}. Release it first.`);
          next.push({ ...force, pending: true });
        }
        state.forces = next;
        break;
      }
    }
  }

  function describe(state: DebugState) {
    return {
      breakable, breakpoints: state.breakpoints ?? [], stoppedAt: state.stop?.position,
      conditions: state.conditions ?? [], condition: state.stop?.condition, conditionLimits,
      watchable, watchpoints: state.watchpoints ?? [],
      changes: state.stop?.changes, changedBy: state.stop?.changedBy,
      forceable, forces: (state.forces ?? []).map(({ name, value, pending }) => ({ name, value, pending })),
    };
  }

  return { configure, describe, pcs, positions, writtenAt };
}
