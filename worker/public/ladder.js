import { add, conditionLabels, pad } from "./ui.js";

const contacts = {
  NO: "Normally open", NC: "Normally closed", RISING: "Rising edge", FALLING: "Falling edge",
  "=": "Equal", "<>": "Not equal", ">": "Greater than", ">=": "At least", "<": "Less than", "<=": "At most",
};
const coils = {
  OUT: "Coil", NOT: "Inverted coil", SET: "Set", RESET: "Reset",
  TON: "On delay", TOF: "Off delay", TP: "Pulse", CTU: "Count up", CTD: "Count down",
};
const timer = op => ["TON", "TOF", "TP"].includes(op);
const counter = op => op === "CTU" || op === "CTD";
const block = op => timer(op) || counter(op);
const comparison = op => ["=", "<>", ">", ">=", "<", "<="].includes(op);
const equal = (a, b) => a.toLowerCase() === b.toLowerCase();
// A selection is a rung, a branch and a contact index, or one of these two endpoints.
const COIL = -1, WIRE = -2;

function button(parent, text, title, click, disabled = false) {
  const node = add(parent, "button", text);
  Object.assign(node, { type: "button", title, onclick: click, disabled });
  node.setAttribute("aria-label", title);
  return node;
}

function field(parent, title, tag = "input") {
  const wrapper = add(parent, "label", title);
  return add(wrapper, tag);
}

function dropdown(parent, title, items, value, change) {
  const menu = field(parent, title, "select");
  const options = Array.isArray(items) ? items.map(v => [v, v]) : Object.entries(items).map(([v, name]) => [v, v + " · " + name]);
  if (!options.some(([v]) => equal(v, value))) options.unshift([value, value + " (missing)"]);
  for (const [v, label] of options) {
    const item = add(menu, "option", label);
    item.value = v;
    item.selected = equal(v, value);
  }
  menu.onchange = () => change(menu.value);
  return menu;
}

function symbol(node, op) {
  if (block(op) || comparison(op)) {
    add(node, "span", op, "ld-box");
    return;
  }
  const coil = op in coils;
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 32 28");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  let d = coil ? "M8 2Q-4 14 8 26M24 2Q36 14 24 26" : "M7 2V26M25 2V26";
  if (op === "NC" || op === "NOT") d += "M3 26L29 2";
  path.setAttribute("d", d);
  svg.append(path);
  const mark = { SET: "S", RESET: "R", RISING: "P", FALLING: "N" }[op];
  if (mark) {
    const text = document.createElementNS(ns, "text");
    text.setAttribute("x", 16);
    text.setAttribute("y", 19);
    text.textContent = mark;
    svg.append(text);
  }
  node.append(svg);
}

