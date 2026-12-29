import { $, add, conditionLabel } from "./ui.js";

const dialog = add(document.body, "dialog");
dialog.id = "bp-dialog";
dialog.setAttribute("aria-labelledby", "bp-title");
dialog.innerHTML = `
  <h2 id="bp-title">Breakpoints</h2>
  <p id="bp-help"></p>
  <form id="bp-form">
    <fieldset id="bp-fields" aria-describedby="bp-help">
      <div class="bp-pair">
        <label>Position<select id="bp-position"></select></label>
        <label>Pause<select id="bp-mode">
          <option value="when">When condition is true</option>
          <option value="always">Always</option>
        </select></label>
      </div>
      <fieldset id="bp-condition">
        <div id="bp-tree"></div>
        <div class="bp-caption"><strong>Expression</strong><span id="bp-count"></span></div>
        <output id="bp-preview" aria-label="Breakpoint expression"></output>
      </fieldset>
    </fieldset>
    <p id="bp-error" role="alert" hidden></p>
    <div class="bp-actions">
      <button type="button" id="bp-remove">Remove</button>
      <button type="button" id="bp-cancel">Cancel</button>
      <button type="submit" id="bp-save" class="primary">Set breakpoint</button>
    </div>
  </form>
  <section id="bp-active" aria-labelledby="bp-heading">
    <h3 id="bp-heading">Active breakpoints</h3>
    <div id="bp-list"></div>
  </section>`;

const position = $("#bp-position"), mode = $("#bp-mode"), tree = $("#bp-tree");
const names = ["=", "<>", ">", ">=", "<", "<="];
const operators = ["Equal", "Not equal", "Greater than", "At least", "Less than", "At most"];
let debug, ladder, send, types, original, listKey, saving = false;

function category(type) {
  if (/^W?STRING(\[\d+\])?$/.test(type)) return "string";
  if (/^(?:U?[SDL]?INT|BYTE|[DL]?WORD|L?REAL|TIME|TOD|TIME_OF_DAY|DATE|DT|DATE_AND_TIME)$/.test(type)) return "number";
  return type === "BOOL" ? "boolean" : "enum:" + type;
}

function comparison(parent, initial) {
  const row = add(parent, "div", undefined, "bp-rule");
  row.setAttribute("role", "group");
  row.innerHTML = `
    <span class="bp-number" aria-hidden="true"></span>
    <label>Variable<select class="bp-name"></select></label>
    <label>Operator<select class="bp-op"></select></label>
    <label>Compare with<select class="bp-kind">
      <option value="value">Value</option><option value="other">Variable</option>
    </select></label>
    <label class="bp-literal"></label>
    <label class="bp-reference">Other variable<select class="bp-other"></select></label>
    <button type="button" class="bp-remove-condition" title="Remove condition">×</button>`;
  const variable = row.querySelector(".bp-name"), op = row.querySelector(".bp-op");
  const kind = row.querySelector(".bp-kind"), other = row.querySelector(".bp-other");
  const label = row.querySelector(".bp-literal");
  for (const [name, type] of types) variable.add(new Option(name + " · " + type, name));
  if (initial?.name) variable.value = initial.name;

  function operand() {
    const literal = kind.value === "value";
    other.parentElement.hidden = other.disabled = literal;
    label.hidden = label.firstElementChild.disabled = !literal;
  }

  function fields(condition) {
    const type = types.get(variable.value);
    const group = category(type);
    op.replaceChildren();
    for (const [i, symbol] of names.entries()) {
      if (i >= 2 && group !== "number") break;
      op.add(new Option(symbol + "  " + operators[i], symbol));
    }
    if (condition?.op) op.value = condition.op;
    label.textContent = type === "TIME" ? "Value (ms)" : group.startsWith("enum:") ? "Enum label" : "Value";
    const field = add(label, type === "BOOL" ? "select" : group === "string" ? "textarea" : "input", undefined, "bp-value");
    if (variable.id) field.id = "bp-value";
    if (type === "BOOL") {
      for (const b of [true, false]) field.add(new Option(b ? "TRUE" : "FALSE", String(b)));
      field.value = String(condition?.value ?? true);
    } else {
      field.spellcheck = false;
      field.autocomplete = "off";
      field.required = group !== "string";
      field.placeholder = group === "string" ? "Exact text" : type;
      field.value = condition?.value ?? "";
      if (group === "string") field.rows = 1;
    }
    other.replaceChildren();
    for (const [name, right] of types) {
      if (category(right) === group && (name !== variable.value || condition?.other === name)) {
        other.add(new Option(name + " · " + right, name));
      }
    }
    kind.options[1].disabled = !other.length;
    if (!other.length) kind.value = "value";
    if (condition?.other) {
      kind.value = "other";
      other.value = condition.other;
    }
    operand();
  }
  fields(initial);
  variable.onchange = () => fields();
  kind.onchange = operand;
  row.querySelector(".bp-remove-condition").onclick = () => removeItem(row);
  return row;
}

