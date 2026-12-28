import { $, add } from "./ui.js";

export function format({ value, type }) {
  if (value == null) return "—";
  if (type === "BOOL") return value ? "TRUE" : "FALSE";
  if (type === "TIME") return value + " ms";
  if (type.includes("STRING")) return JSON.stringify(value);
  return String(value);
}

const panel = $("#watch-panel");
const list = $("#watch-list");
const query = $("#watch-query");
const area = $("#watch-area");
const forcedFilter = add(area, "option", "Forced");
forcedFilter.value = "forced";
const watchedFilter = add(area, "option", "Break on change");
watchedFilter.value = "watchpoints";
const pinned = new Set();
const rows = new Map();
let showPins, pins, jump, lastScan, lastHit, send, editing;

function visible(open) {
  if (!open) closeForce();
  panel.hidden = !open;
  $("#show-watch").setAttribute("aria-expanded", open);
}

export function watchPins(variables) {
  return variables.map(v => v.name).filter(name => pinned.has(name));
}

export function restorePins(names) {
  pinned.clear();
  for (const name of names) pinned.add(name);
  tab(false);
  if (names.length) visible(true);
}

function orderRows() {
  for (const pin of [true, false]) {
    for (const [key, item] of rows) if (pinned.has(key) === pin) list.append(item.element);
  }
}

$("#show-watch").onclick = () => visible(panel.hidden);
$("#hide-watch").onclick = () => visible(false);

function filter() {
  const term = query.value.toLowerCase().trim();
  let count = 0;
  for (const [name, { element, search, group, force, watched }] of rows) {
    const matches = !area.value || area.value === group || (area.value === "pinned" && pinned.has(name))
      || (area.value === "forced" && force) || (area.value === "watchpoints" && watched);
    element.hidden = !matches || !search.includes(term);
    if (!element.hidden) count++;
  }
  if (editing?.item.element.hidden) closeForce();
  const empty = $(".watch-empty");
  if (empty) empty.hidden = count > 0;
}
query.oninput = area.onchange = filter;

function closeForce(focus = false) {
  if (!editing) return;
  const { form, item } = editing;
  editing = null;
  form.remove();
  item.edit.setAttribute("aria-expanded", false);
  if (focus) item.edit.focus({ preventScroll: true });
}

function editForce(item) {
  if (editing?.item === item) return closeForce(true);
  closeForce();
  const { name, type, value } = item.variable;
  const initial = item.force?.value ?? value;
  const form = add(item.element, "form", undefined, "watch-force-form");
  item.edit.setAttribute("aria-expanded", true);
  const label = add(form, "label", "Force " + name + (type === "TIME" ? " (ms)" : ""));
  label.htmlFor = "force-value";
  const bit = type === "BOOL";
  const input = add(form, bit ? "select" : "input");
  input.id = "force-value";
  input.setAttribute("aria-describedby", "force-help");
  if (bit) {
    for (const b of [false, true]) add(input, "option", b ? "TRUE" : "FALSE").value = b;
    input.value = String(initial ?? false).toLowerCase();
  } else {
    // Keep 64-bit integer literals exact until the Worker validates them.
    input.value = initial ?? "";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.required = true;
    if (/^(?:U[SDL]?INT|BYTE|[DL]?WORD|TIME|TOD|TIME_OF_DAY)$/.test(type)) input.inputMode = "numeric";
    if (type === "REAL" || type === "LREAL") input.inputMode = "decimal";
  }
  const apply = add(form, "button", "Apply", "primary");
  apply.id = "force-apply";
  apply.type = "submit";
  const cancel = add(form, "button", "Cancel");
  cancel.id = "force-cancel";
  cancel.type = "button";
  cancel.onclick = () => closeForce(true);
  add(form, "p", "Applies when execution continues. Everyone on this unit sees the effect until release or reset.").id = "force-help";
  editing = { item, form, apply };
  form.onkeydown = event => {
    if (event.key === "Escape") { event.preventDefault(); closeForce(true); }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    const value = bit ? input.value === "true" : input.value;
    if (await send?.({ action: "force", name, value }) && editing?.form === form) closeForce(true);
  };
  item.element.scrollIntoView({ block: "nearest" });
  input.focus();
  if (!bit) input.select();
}