// The diagram is authoritative. Each edit creates one history entry, including
// related changes such as renaming the references to an instance.
export function createLadder(parent, onChange) {
  parent.classList.add("ld");
  const tools = add(parent, "div", undefined, "ld-tools");
  const canvas = add(parent, "div", undefined, "ld-canvas");
  const sheet = add(canvas, "div", undefined, "ld-sheet");
  const inspector = add(parent, "div", undefined, "ld-inspector");
  const undo = [], redo = [];
  let diagram, pins, names, power, values, readOnly = false, editingLocals = false;
  let r, b, c, typing, selected, breakpoints, onToggle, onOpen;
  const rung = () => diagram.rungs[r];
  const branch = () => rung().branches[b];
  const current = () => c < 0 ? rung().coil : branch()[c];
  const snapshot = () => ({ diagram: structuredClone(diagram), r, b, c });

  function symbols() {
    const bool = [], numeric = [], targets = [], labels = new Map();
    for (const pin of [...pins.inputs, ...pins.outputs]) {
      const name = pin.name.replaceAll(".", "_");
      labels.set(name, pin.address);
      (pin.address.startsWith("%IW") ? numeric : bool).push(name);
      if (pin.address.startsWith("%Q")) targets.push(name);
    }
    for (const name of diagram.locals) {
      bool.push(name);
      targets.push(name);
      labels.set(name, "BOOL");
    }
    for (const { coil } of diagram.rungs) {
      if (!block(coil.op)) continue;
      bool.push(coil.variable + ".Q");
      numeric.push(coil.variable + (timer(coil.op) ? ".ET" : ".CV"));
      labels.set(coil.variable + ".Q", coil.op);
    }
    return { bool, numeric, targets, labels };
  }

  function unique(prefix) {
    let i = 1;
    while (names.bool.some(v => equal(v.split(".")[0], prefix + i))) i++;
    return prefix + i;
  }

  function notify() {
    power = values = null;
    names = symbols();
    draw();
    onChange(structuredClone(diagram));
  }

  function change(action, input) {
    if (readOnly) return;
    if (!input || typing !== input) {
      if (undo.length === 64) undo.shift();
      undo.push(snapshot());
      redo.length = 0;
      typing = input;
    }
    action();
    notify();
    if (input) {
      input.onblur = () => { typing = null; };
      tools.firstChild.disabled = false;
      tools.children[1].disabled = true;
    } else {
      controls();
      if (!editingLocals) reveal();
    }
  }

  function back(from, to) {
    if (readOnly || !from.length) return;
    to.push(snapshot());
    ({ diagram, r, b, c } = from.pop());
    typing = null;
    editingLocals = false;
    notify();
    controls();
    reveal();
  }

  function addRung() {
    const used = diagram.rungs.map(row => row.coil.variable);
    let target = names.targets.find(t => !used.some(v => equal(t, v)));
    if (!target && diagram.locals.length < 32) {
      target = unique("Relay");
      diagram.locals.push(target);
    }
    diagram.rungs.splice(++r, 0, {
      comment: "", branches: [[{ op: "NO", variable: names.bool[0] }]],
      coil: { op: "OUT", variable: target ?? names.targets[0] },
    });
    b = 0;
    c = COIL;
  }

  function insertContact(compare = false) {
    c = c < 0 ? branch().length : c + 1;
    branch().splice(c, 0, compare
      ? { op: ">", variable: names.numeric[0], right: "0" }
      : { op: "NO", variable: names.bool[0] });
  }

  function removeContact() {
    branch().splice(c, 1);
    c = branch().length ? Math.min(c, branch().length - 1) : WIRE;
  }

  function move(list, index, step) {
    const item = list.splice(index, 1)[0];
    list.splice(index + step, 0, item);
    return index + step;
  }

  function setOperator(op) {
    const item = current();
    if (c >= 0) {
      if (comparison(op) !== comparison(item.op)) {
        branch()[c] = comparison(op) ? { op, variable: names.numeric[0], right: "0" } : { op, variable: names.bool[0] };
      } else item.op = op;
    } else if (!block(op)) {
      rung().coil = { op, variable: block(item.op) ? names.targets[0] : item.variable };
    } else {
      const variable = block(item.op) ? item.variable : unique(timer(op) ? "Timer" : "Count");
      rung().coil = counter(op)
        ? { op, variable, preset: item.reset ? item.preset : 5, reset: item.reset ?? "FALSE" }
        : { op, variable, preset: timer(item.op) ? item.preset : 1000 };
    }
  }

  function editName(input, declaration, key) {
    const original = declaration[key];
    const refs = [];
    input.value = original;
    input.maxLength = 32;
    input.pattern = "[A-Za-z][A-Za-z0-9_]{0,31}";
    input.required = true;
    // Capture the links once. A partially typed name may coincide with a
    // different declaration and must never redirect that declaration's uses.
    for (const row of diagram.rungs) {
      for (const item of [row.coil, ...row.branches.flat()]) {
        for (const field of ["variable", "right", "reset"]) {
          const v = item[field];
          if (v && equal(v.split(".")[0], original)) refs.push({ item, field, suffix: v.slice(original.length) });
        }
      }
    }
    input.oninput = () => change(() => {
      declaration[key] = input.value;
      for (const ref of refs) ref.item[ref.field] = input.value + ref.suffix;
    }, input);
  }

  // Only the controller's scan result drives power. Never evaluate a changed
  // program in the browser or infer a coil's state from its input.
  let displays = [], forced = new Set();
  function monitor(next, variables = [], forces = []) {
    power = next;
    forced = new Set(forces.filter(f => !f.pending).map(f => f.name));
    values = next && variables ? new Map(variables.map(v => [v.name, v.value])) : null;
    for (const show of displays) show(power);
  }

  function signal(node, value) {
    if (value == null) delete node.dataset.powered;
    else node.dataset.powered = String(value);
  }

  function paintBreakpoint(section, number) {
    const dot = section.querySelector(".ld-breakpoint");
    const active = !!breakpoints?.breakpoints.includes(number);
    const condition = breakpoints?.conditions.get(number);
    const stopped = breakpoints?.stoppedAt === number;
    dot.hidden = !breakpoints?.breakable.includes(number);
    dot.disabled = !onToggle;
    const action = (active ? "Remove" : "Set") + " breakpoint on rung " + number;
    dot.title = (condition ? "Pause when " + condition + "\n" : "") + action + "\nShift-click or right-click to edit the condition";
    dot.classList.toggle("is-conditional", !!condition);
    dot.setAttribute("aria-description", dot.title);
    dot.setAttribute("aria-pressed", active);
    section.classList.toggle("ld-stopped", stopped);
    section.classList.toggle("watch-stop", stopped && breakpoints.watchStop);
    section.querySelector(".ld-marker").setAttribute("aria-current", stopped ? "step" : "false");
  }

  function setBreakpoints(info, toggle, openBreakpoint) {
    const previous = breakpoints?.stoppedAt;
    const watchStop = !!info?.changes?.length;
    const key = info ? JSON.stringify([info.breakable, info.breakpoints, info.conditions, info.stoppedAt, watchStop, !!toggle]) : undefined;
    onToggle = toggle;
    onOpen = openBreakpoint;
    if (key === breakpoints?.key) return;
    breakpoints = info && { key, breakable: info.breakable, breakpoints: info.breakpoints, stoppedAt: info.stoppedAt,
      watchStop, conditions: conditionLabels(info) };
    Array.from(sheet.children).forEach((section, i) => paintBreakpoint(section, i + 1));
    if (info?.stoppedAt && previous !== info.stoppedAt) {
      sheet.children[info.stoppedAt - 1]?.scrollIntoView({ block: "start", inline: "start" });
    }
  }

  function select(row, line, col) {
    r = row;
    b = line;
    c = col;
    editingLocals = false;
    draw();
    controls();
    reveal();
  }

  function reveal() {
    if (!selected) return;
    selected.focus({ preventScroll: true });
    selected.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function device(parent, item, row, line, col) {
    const coil = col === COIL;
    const { variable, op, right, preset } = item;
    const title = [`Rung ${row + 1}`, coil ? "coil" : `branch ${line + 1} contact ${col + 1}`, variable, op, right].join(" ").trim();
    const node = button(parent, "", title, () => select(row, line, col));
    node.className = coil ? "ld-coil" : "ld-contact";
    if (r === row && c === col && (coil || b === line)) {
      node.setAttribute("aria-pressed", "true");
      selected = node;
    }
    const name = add(node, "span", variable || "Unnamed", "ld-name");
    if (variable.length > 16) name.classList.add("ld-long");
    symbol(node, op);
    const sub = block(op) ? `${preset ?? "—"}${timer(op) ? " ms" : ""}` : right ?? names.labels.get(variable) ?? "";
    const detail = add(node, "span", sub, "ld-sub");
    displays.push(state => {
      const data = state?.[row];
      const incoming = coil ? data?.energized : col === 0 ? !!data : data?.branches[line]?.[col - 1];
      const active = coil ? data?.output : data?.branches[line]?.[col];
      node.classList.toggle("ld-in", !!incoming);
      signal(node, active);
      const held = forced.has(variable) || forced.has(right) || (block(op) && forced.has(variable + ".Q"));
      name.classList.toggle("forced", held);
      let caption = sub;
      if (data && block(op)) {
        const count = values?.get(variable + (timer(op) ? ".ET" : ".CV"));
        if (count != null) caption = count + " / " + sub;
      } else if (data && comparison(op)) {
        const left = values?.get(variable);
        const limit = values?.get(right) ?? (/^\d+$/.test(right) ? right : null);
        if (left != null && limit != null) caption = `${right}\nNow · ${left} ${op} ${limit}`;
      } else if (active != null) {
        caption = [sub, active ? "ON" : "OFF"].filter(Boolean).join(" · ");
      }
      detail.textContent = caption;
      node.title = title + (held ? " (forced)" : "") + (caption !== sub ? "\n" + caption : "");
      if (active == null) node.removeAttribute("aria-description");
      else node.setAttribute("aria-description", (coil ? "Output " : "Power ") + (active ? "on" : "off") + ". " + caption);
    });
  }

  function draw() {
    displays = [];
    selected = null;
    sheet.replaceChildren();
    const width = Math.max(1, ...diagram.rungs.flatMap(row => row.branches.map(line => line.length)));
    sheet.style.setProperty("--ld-columns", width);
    diagram.rungs.forEach((row, i) => {
      const section = add(sheet, "div", undefined, "ld-rung");
      section.classList.toggle("ld-selected", i === r);
      const gutter = add(section, "div", undefined, "ld-gutter");
      const marker = button(gutter, pad(i + 1), `Select rung ${i + 1}`, () => select(i, 0, COIL));
      marker.className = "ld-marker";
      const dot = button(gutter, "", `Breakpoint on rung ${i + 1}`, event => {
        if (dot.hidden || dot.disabled) return;
        if (event.shiftKey) onOpen?.(i + 1);
        else onToggle(i + 1, !breakpoints.breakpoints.includes(i + 1));
      });
      dot.oncontextmenu = event => {
        if (dot.hidden || dot.disabled || !onOpen) return;
        event.preventDefault();
        onOpen(i + 1);
      };
      dot.className = "ld-breakpoint";
      dot.dataset.rung = i + 1;
      paintBreakpoint(section, i + 1);
      const circuit = add(section, "div", undefined, "ld-circuit");
      if (row.comment) add(circuit, "div", row.comment, "ld-comment");
      const body = add(circuit, "div", undefined, "ld-body");
      const lines = add(body, "div", undefined, "ld-lines");
      row.branches.forEach((line, j) => {
        const path = add(lines, "div", undefined, "ld-path");
        if (!line.length) {
          const wire = button(path, "Always on", `Rung ${i + 1} branch ${j + 1} · Always on`, () => select(i, j, WIRE));
          wire.className = "ld-direct";
          if (i === r && j === b && c === WIRE) {
            wire.setAttribute("aria-pressed", "true");
            selected = wire;
          }
        }
        line.forEach((item, k) => device(path, item, i, j, k));
        displays.push(state => {
          const scan = state?.[i];
          path.classList.toggle("ld-live", !!scan);
          const joined = scan?.branches.slice(j + 1).some(values => !values.length || values.at(-1));
          path.classList.toggle("ld-joined", !!joined);
        });
      });
      device(body, row.coil, i, 0, COIL);
      displays.push(state => signal(section, state?.[i]?.energized));
    });
    for (const show of displays) show(power);
  }

  function localsEditor() {
    const title = add(inspector, "div", undefined, "ld-fields");
    const name = field(title, "New BOOL relay");
    name.placeholder = unique("Relay");
    name.maxLength = 32;
    const create = () => {
      const value = name.value.trim() || name.placeholder;
      if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(value) || names.bool.concat(names.numeric).some(v => equal(v.split(".")[0], value))) {
        name.setCustomValidity("Choose a unique name starting with a letter. Use letters, numbers and underscores.");
        name.reportValidity();
      } else if (diagram.locals.length < 32) {
        change(() => diagram.locals.push(value));
      }
    };
    name.oninput = () => name.setCustomValidity("");
    name.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); create(); } };
    button(title, "Add relay", "Add relay", create, diagram.locals.length === 32);
    button(title, "Done", "Done editing relays", () => { editingLocals = false; controls(); reveal(); });
    const list = add(inspector, "div", undefined, "ld-relays");
    diagram.locals.forEach((relay, i) => {
      const entry = add(list, "div");
      const input = add(entry, "input");
      input.setAttribute("aria-label", "Local relay " + (i + 1));
      editName(input, diagram.locals, i);
      const used = diagram.rungs.some(row => [row.coil, ...row.branches.flat()]
        .some(item => equal(item.variable, relay) || equal(item.reset ?? "", relay)));
      button(entry, "×", used ? relay + " is in use" : "Remove relay " + relay, () => change(() => diagram.locals.splice(i, 1)), used);
    });
  }

  function controls() {
    tools.replaceChildren();
    inspector.replaceChildren();
    tools.hidden = inspector.hidden = readOnly;
    if (readOnly) return;
    const full = diagram.rungs.reduce((total, row) => total + row.branches.flat().length, 0) >= 80;
    button(tools, "↶", "Undo ladder edit", () => back(undo, redo), !undo.length);
    button(tools, "↷", "Redo ladder edit", () => back(redo, undo), !redo.length);
    const insert = fn => () => { editingLocals = false; change(fn); };
    button(tools, "+ Rung", "Add rung", insert(addRung), full || diagram.rungs.length >= 24);
    button(tools, "+ Contact", "Add contact", insert(() => insertContact()), full || branch().length >= 8);
    button(tools, "+ Compare", "Add comparison", insert(() => insertContact(true)), full || branch().length >= 8);
    button(tools, "+ Branch", "Add parallel branch", insert(() => {
      b = rung().branches.push([{ op: "NO", variable: names.bool[0] }]) - 1;
      c = 0;
    }), full || rung().branches.length >= 4);
    button(tools, `Relays (${diagram.locals.length})`, "Local relays", () => {
      editingLocals = !editingLocals;
      controls();
      inspector.querySelector("input")?.focus();
    });
    if (editingLocals) return localsEditor();

    const top = add(inspector, "div", undefined, "ld-heading");
    add(top, "b", "Rung " + pad(r + 1));
    const comment = add(top, "input");
    comment.placeholder = "Rung comment";
    comment.setAttribute("aria-label", "Rung comment");
    comment.value = rung().comment;
    comment.maxLength = 96;
    comment.oninput = () => change(() => { rung().comment = comment.value; }, comment);
    button(top, "↑", "Move rung up", () => change(() => { r = move(diagram.rungs, r, -1); }), r === 0);
    button(top, "↓", "Move rung down", () => change(() => { r = move(diagram.rungs, r, 1); }), r === diagram.rungs.length - 1);
    button(top, "Remove rung", "Remove rung", () => change(() => {
      diagram.rungs.splice(r, 1);
      r = Math.min(r, diagram.rungs.length - 1);
      b = 0;
      c = COIL;
    }), diagram.rungs.length <= 1);

    const fields = add(inspector, "div", undefined, "ld-fields");
    if (c === WIRE) {
      add(fields, "span", "This branch is always on. Add a contact or comparison to condition it.", "ld-always");
    } else {
      const item = current();
      dropdown(fields, c < 0 ? "Coil type" : "Contact type", c < 0 ? coils : contacts, item.op, op => change(() => setOperator(op)));
      properties(fields, item);
    }
    if (c >= 0) {
      button(fields, "←", "Move contact left", () => change(() => { c = move(branch(), c, -1); }), c === 0);
      button(fields, "→", "Move contact right", () => change(() => { c = move(branch(), c, 1); }), c === branch().length - 1);
      button(fields, "×", "Remove contact", () => change(removeContact));
    }
    if (rung().branches.length > 1 && c !== COIL) {
      button(fields, "Remove branch " + (b + 1), "Remove branch " + (b + 1), () => change(() => {
        rung().branches.splice(b, 1);
        b = 0;
        c = COIL;
      }));
    }
  }

  function properties(fields, item) {
    if (block(item.op)) {
      const name = field(fields, "Instance");
      editName(name, item, "variable");
      const pt = field(fields, timer(item.op) ? "Preset (ms)" : "Preset");
      Object.assign(pt, { type: "number", value: item.preset, min: timer(item.op) ? 0 : 1, max: timer(item.op) ? 86400000 : 32767 });
      pt.oninput = () => change(() => { item.preset = pt.value ? pt.valueAsNumber : null; }, pt);
      if (counter(item.op)) dropdown(fields, item.op === "CTD" ? "Load" : "Reset", ["FALSE", ...names.bool], item.reset,
        value => change(() => { item.reset = value; }));
    } else {
      const options = c < 0 ? names.targets : comparison(item.op) ? names.numeric : names.bool;
      dropdown(fields, "Variable", options, item.variable, value => change(() => { item.variable = value; }));
      if (comparison(item.op)) {
        const right = field(fields, "Compare with");
        const list = add(fields, "datalist");
        list.id = "ld-operands";
        for (const value of names.numeric) add(list, "option").value = value;
        right.setAttribute("list", list.id);
        right.value = item.right;
        right.maxLength = 35;
        right.oninput = () => change(() => { item.right = right.value.trim(); }, right);
      }
    }
  }

  parent.addEventListener("keydown", e => {
    if (e.target.matches("input,select")) return;
    if (!readOnly && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) back(redo, undo);
      else back(undo, redo);
    } else if (e.target === selected) {
      if (e.key === "ArrowLeft" && c > 0) select(r, b, c - 1);
      else if (e.key === "ArrowLeft" && c === COIL) select(r, b, branch().length ? branch().length - 1 : WIRE);
      else if (e.key === "ArrowRight" && c !== COIL) select(r, b, c >= 0 && c + 1 < branch().length ? c + 1 : COIL);
      else if (e.key === "Delete" && c >= 0 && !readOnly) change(removeContact);
      else return;
      e.preventDefault();
    }
  });

  return {
    setDiagram(next, nextPins) {
      diagram = structuredClone(next);
      pins = nextPins;
      names = symbols();
      undo.length = redo.length = 0;
      r = b = 0;
      c = branch().length ? 0 : WIRE;
      power = values = typing = null;
      breakpoints = onToggle = onOpen = null;
      editingLocals = false;
      draw();
      controls();
      canvas.scrollTo(0, 0);
    },
    getDiagram: () => structuredClone(diagram),
    setReadOnly(value) {
      if (readOnly === value) return;
      readOnly = value;
      editingLocals = false;
      if (diagram) controls();
    },
    monitor, setBreakpoints,
  };
}