function group(parent, depth, initial) {
  const box = add(parent, "fieldset", undefined, "bp-group");
  box.setAttribute("aria-label", depth === 1 ? "Breakpoint conditions" : "Nested group");
  const head = add(box, "div", undefined, "bp-tools");
  head.innerHTML = `
    <select class="bp-logic" aria-label="Combine conditions">
      <option value="AND">Match all (AND)</option>
      <option value="OR">Match any (OR)</option>
    </select>
    <button type="button" class="bp-add-condition">+ Condition</button>
    <button type="button" class="bp-add-group">+ Group</button>`;
  const logic = head.querySelector(".bp-logic");
  if (initial?.conditions) logic.value = initial.op;
  const items = add(box, "div", undefined, "bp-items");
  for (const child of initial?.conditions ?? [initial]) {
    if (child?.conditions) group(items, depth + 1, child);
    else comparison(items, child);
  }
  head.querySelector(".bp-add-condition").onclick = () => focusItem(comparison(items));
  const nest = head.querySelector(".bp-add-group");
  nest.hidden = depth >= debug.conditionLimits.depth;
  nest.onclick = () => focusItem(group(items, depth + 1, {
    op: logic.value === "AND" ? "OR" : "AND", conditions: [null, null],
  }));
  if (depth > 1) {
    const remove = add(head, "button", "×", "bp-remove-group");
    remove.type = "button";
    remove.title = "Remove group";
    remove.setAttribute("aria-label", remove.title);
    remove.onclick = () => removeItem(box);
  }
  return box;
}

function focusItem(item) {
  updateRows();
  edited();
  item.querySelector(".bp-name").focus();
  item.scrollIntoView({ block: "nearest" });
}

function removeItem(item) {
  const items = item.parentElement;
  const sibling = item.nextElementSibling ?? item.previousElementSibling;
  item.remove();
  focusItem(sibling ?? comparison(items));
}

// The draft stays in the controls through live polls. Use the same tree for
// the preview and the request, collapsing one-item groups to their child.
function expression(node) {
  if (node.classList.contains("bp-group")) {
    const conditions = Array.from(node.querySelector(".bp-items").children, expression);
    return conditions.length === 1 ? conditions[0] : { op: node.querySelector(".bp-logic").value, conditions };
  }
  const name = node.querySelector(".bp-name").value;
  const op = node.querySelector(".bp-op").value;
  if (node.querySelector(".bp-kind").value === "other") return { name, op, other: node.querySelector(".bp-other").value };
  const value = node.querySelector(".bp-value").value;
  return { name, op, value: types.get(name) === "BOOL" ? value === "true" : value };
}

function updateRows() {
  const rules = tree.querySelectorAll(".bp-rule");
  const max = debug.conditionLimits.comparisons;
  for (const [i, row] of rules.entries()) {
    row.setAttribute("aria-label", "Comparison " + (i + 1));
    row.querySelector(".bp-number").textContent = i + 1;
    const remove = row.querySelector(".bp-remove-condition");
    remove.hidden = row.parentElement.childElementCount === 1;
    remove.setAttribute("aria-label", "Remove condition " + (i + 1));
  }
  // Keep the original control IDs on the first comparison when deleting rows.
  for (const id of ["bp-name", "bp-op", "bp-kind", "bp-other", "bp-value"]) rules[0].querySelector("." + id).id = id;
  for (const button of tree.querySelectorAll(".bp-add-condition")) button.disabled = rules.length >= max;
  for (const button of tree.querySelectorAll(".bp-add-group")) button.disabled = rules.length + 2 > max;
  $("#bp-count").textContent = `${rules.length} / ${max} comparisons`;
}

function edited() {
  if (!debug) return;
  if (mode.value === "when") $("#bp-preview").textContent = conditionLabel(expression(tree.firstElementChild), debug.variables);
  error();
  availability();
}

