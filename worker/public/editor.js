import { $, add, api, label } from "./ui.js";
import { openStudio } from "./studio.js";

const dialog = $("#editor");
const form = $("#scenario-form");
const name = $("#scenario-name");
const number = $("#scenario-unit");
const cycle = $("#cycle");
const phases = $("#phases");
const zplc = $("#zplc");
const program = $("#program");
const values = new Map();
const drafts = new Map();
let model, original, editing, submitted, onSaved, settingsAtOpen, ladder;

function numeric(parent, value, min = 0, max = 65535) {
  const input = add(parent, "input");
  Object.assign(input, { type: "number", value, min, max, required: true });
  return input;
}

function showPhases() {
  $("#cycle-bar").replaceChildren();
  let total = 0;
  Array.from(phases.children).forEach((row, i) => {
    const color = ["#194bd3", "#169b91", "#e49a27", "#7550cd"][i % 4];
    const [duration, value] = row.querySelectorAll("input");
    const seconds = duration.valueAsNumber || 0;
    total += seconds;
    row.style.setProperty("--phase", color);
    row.firstChild.textContent = i + 1;
    duration.setAttribute("aria-label", `Phase ${i + 1} seconds`);
    value.setAttribute("aria-label", `Phase ${i + 1} ${label(model.environment).toLowerCase()}`);
    row.lastChild.setAttribute("aria-label", `Remove phase ${i + 1}`);
    row.lastChild.disabled = phases.childElementCount === 1;
    const segment = add($("#cycle-bar"), "span");
    segment.style.setProperty("--phase", color);
    segment.style.flex = Math.max(seconds, 1);
  });
  $("#add-phase").disabled = phases.childElementCount >= 32;
  $("#duration").textContent = `Repeats every ${total} s`;
}

function addPhase({ seconds, value }) {
  const row = add(phases, "div", undefined, "phase");
  add(row, "b");
  numeric(row, seconds, 1, 86400).oninput = showPhases;
  numeric(row, value);
  const remove = add(row, "button", "✕");
  remove.type = "button";
  remove.onclick = () => { row.remove(); showPhases(); };
}

function toggleCycle() {
  const input = values.get(model.environment);
  const enabled = cycle.checked;
  $("#schedule").hidden = !enabled;
  if (!input) return;
  input.disabled = enabled;
  input.parentElement.hidden = enabled;
  if (enabled && !phases.childElementCount) {
    const value = input.valueAsNumber || 0;
    addPhase({ seconds: 30, value });
    addPhase({ seconds: 30, value: Math.min(65535, value + 3) });
  }
  for (const field of phases.querySelectorAll("input")) field.disabled = !enabled;
  if (enabled) showPhases();
}

function updateProgram() {
  const length = program.value.length;
  program.readOnly = !!ladder;
  $("#program-label").textContent = ladder ? "Generated Structured Text" : "Structured Text";
  $("#program-language").textContent = ladder ? "Ladder logic · " + ladder.rungs.length + " rungs" : "Structured Text or ladder logic";
  $("#program-size").textContent = ladder ? "Edit the diagram in PLC Studio." : `${length} / 8192 characters`;
  // Let users paste a longer program and trim it without silently dropping code.
  program.setCustomValidity(!ladder && length > 8192 ? "Use up to 8192 characters." : "");
  $("#example").disabled = program.value === model.zplc.program;
}

function toggleController() {
  $("#program-editor").hidden = program.disabled = !zplc.checked;
}

function showModel(models) {
  model = models.find(m => m.model === form.elements.model.value);
  const source = drafts.get(model.model) ?? (original?.model === model.model ? original : undefined);
  if (source) zplc.checked = source.program !== undefined;
  ladder = source?.ladder ?? source?.draftLadder;
  program.value = source?.program ?? source?.draftProgram ?? model.zplc.program;
  for (const direction of ["inputs", "outputs"]) {
    const list = $("#pin-" + direction);
    list.replaceChildren();
    for (const pin of model.zplc[direction]) {
      add(list, "dt", pin.address);
      add(list, "dd", pin.name);
    }
  }
  updateProgram();
  toggleController();
  const groups = { conditions: $("#conditions") };
  values.clear();
  groups.conditions.replaceChildren();
  $("#extra-values").replaceChildren();
  const headings = { holding_registers: "Setpoints and rates", coils: "Control coils", outputs: "Initial outputs" };
  for (const [key, title] of Object.entries(headings)) {
    const details = add($("#extra-values"), "details");
    add(details, "summary", title);
    if (key === "outputs") add(details, "p", "The model recalculates these values on the first tick.");
    groups[key] = add(details, "div", undefined, "editor-grid");
  }
  for (const point of model.points) {
    const { name, table, addr } = point;
    const output = table === "discrete_inputs" || name === "water_released";
    const key = output ? "outputs" : table === "input_registers" ? "conditions" : table;
    const field = add(groups[key], "label");
    field.title = `${label(table)} · ${addr} · ${name}`;
    const value = source?.initial[name] ?? point.value;
    let input;
    if (table === "coils" || table === "discrete_inputs") {
      field.className = "check";
      input = add(field, "input");
      input.type = "checkbox";
      input.checked = !!value;
      field.append(label(name));
    } else {
      const suffix = { water_level: " (%)", ambient: " (°C)", temperature: " (°C)", volume: " (mL)" };
      field.append(label(name) + (suffix[name] ?? ""));
      input = numeric(field, value, 0, name === "water_level" ? 100 : 65535);
    }
    input.name = name;
    values.set(name, input);
  }
  $("#environment").hidden = !model.environment;
  phases.replaceChildren();
  cycle.checked = !!source?.cycle;
  if (model.environment) {
    const title = label(model.environment);
    $("#cycle-label").textContent = `Vary ${title.toLowerCase()} over time`;
    $("#value-title").textContent = title;
    source?.cycle?.phases.forEach(addPhase);
  }
  toggleCycle();
}

