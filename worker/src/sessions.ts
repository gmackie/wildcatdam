import type { Value } from "./debug.ts";
import type { DebugState } from "./debugger.ts";
import type { Scenario, Simulation } from "./scenarios.ts";
import { format, formatVersion, type SessionFile, type Settings } from "./share.ts";

const sessionLimit = 12;
export type SessionCommand =
  | { action: "saveSession"; name: string; pins?: string[]; replaceId?: string }
  | { action: "restoreSession"; id: string; mode: "settings" | "checkpoint" }
  | { action: "deleteSession"; id: string };

type Entry = {
  id: string;
  name: string;
  savedAt: number;
  version: string;
  settingsOnly?: true;
  ticks?: number;
  stoppedAt?: number;
  changedBy?: string;
  fault: boolean;
  breakpoints: number;
  watchpoints: number;
  pins: number;
  forces: { name: string; value: Value; pending: boolean }[];
};
export type Saved = { state: Simulation; pins: string[] };
type Stored = { state: Simulation | DebugState; pins: string[] };
type Failure = { status: 400 | 409; error: string };
type Result = Failure | { restored?: Saved };
type Storage = Pick<SyncKvStorage, "get" | "put" | "delete">;

const incompatible: Failure = { status: 409, error: "This session belongs to a different program or simulation version." };
const noCheckpoint: Failure = { status: 409, error: "This session has debugger settings only." };
const chooseMode: Failure = { status: 400, error: "Choose debugger settings or a full checkpoint." };

function isMode(mode: unknown): mode is "settings" | "checkpoint" {
  return mode === "settings" || mode === "checkpoint";
}

// Files name variables and source positions. The importing Worker resolves
// memory addresses again from its own compiled program.
function settings({ state, pins }: Stored): Settings {
  const conditions = new Map(state.conditions?.map(({ position, ...condition }) => [position, condition]));
  return {
    pins, watchpoints: state.watchpoints ?? [],
    breakpoints: (state.breakpoints ?? []).map(position => {
      const condition = conditions.get(position);
      return condition ? { position, condition } : { position };
    }),
    forces: (state.forces ?? []).map(({ name, value }) => ({ name, value })),
  };
}

function fields(input: unknown, label: string, allowed: string[]) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error(`Expected an object for ${label}.`);
  const extra = Object.keys(input).find(key => !allowed.includes(key));
  if (extra !== undefined) throw new Error(`Unknown field "${extra.slice(0, 40)}" in ${label}.`);
  return input as Record<string, unknown>;
}

function items(input: unknown, label: string, limit: number): unknown[] {
  if (!Array.isArray(input) || input.length > limit) throw new Error(`Expected a list of up to ${limit} ${label}.`);
  return input;
}

// Replay a file through the same checks as live debugger commands.
function readSettings(scenario: Scenario, file: Record<string, unknown>): DebugState {
  const state: DebugState = {};
  const configure = scenario.configureDebug!;
  for (const item of items(file.breakpoints, "breakpoints", 64)) {
    const { position, condition } = fields(item, "breakpoint", ["position", "condition"]);
    if (state.breakpoints?.includes(position as number)) throw new Error("A breakpoint appears twice.");
    configure(state, { action: "breakpoint", position: position as number, enabled: true, condition });
  }
  for (const name of items(file.watchpoints, "watchpoints", 64)) {
    if (state.watchpoints?.includes(name as string)) throw new Error("A watchpoint appears twice.");
    configure(state, { action: "watchpoint", name: name as string, enabled: true });
  }
  for (const item of items(file.forces, "forces", 64)) {
    const { name, value } = fields(item, "force", ["name", "value"]);
    if (state.forces?.some(f => f.name === name)) throw new Error("A forced variable appears twice.");
    configure(state, { action: "force", name: name as string, value });
  }
  return state;
}

// Keep the small, per-unit directory separate from the execution images.
// Polls only read summaries. Each restore gets a fresh copy from Durable
// Object storage, so subsequent scans cannot mutate the saved checkpoint.
export class DebugSessions {
  #kv: Storage;
  #key: string;
  #entries?: Entry[];

  constructor(kv: Storage, unit: number) {
    this.#kv = kv;
    this.#key = "sessions:" + unit;
  }