function error(message = "") {
  $("#bp-error").textContent = message;
  $("#bp-error").hidden = !message;
  tree.querySelector(".bp-invalid")?.classList.remove("bp-invalid");
  const index = message.match(/^Comparison (\d+)/)?.[1];
  if (index) {
    const row = tree.querySelectorAll(".bp-rule")[Number(index) - 1];
    row?.classList.add("bp-invalid");
    row?.scrollIntoView({ block: "nearest" });
  }
}

function breakpoint(n) {
  return debug.conditions.find(c => c.position === n) ?? (debug.breakpoints.includes(n) ? { position: n } : null);
}

function location(n) {
  return (ladder ? "Rung " : "Line ") + n;
}

function list() {
  const key = JSON.stringify([debug.breakpoints, debug.conditions]);
  if (key === listKey) return;
  listKey = key;
  $("#bp-list").replaceChildren();
  $("#bp-active").hidden = !debug.breakpoints.length;
  for (const n of debug.breakpoints) {
    const current = breakpoint(n);
    const button = add($("#bp-list"), "button");
    button.type = "button";
    button.classList.toggle("is-conditional", !!current.op);
    button.dataset.position = n;
    button.setAttribute("aria-pressed", n === Number(position.value));
    add(button, "strong", location(n));
    add(button, "span", conditionLabel(current, debug.variables));
    button.onclick = () => { select(n); mode.focus(); };
  }
}

function availability() {
  const changed = !saving && JSON.stringify(breakpoint(Number(position.value))) !== original;
  $("#bp-fields").disabled = saving || !send;
  $("#bp-active").inert = saving;
  $("#bp-save").disabled = $("#bp-remove").disabled = saving || !send || changed;
  if (changed) error("This breakpoint changed elsewhere. Select it again or reopen Breakpoints to load the new settings.");
}

function select(n) {
  position.value = n;
  const current = breakpoint(n);
  original = JSON.stringify(current);
  mode.value = !types.size || current && !current.op ? "always" : "when";
  mode.options[0].disabled = !types.size;
  tree.replaceChildren();
  if (types.size) {
    group(tree, 1, current);
    updateRows();
    tree.scrollTop = 0;
  }
  mode.onchange();
  $("#bp-remove").hidden = !current;
  $("#bp-save").textContent = current ? "Save changes" : "Set breakpoint";
  for (const button of $("#bp-list").children) button.setAttribute("aria-pressed", button.dataset.position === position.value);
}

async function apply(enabled) {
  if (!send || saving) return;
  const payload = { action: "breakpoint", position: Number(position.value), enabled };
  if (enabled && mode.value === "when") payload.condition = expression(tree.firstElementChild);
  saving = true;
  error();
  availability();
  try {
    if (await send(payload)) dialog.close();
    else error($("#studio-diagnostic").textContent || "Could not update this breakpoint.");
  } finally {
    saving = false;
    if (dialog.open) availability();
  }
}

export function openBreakpoint(n) {
  if (saving || !send || !debug?.breakable.length || dialog.open) return;
  const visible = new Set(debug.watchable);
  types = new Map(debug.variables.filter(v => visible.has(v.name)).map(v => [v.name, v.type]));
  position.replaceChildren();
  for (const p of debug.breakable) position.add(new Option(location(p), p));
  $("#bp-help").textContent = `Pause before the selected ${ladder ? "rung" : "line"} runs. Breakpoints affect everyone on this unit.`;
  listKey = null;
  list();
  const hit = debug.breakpoints.includes(debug.stoppedAt) ? debug.stoppedAt : undefined;
  select(n ?? hit ?? debug.breakpoints[0] ?? debug.breakable[0]);
  dialog.showModal();
  dialog.scrollTop = 0;
  if (n && mode.value === "when") $("#bp-name").focus();
}

export function updateBreakpoints(snapshot, isLadder, command) {
  const stale = !snapshot?.breakable?.length || ladder !== isLadder;
  debug = snapshot;
  ladder = isLadder;
  send = command;
  if (!dialog.open) return;
  if (stale) return dialog.close();
  if (!saving) list();
  availability();
}

$("#studio-breakpoints").onclick = () => openBreakpoint();
position.onchange = () => select(Number(position.value));
mode.onchange = () => {
  $("#bp-condition").hidden = $("#bp-condition").disabled = mode.value === "always";
  edited();
};
tree.onchange = edited;
tree.oninput = event => { if (event.target.matches("input, textarea")) edited(); };
$("#bp-form").onsubmit = event => { event.preventDefault(); apply(true); };
$("#bp-remove").onclick = () => apply(false);
$("#bp-cancel").onclick = () => dialog.close();
