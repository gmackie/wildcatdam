import { EditorState, RangeSet, StateEffect, StateField } from "@codemirror/state";
import {
  Decoration, EditorView, GutterMarker, WidgetType, gutter, highlightActiveLine, highlightActiveLineGutter, keymap,
  lineNumbers, showPanel,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, undo } from "@codemirror/commands";
import { HighlightStyle, StreamLanguage, bracketMatching, indentOnInput, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { autocompletion, closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { closeSearchPanel, highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { lintGutter, lintKeymap, setDiagnostics, setDiagnosticsEffect } from "@codemirror/lint";
import { conditionLabels } from "../public/ui.js";

const words = new Map();
function register(style, source) {
  for (const word of source.split(/\s+/)) words.set(word, style);
}
register("keyword", `PROGRAM END_PROGRAM FUNCTION END_FUNCTION FUNCTION_BLOCK END_FUNCTION_BLOCK
  VAR VAR_INPUT VAR_OUTPUT VAR_IN_OUT VAR_GLOBAL VAR_EXTERNAL VAR_TEMP END_VAR CONSTANT RETAIN NON_RETAIN AT
  IF THEN ELSIF ELSE END_IF CASE OF END_CASE FOR TO BY DO END_FOR WHILE END_WHILE REPEAT UNTIL END_REPEAT
  RETURN EXIT CONTINUE TYPE END_TYPE STRUCT END_STRUCT ARRAY AND OR XOR NOT MOD`);
register("typeName", `BOOL BYTE WORD DWORD LWORD SINT USINT INT UINT DINT UDINT LINT ULINT REAL LREAL
  STRING WSTRING TIME DATE TIME_OF_DAY DATE_AND_TIME TON TOF TP CTU CTD CTUD SR RS F_TRIG R_TRIG`);
register("bool", "TRUE FALSE");
register("function", `ABS SQRT SIN COS TAN EXP LOG LN MIN MAX LIMIT SEL MUX SHL SHR ROL ROR
  LEN LEFT RIGHT MID CONCAT FIND REPLACE INT_TO_REAL REAL_TO_INT UINT_TO_UDINT`);

const outdent = /^\s*(?:END_\w+|ELSE|ELSIF|UNTIL)\b/i;
const language = StreamLanguage.define({
  name: "Structured Text",
  languageData: {
    commentTokens: { line: "//", block: { open: "(*", close: "*)" } },
    indentOnInput: outdent,
  },
  startState: () => ({ depth: 0, comments: 0 }),
  token(stream, state) {
    if (state.comments || stream.match("(*", false)) {
      do {
        if (stream.match("(*")) state.comments++;
        else if (stream.match("*)")) state.comments--;
        else stream.next();
      } while (state.comments && !stream.eol());
      return "comment";
    }
    if (stream.eatSpace()) return null;
    if (stream.match("//")) { stream.skipToEnd(); return "comment"; }
    if (stream.match(/^'(?:\$.|[^'$])*'?|^"(?:\$.|[^"$])*"?/)) return "string";
    if (stream.match(/^%[IQM][XBWDL]?\d+(?:\.\d+)?/i)) return "labelName";
    if (stream.match(/^(?:\w+#[-+]?\w+(?:\.\w+)?|\d[\d_]*(?:\.[\d_]+)?(?:E[+-]?\d+)?)/i)) return "number";
    if (stream.match(/^[a-z_]\w*/i)) {
      const word = stream.current().toUpperCase();
      const style = words.get(word);
      if (style === "keyword") {
        if (/^(VAR(_\w+)?|IF|CASE|WHILE|REPEAT|FOR|STRUCT|TYPE)$/.test(word)) state.depth++;
        if (word.startsWith("END_")) state.depth = Math.max(0, state.depth - 1);
      }
      return style === "function" ? "variableName.function" : style ?? "variableName";
    }
    if (stream.match(/^(?:[:<>]=|<>|[-+*\/=<>])/)) return "operator";
    stream.next();
    return null;
  },
  indent: (state, after, context) => Math.max(0, state.depth - Number(outdent.test(after))) * context.unit,
});

const colors = HighlightStyle.define([
  { tag: tags.keyword, color: "#194bd3", fontWeight: "600" },
  { tag: [tags.typeName, tags.function(tags.variableName)], color: "#7341ae" },
  { tag: tags.labelName, color: "#00766c" },
  { tag: [tags.bool, tags.number], color: "#b34e0c" },
  { tag: tags.string, color: "#117048" },
  { tag: tags.comment, color: "#64768c", fontStyle: "italic" },
  { tag: tags.operator, color: "#923974" },
]);

function breakpointTitle(line, active, condition) {
  const action = (active ? "Remove" : "Set") + " breakpoint on line " + line + " (F9)";
  return (condition ? "Pause when " + condition + "\n" : "") + action + "\nShift-click or press Shift+F9 to edit the condition";
}

class Breakpoint extends GutterMarker {
  constructor(line, active, disabled, condition) {
    super();
    Object.assign(this, { line, active, disabled, condition });
  }
  eq(other) {
    return this.line === other.line && this.active === other.active &&
      this.disabled === other.disabled && this.condition === other.condition;
  }
  toDOM() {
    const dot = document.createElement("span");
    dot.className = "st-breakpoint" + (this.active ? " is-set" : "") + (this.disabled ? " is-disabled" : "");
    dot.classList.toggle("is-conditional", !!this.condition);
    dot.dataset.line = this.line;
    dot.title = breakpointTitle(this.line, this.active, this.condition);
    return dot;
  }
}

const breakpoints = StateEffect.define();
const breakpointField = StateField.define({
  create: () => null,
  update(value, tr) {
    if (tr.docChanged) return null;
    const effect = tr.effects.find(e => e.is(breakpoints));
    return effect ? effect.value : value;
  },
  provide: field => EditorView.decorations.from(field, state => state?.highlight ?? Decoration.none),
});

// CodeMirror hides its gutters from screen readers. Offer the same action for
// the current line in the status panel and via F9 / Shift+F9.
function status(view, toggle) {
  const dom = document.createElement("div");
  dom.className = "st-position";
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Breakpoint";
  button.setAttribute("aria-keyshortcuts", "F9 Shift+F9");
  button.onclick = event => toggle(view, undefined, event.shiftKey);
  button.oncontextmenu = event => {
    if (toggle(view, undefined, true)) event.preventDefault();
  };
  const position = document.createElement("span");
  dom.append(button, position);
  function update() {
    const { doc, selection } = view.state;
    const line = doc.lineAt(selection.main.head);
    const info = view.state.field(breakpointField);
    const allowed = info?.breakable.includes(line.number);
    const active = !!info?.breakpoints.includes(line.number);
    const condition = info?.conditions.get(line.number);
    button.hidden = !info;
    button.disabled = !allowed || info.disabled;
    button.setAttribute("aria-label", "Breakpoint on line " + line.number);
    button.setAttribute("aria-pressed", active);
    button.classList.toggle("is-conditional", !!condition);
    button.title = allowed ? breakpointTitle(line.number, active, condition) : "Select an executable line to set a breakpoint";
    button.setAttribute("aria-description", button.title);
    position.textContent = `Ln ${line.number}, Col ${selection.main.head - line.from + 1}   ·   ${doc.length} characters`;
  }
  update();
  return { dom, update: event => {
    if (event.selectionSet || event.docChanged || event.startState.field(breakpointField) !== event.state.field(breakpointField)) update();
  } };
}

// Decorations keep monitored values out of saved source, copy/paste and undo history.
class Reading extends WidgetType {
  constructor(text, forced) { super(); this.text = text; this.forced = forced; }
  eq(other) { return other.text === this.text && other.forced === this.forced; }
  toDOM() {
    const span = document.createElement("span");
    span.className = this.forced ? "st-reading forced" : "st-reading";
    span.textContent = span.title = this.text;
    return span;
  }
}
const readings = StateEffect.define();
const readingsField = StateField.define({
  create: () => Decoration.none,
  update(value, tr) {
    if (tr.docChanged) return Decoration.none;
    return tr.effects.find(e => e.is(readings))?.value ?? value;
  },
  provide: field => EditorView.decorations.from(field),
});

function inlineReadings(doc, variables, forces = []) {
  const byLine = new Map();
  const active = new Set(forces.filter(f => !f.pending).map(f => f.name));
  for (const { line, name, value, type } of variables) {
    if (!Number.isInteger(line) || line < 1 || line > doc.lines || value == null) continue;
    const label = typeof value === "boolean" ? String(value).toUpperCase()
      : type === "STRING" || type === "WSTRING" ? JSON.stringify(value) : String(value);
    if (!byLine.has(line)) byLine.set(line, []);
    byLine.get(line).push({ name, label: active.has(name) ? label + " (forced)" : label });
  }
  const widgets = [];
  for (const [line, items] of byLine) {
    const text = items.length === 1 ? items[0].label : items.map(i => i.name + " = " + i.label).join("   ");
    const widget = Decoration.widget({ widget: new Reading(text, items.some(i => active.has(i.name))), side: 1 });
    widgets.push(widget.range(doc.line(line).to));
  }
  return Decoration.set(widgets, true);
}

const standard = Array.from(words, ([label, style]) => ({
  label, type: { keyword: "keyword", typeName: "type", bool: "constant", function: "function" }[style],
}));

export function createEditor(parent, onChange) {
  let symbols = [], draft, onToggle, onOpen;
  function toggle(view, position = view.state.selection.main.head, edit = false) {
    const info = view.state.field(breakpointField);
    const line = view.state.doc.lineAt(position).number;
    if (!onToggle || !info?.breakable.includes(line) || (edit && !onOpen)) return false;
    if (edit) onOpen(line);
    else onToggle(line, !info.breakpoints.includes(line));
    return true;
  }
  const breakpointGutter = gutter({
    class: "st-breakpoints",
    markers: view => view.state.field(breakpointField)?.markers ?? RangeSet.empty,
    domEventHandlers: {
      click: (view, block, event) => toggle(view, block.from, event.shiftKey),
      contextmenu: (view, block) => toggle(view, block.from, true),
    },
  });
  function complete(context) {
    if (context.state.readOnly) return null;
    const kind = syntaxTree(context.state).resolveInner(context.pos, -1).name;
    if (kind === "comment" || kind === "string") return null;
    const token = context.matchBefore(/[a-z_][\w.]*/i);
    if (!token && !context.explicit) return null;
    const names = new Set(symbols);
    // Offer newly typed declarations before the next successful compilation.
    const declarations = /\b([a-z_]\w*)\s*(?:AT\s+%[\w.]+\s*)?:(?!=)/gi;
    for (const match of context.state.doc.toString().matchAll(declarations)) names.add(match[1]);
    const options = Array.from(names, label => ({ label, type: "variable", boost: 10 }));
    return { from: token?.from ?? context.pos, options: options.concat(standard), validFor: /^[\w.]*$/ };
  }
  function state(doc, readOnly = false) {
    return EditorState.create({ doc, extensions: [
      EditorView.editorAttributes.of({ class: "st-editor" }),
      EditorView.contentAttributes.of({ "aria-label": "Structured Text source", autocorrect: "off", autocapitalize: "off",
        "aria-readonly": String(readOnly), tabindex: "0" }),
      EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly),
      language, syntaxHighlighting(colors), breakpointField, breakpointGutter, lineNumbers(), highlightActiveLineGutter(),
      highlightActiveLine(), indentOnInput(), history(), bracketMatching(), closeBrackets(), lintGutter(),
      autocompletion({ override: [complete] }), search({ top: true }), highlightSelectionMatches(),
      keymap.of([{ key: "F9", run: toggle, shift: view => toggle(view, undefined, true) },
        ...closeBracketsKeymap, ...searchKeymap, ...lintKeymap, ...historyKeymap, ...defaultKeymap, indentWithTab]),
      readingsField, showPanel.of(view => status(view, toggle)),
      EditorState.transactionExtender.of(tr => tr.docChanged ? { effects: setDiagnosticsEffect.of([]) } : null),
      EditorView.updateListener.of(update => {
        if (update.docChanged) onChange(update.state.doc.toString());
      }),
    ] });
  }
  const view = new EditorView({ parent, state: state("") });
  function goToLine(number, column = 1) {
    const line = view.state.doc.line(Math.max(1, Math.min(number, view.state.doc.lines)));
    const anchor = Math.min(line.to, line.from + Math.max(0, column - 1));
    view.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: "center" }) });
  }

  return {
    setSource(text) {
      draft = undefined;
      view.setState(state(text));
    },
    getSource: () => view.state.doc.toString(),
    preview(text) {
      // Keep the ST undo history and selection intact while viewing a diagram's source.
      closeSearchPanel(view);
      draft = view.state;
      view.setState(state(text, true));
    },
    endPreview(text) {
      view.setState(draft.doc.toString() === text ? draft : state(text));
      draft = undefined;
    },
    setSymbols: names => { symbols = names; },
    setValues: (vars, forces) => view.dispatch({ effects: readings.of(inlineReadings(view.state.doc, vars, forces)) }),
    setBreakpoints(info, handler, openBreakpoint) {
      onToggle = handler;
      onOpen = openBreakpoint;
      const previous = view.state.field(breakpointField);
      if (!info) {
        if (previous) view.dispatch({ effects: breakpoints.of(null) });
        return;
      }
      const { breakable, breakpoints: active, stoppedAt } = info;
      const watchStop = !!info.changes?.length;
      const key = JSON.stringify([breakable, active, info.conditions, stoppedAt, watchStop, !!handler]);
      if (previous?.key === key) return;
      const { doc } = view.state;
      const conditions = conditionLabels(info);
      const valid = n => Number.isInteger(n) && n > 0 && n <= doc.lines;
      const markers = RangeSet.of(breakable.filter(valid).map(n =>
        new Breakpoint(n, active.includes(n), !handler, conditions.get(n)).range(doc.line(n).from)), true);
      const stop = valid(stoppedAt) ? doc.line(stoppedAt).from : null;
      const stopClass = watchStop ? "st-stopped watch-stop" : "st-stopped";
      const highlight = stop === null ? Decoration.none : Decoration.set([Decoration.line({ class: stopClass }).range(stop)]);
      const effects = [breakpoints.of({ key, breakable, breakpoints: active, conditions, stoppedAt, disabled: !handler, markers, highlight })];
      if (stop !== null && stoppedAt !== previous?.stoppedAt) effects.push(EditorView.scrollIntoView(stop, { y: "center" }));
      view.dispatch({ effects });
    },
    setDiagnostic(message) {
      const location = message?.match(/\b(\d+):(\d+)\b/);
      if (!location) return view.dispatch(setDiagnostics(view.state, []));
      goToLine(Number(location[1]), Number(location[2]));
      const from = view.state.selection.main.head;
      const to = view.state.wordAt(from)?.to ?? Math.min(from + 1, view.state.doc.lineAt(from).to);
      view.dispatch(setDiagnostics(view.state, [{ from, to, severity: "error", message }]));
    },
    goToLine,
    focus: () => view.focus(),
    find: () => openSearchPanel(view),
    undo: () => undo(view),
    redo: () => redo(view),
    destroy: () => view.destroy(),
  };
}