function row(variable, canForce, canWatch) {
  const { name, address, type, area, line } = variable;
  const element = add(list, "div", undefined, "watch-row");
  element.dataset.name = name;
  if (!showPins) {
    const star = add(element, "button", "", "watch-pin");
    const update = () => {
      const active = pinned.has(name);
      star.textContent = active ? "★" : "☆";
      star.setAttribute("aria-pressed", active);
      star.setAttribute("aria-label", "Pin " + name);
      star.title = active ? "Unpin variable" : "Pin variable";
    };
    star.onclick = () => {
      if (pinned.has(name)) pinned.delete(name);
      else pinned.add(name);
      update();
      orderRows();
      star.focus({ preventScroll: true });
      filter();
    };
    update();
  }
  const info = add(element, "div", undefined, "watch-info");
  const label = add(info, line && jump && !showPins ? "button" : "span", name, "watch-name");
  if (label.tagName === "BUTTON") {
    label.title = "Go to line " + line;
    label.onclick = () => {
      if (matchMedia("(max-width:899px)").matches) visible(false);
      jump(line);
    };
  }
  add(info, "small", [type, area.toUpperCase(), address].filter(Boolean).join(" · "));
  const value = add(element, "span", "", "watch-value");
  const item = { element, value, group: area, search: [name, address, type].join(" ").toLowerCase() };
  const actions = (canForce || canWatch) && add(element, "div", undefined, "watch-row-actions");
  if (canWatch) {
    item.change = add(info, "span", "", "watch-change");
    item.change.hidden = true;
    item.toggle = add(actions, "button", "Break", "watch-break");
    item.toggle.setAttribute("aria-label", "Break on change for " + name);
    item.toggle.onclick = () => send?.({ action: "watchpoint", name, enabled: !item.watched });
  }
  if (canForce) {
    item.badge = add(info, "span", "", "watch-override");
    item.edit = add(actions, "button", "Force", "watch-force");
    item.edit.setAttribute("aria-label", "Force " + name);
    item.edit.setAttribute("aria-expanded", false);
    item.edit.onclick = () => editForce(item);
    item.release = add(actions, "button", "Release", "watch-release");
    item.release.hidden = item.badge.hidden = true;
    item.release.setAttribute("aria-label", "Release " + name);
    item.release.onclick = async () => {
      if (await send?.({ action: "release", name }) && editing?.item === item) closeForce(true);
    };
  }
  rows.set(name, item);
}

function tab(map) {
  closeForce();
  showPins = map;
  $("#watch-tab").setAttribute("aria-pressed", !map);
  $("#pins-tab").setAttribute("aria-pressed", map);
  area.hidden = map;
  query.placeholder = map ? "Filter pins" : "Filter variables";
  area.value = query.value = "";
  lastScan = undefined;
  lastHit = undefined;
  rows.clear();
  list.replaceChildren();
}

export function initWatch(model, change) {
  pins = ["inputs", "outputs"].flatMap(key => model.zplc[key].map(pin => ({
    name: pin.name.replaceAll(".", "_"), address: pin.address,
    type: pin.address.startsWith("%IW") ? "UINT" : "BOOL", area: key.slice(0, -1),
  })));
  pinned.clear();
  tab(false);
  visible(!matchMedia("(max-width:899px)").matches);
  $("#watch-tab").onclick = () => { tab(false); change(); };
  $("#pins-tab").onclick = () => { tab(true); change(); };
}