  get #index() {
    return this.#entries ??= this.#kv.get<Entry[]>(this.#key) ?? [];
  }

  #write(entries: Entry[]) {
    if (entries.length) this.#kv.put(this.#key, entries);
    else this.#kv.delete(this.#key);
    this.#entries = entries;
  }

  clear() {
    for (const entry of this.#index) this.#kv.delete(this.#key + ":" + entry.id);
    this.#write([]);
  }

  describe(currentVersion: string) {
    return {
      sessionLimit,
      sessions: this.#index.map(({ version, settingsOnly, ...summary }) => ({
        ...summary, checkpoint: !settingsOnly, compatible: version === currentVersion,
      })),
    };
  }

  // Adds a save, optionally in place of another. Nothing here touches the live unit.
  #add(scenario: Scenario, input: unknown, saved: Stored, now: number, previous?: Entry): Failure | undefined {
    const name = typeof input === "string" ? input.trim() : "";
    if (!name || name.length > 64 || /[\x00-\x1f\x7f]/.test(name)) {
      return { status: 400, error: "Enter a session name of 1 to 64 characters on one line." };
    }
    const { state, pins } = saved;
    const variables = new Set(scenario.debug!({}).variables.map(v => v.name));
    if (!Array.isArray(pins) || pins.length > variables.size || pins.some(pin => !variables.has(pin)) ||
        new Set(pins).size !== pins.length) {
      return { status: 400, error: "Choose distinct pinned variables from the saved program." };
    }
    const others = this.#index.filter(item => item !== previous);
    if (others.some(item => item.name.toLowerCase() === name.toLowerCase())) {
      return { status: 409, error: "That session name is in use. Choose another name or update the existing session." };
    }
    if (others.length >= sessionLimit) {
      return { status: 409, error: `Each unit can save ${sessionLimit} sessions. Update or delete an existing one.` };
    }
    // A replacement gets a new ID so a confirmation from another browser
    // can never restore or delete different forces under the same name.
    const entry: Entry = {
      id: crypto.randomUUID(), name, version: scenario.version, savedAt: now,
      ...("ticks" in state ? { ticks: state.ticks } : { settingsOnly: true }),
      stoppedAt: state.stop?.position, changedBy: state.stop?.changedBy, fault: "fault" in state && !!state.fault,
      breakpoints: state.breakpoints?.length ?? 0, watchpoints: state.watchpoints?.length ?? 0,
      pins: pins.length, forces: (state.forces ?? []).map(({ name, value, pending }) => ({ name, value, pending })),
    };
    this.#kv.put<Stored>(this.#key + ":" + entry.id, saved);
    if (previous) this.#kv.delete(this.#key + ":" + previous.id);
    this.#write([entry, ...others]);
  }

  // The Worker adds the scenario fingerprint and seals any checkpoint.
  export(scenario: Scenario, id: unknown, mode: unknown): Failure | { file: Omit<SessionFile, "scenario">; checkpoint?: Saved } {
    if (!isMode(mode)) return chooseMode;
    const entry = this.#index.find(item => item.id === id);
    if (!entry) return { status: 409, error: "This session changed or was deleted. Choose it again." };
    if (entry.version !== scenario.version) return incompatible;
    if (mode === "checkpoint" && entry.settingsOnly) return noCheckpoint;
    const saved = this.#kv.get<Stored>(this.#key + ":" + entry.id);
    if (!saved) return { status: 409, error: "This checkpoint is unavailable." };
    return {
      file: { format, version: formatVersion, name: entry.name, ...settings(saved) },
      ...(mode === "checkpoint" && { checkpoint: saved as Saved }),
    };
  }

  // The caller compares the file's fingerprint with this scenario and opens
  // the seal. A checkpoint must agree with the readable settings beside it,
  // so nobody can review one set of forces and restore another.
  import(scenario: Scenario, input: Record<string, unknown>, matches: boolean, checkpoint: Saved | undefined, now: number): Failure | undefined {
    if (!isMode(input.mode)) return chooseMode;
    try {
      const file = fields(input.file, "session file", ["format", "version", "name", "scenario", "pins",
        "watchpoints", "breakpoints", "forces", "checkpoint"]);
      if (file.format !== format) throw new Error("Choose a Wildcat debug session file.");
      if (file.version !== formatVersion) throw new Error("This session file uses an unsupported version.");
      if (!matches) return incompatible;
      const draft: Stored = { state: readSettings(scenario, file), pins: items(file.pins, "pinned variables", 512) as string[] };
      if (input.mode === "checkpoint") {
        if (!checkpoint) {
          throw new Error("This checkpoint is missing, damaged or from another lab. Import debugger settings only.");
        }
        if (JSON.stringify(settings(checkpoint)) !== JSON.stringify(settings(draft))) {
          throw new Error("The settings in this file were edited after export. Import debugger settings only.");
        }
      }
      return this.#add(scenario, input.name, input.mode === "checkpoint" ? checkpoint! : draft, now);
    } catch (error) {
      return { status: 400, error: error instanceof Error ? error.message : "Invalid session file." };
    }
  }

  apply(scenario: Scenario, state: Simulation, command: SessionCommand, now: number): Result {
    const id = command.action === "saveSession" ? command.replaceId : command.id;
    if ((id === undefined && command.action !== "saveSession") ||
        (id !== undefined && (typeof id !== "string" || !id))) {
      return { status: 400, error: "Choose a saved debug session." };
    }
    const entry = this.#index.find(item => item.id === id);
    if (id !== undefined && !entry) return { status: 409, error: "This session changed or was deleted. Choose it again." };

    if (command.action === "saveSession") {
      return this.#add(scenario, command.name, { state, pins: command.pins === undefined ? [] : command.pins }, now, entry) ?? {};
    }

    const key = this.#key + ":" + id;
    if (command.action === "deleteSession") {
      this.#kv.delete(key);
      this.#write(this.#index.filter(item => item.id !== id));
      return {};
    }
    if (!isMode(command.mode)) return chooseMode;
    if (entry?.version !== scenario.version) return incompatible;
    if (command.mode === "checkpoint" && entry.settingsOnly) return noCheckpoint;
    if (command.mode === "settings" && state.fault) {
      return { status: 409, error: "Reset the faulted unit or restore a full checkpoint first." };
    }
    const saved = this.#kv.get<Stored>(key);
    if (!saved) return { status: 409, error: "This checkpoint is unavailable." };
    // Memory images and force addresses come only from this lab. Both modes
    // use the server's snapshot of this exact program and model.
    const { breakpoints, conditions, watchpoints, forces } = saved.state;
    const restored: Simulation = command.mode === "checkpoint" ? saved.state as Simulation : {
      ...state, breakpoints, conditions, watchpoints,
      forces: forces?.map(force => ({ ...force, pending: true })),
    };
    restored.paused = true;
    restored.lastTick = now;
    return { restored: { state: restored, pins: saved.pins } };
  }
}