function definition() {
  const initial = {};
  for (const point of model.points) {
    const input = values.get(point.name);
    if (input.disabled) continue;
    const value = input.type === "checkbox" ? Number(input.checked) : input.valueAsNumber;
    if (value !== point.value) initial[point.name] = value;
  }
  const result = {
    unit: number.valueAsNumber, name: name.value.trim(), model: model.model,
    description: $("#scenario-description").value.trim(), initial,
  };
  if (zplc.checked) {
    if (ladder) result.ladder = ladder;
    else result.program = program.value;
  }
  if (cycle.checked) {
    result.cycle = {
      point: model.environment,
      phases: Array.from(phases.children, row => {
        const [duration, value] = row.querySelectorAll("input");
        return { seconds: duration.valueAsNumber, value: value.valueAsNumber };
      }),
    };
  }
  return result;
}

function settings() {
  const { model, initial, cycle, program, ladder } = definition();
  return JSON.stringify([model, initial, cycle, program, ladder]);
}

function showImpact() {
  if (!editing) return;
  const reset = settings() !== settingsAtOpen;
  $("#save").textContent = reset ? "Save and reset" : "Save changes";
  $("#editor-note").hidden = reset;
  $("#reset-warning").hidden = !reset;
}

async function save(remove = false) {
  if (submitted) return;
  if (remove && !confirm(`Delete “${original.name}”, its history and any saved debug sessions for everyone on unit ${original.unit}?`)) return;
  submitted = true;
  $("#editor-error").hidden = true;
  $("#save").disabled = $("#delete").disabled = true;
  try {
    const path = editing ? "units/" + original.unit : "units";
    const method = remove ? "DELETE" : editing ? "PUT" : "POST";
    const saved = await api(path, method, remove ? undefined : definition(), editing ? original.revision : undefined);
    dialog.close();
    onSaved(saved, original?.unit);
  } catch (error) {
    $("#editor-error").textContent = error.message;
    $("#editor-error").hidden = false;
  } finally {
    submitted = false;
    $("#save").disabled = $("#delete").disabled = false;
  }
}

export function openEditor({ models, catalog, source, edit = false, saved }) {
  original = source;
  editing = edit;
  onSaved = saved;
  form.reset();
  drafts.clear();
  $("#pin-map").open = false;
  $("#reset-warning").hidden = true;
  $("#editor-title").textContent = edit ? "Edit scenario" : source ? "Duplicate scenario" : "New scenario";
  $("#delete").hidden = !edit;
  $("#save").textContent = edit ? "Save changes" : "Create scenario";
  $("#editor-error").hidden = true;
  $("#editor-note").hidden = false;
  $("#editor-note").textContent = edit
    ? "Changing the model, controller, starting values or cycle resets this unit for everyone. Renaming preserves the current state."
    : "This scenario will be shared with everyone in this lab and start paused at tick zero.";
  name.value = edit ? source.name : source ? source.name.slice(0, 73) + " (copy)" : "";
  name.setCustomValidity("");
  $("#scenario-description").value = source?.description ?? "";
  const used = new Set(catalog.map(s => s.unit));
  let next = 1;
  while (used.has(next)) next++;
  number.value = edit ? source.unit : next;
  number.disabled = edit;
  number.setCustomValidity("");
  number.oninput = () => number.setCustomValidity(used.has(number.valueAsNumber) ? "This unit is already in use." : "");
  form.elements.model.value = source?.model ?? "dam";
  $("#models").onchange = () => {
    drafts.set(model.model, { ...definition(), draftProgram: program.value, draftLadder: ladder,
      program: zplc.checked ? program.value : undefined });
    showModel(models);
  };
  showModel(models);
  settingsAtOpen = settings();
  dialog.showModal();
  $(".editor-content").scrollTop = 0;
  name.select();
}

name.oninput = () => name.setCustomValidity(name.value.trim() ? "" : "Enter a scenario name.");
zplc.onchange = toggleController;
program.oninput = updateProgram;
$("#open-studio").onclick = () => openStudio({
  title: name.value || "Scenario draft", model, project: { program: program.value, ladder },
  accept(result) {
    ladder = result.ladder;
    program.value = result.program;
    updateProgram();
    showImpact();
  },
});
$("#example").onclick = () => {
  if (program.value && !confirm("Replace this program with the model’s example?")) return;
  ladder = undefined;
  program.value = model.zplc.program;
  updateProgram();
  showImpact();
  program.focus();
};
cycle.onchange = toggleCycle;
form.onchange = form.oninput = showImpact;
phases.onclick = event => { if (event.target.matches("button")) showImpact(); };
$("#add-phase").onclick = () => {
  addPhase({ seconds: 30, value: phases.lastChild.children[2].valueAsNumber || 0 });
  showPhases();
  showImpact();
  phases.lastChild.children[1].focus();
};
$("#cancel").onclick = $("#close-editor").onclick = () => { if (!submitted) dialog.close(); };
dialog.oncancel = event => { if (submitted) event.preventDefault(); };
$("#delete").onclick = () => save(true);
form.onsubmit = event => { event.preventDefault(); save(); };