export function updateWatch(debug, tick, goTo, note, command, faulted = false) {
  const vars = showPins ? pins : debug?.variables ?? [];
  send = command;
  const live = !showPins && tick != null;
  const forceable = new Set(live ? debug?.forceable : []);
  const watchable = new Set(live ? debug?.watchable : []);
  const watchpoints = new Set(debug?.watchpoints);
  const changes = new Map(debug?.changes?.map(change => [change.name, change]));
  const forces = new Map(debug?.forces?.map(f => [f.name, f]));
  forcedFilter.hidden = !forceable.size;
  watchedFilter.hidden = !watchable.size;
  if ((forcedFilter.hidden && area.value === "forced") || (watchedFilter.hidden && area.value === "watchpoints")) area.value = "";
  if (rows.size !== vars.length || !list.children.length || !!jump !== !!goTo ||
    vars.some(v => !rows.has(v.name) || !!rows.get(v.name).edit !== forceable.has(v.name) ||
      !!rows.get(v.name).toggle !== watchable.has(v.name)) ||
    tick === undefined && lastScan !== undefined) {
    closeForce();
    list.replaceChildren();
    rows.clear();
    jump = goTo;
    for (const variable of vars) row(variable, forceable.has(variable.name), watchable.has(variable.name));
    if (pinned.size && !showPins) orderRows();
    add(list, "p", vars.length ? "No matching variables." : debug ? "No variables to display." : "Check the program to see its variables.", "watch-empty");
    filter();
  }
  const changed = [];
  if (!showPins) for (const variable of vars) {
    const item = rows.get(variable.name);
    const { element, value, edit, release, badge, toggle, change } = item;
    const text = format(variable);
    const hit = change && changes.get(variable.name);
    if (toggle) {
      const watched = watchpoints.has(variable.name);
      if (item.watched !== watched) {
        item.watched = watched;
        toggle.setAttribute("aria-pressed", watched);
        toggle.title = watched ? "Remove break on change for " + variable.name : "Pause when " + variable.name + " changes";
      }
      toggle.disabled = !send;
      if (!hit && !change.hidden) {
        change.hidden = true;
        change.textContent = "";
        element.classList.remove("watch-triggered");
        value.removeAttribute("title");
      }
    }
    if (edit) {
      item.variable = variable;
      const force = forces.get(variable.name);
      if (!!item.force !== !!force) {
        edit.textContent = force ? "Edit" : "Force";
        edit.setAttribute("aria-label", (force ? "Edit force on " : "Force ") + variable.name);
        release.hidden = badge.hidden = !force;
        if (!force) badge.textContent = "";
        element.classList.toggle("forced", !!force);
      }
      item.force = force;
      edit.disabled = !send || faulted;
      release.disabled = !send;
      if (force) {
        const target = format({ type: variable.type, value: force.value });
        const label = (faulted ? "Force set · " : force.pending ? "Pending · " : "Forced · ") + target;
        if (badge.textContent !== label) badge.textContent = label;
      }
    }
    // Several debugger stops can share a tick, including before scan 1.
    if (hit) {
      // Use the VM's previous value. Several writes can occur between polls.
      const before = format({ type: variable.type, value: hit.before });
      const label = before + " → " + format({ type: variable.type, value: hit.after });
      if (change.textContent !== label) change.textContent = label;
      change.hidden = false;
      element.classList.add("watch-triggered");
      element.classList.remove("changed");
      value.title = "Previously " + before;
    } else if (tick !== lastScan || text !== value.textContent) {
      element.classList.remove("changed");
      if (tick >= lastScan && value.textContent && value.textContent !== "—" && text !== value.textContent) {
        value.title = "Previously " + value.textContent;
        changed.push(element);
      } else value.removeAttribute("title");
    }
    if (text !== value.textContent) value.textContent = text;
    if (typeof variable.value === "boolean") value.dataset.bit = variable.value;
    else delete value.dataset.bit;
  }
  if (editing) editing.apply.disabled = !send || faulted;
  if (area.value === "forced" || area.value === "watchpoints") filter();
  // Reveal a new hit once. Leave the user's scroll position, filters and
  // open force editor alone on subsequent live refreshes.
  const hitKey = changes.size && !showPins && !panel.hidden ? JSON.stringify([tick, debug.changes]) : undefined;
  if (hitKey && hitKey !== lastHit && !editing) {
    list.querySelector(".watch-triggered:not([hidden])")?.scrollIntoView({ block: "nearest" });
  }
  lastHit = hitKey;
  if (changed.length) {
    // Restart all highlights together, including counters that change every scan.
    void list.offsetWidth;
    for (const element of changed) element.classList.add("changed");
  }
  lastScan = tick;
  $("#watch-note").textContent = showPins ? "Input pins sample the process at the start of each scan. Outputs drive the model."
    : note + (debug?.truncated ? " The watch list reached its display limit." : "");
}
