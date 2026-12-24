import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { Compartment, EditorSelection, EditorState, Prec } from "@codemirror/state";
import { EditorView, crosshairCursor, drawSelection, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers, rectangularSelection } from "@codemirror/view";
import { addCursorAbove, addCursorBelow, defaultKeymap, history, historyKeymap, indentWithTab, simplifySelection } from "@codemirror/commands";
import { HighlightStyle, bracketMatching, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { autocompletion, closeBrackets, closeBracketsKeymap, closeCompletion, completionKeymap } from "@codemirror/autocomplete";
import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { MySQL, PostgreSQL, sql } from "@codemirror/lang-sql";
import type { SQLNamespace } from "@codemirror/lang-sql";
import { tags as t } from "@lezer/highlight";
import type { ColumnInfo, DbObject, Driver } from "./api";
import { statementAt } from "./sql";

const DOUBLE_TAP_MS = 500;

/**
 * IntelliJ-style caret cloning: tap Option, press it again and keep it held, then ArrowUp/ArrowDown
 * adds a caret on the line above/below. Escape returns to a single caret.
 */
function doubleOptionCarets() {
  let downAt = 0; // when the current Option press started
  let cleanTap = false; // no other key was pressed during the current Option press
  let tappedAt = 0; // when the last clean, short Option tap was released
  let armed = false; // second press is being held
  const reset = () => {
    tappedAt = 0;
    armed = false;
  };
  return Prec.highest(
    EditorView.domEventHandlers({
      keydown(e, view) {
        if (e.key === "Alt") {
          if (e.repeat) return false;
          armed = tappedAt > 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.timeStamp - tappedAt < DOUBLE_TAP_MS;
          tappedAt = 0;
          downAt = e.timeStamp;
          cleanTap = true;
          return false;
        }
        cleanTap = false;
        tappedAt = 0;
        if (armed && e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
          (e.key === "ArrowUp" ? addCursorAbove : addCursorBelow)(view);
          e.preventDefault();
          return true;
        }
        return false;
      },
      keyup(e) {
        if (e.key !== "Alt") return false;
        tappedAt = !armed && cleanTap && e.timeStamp - downAt < DOUBLE_TAP_MS ? e.timeStamp : 0;
        armed = false;
        return false;
      },
      mousedown(e, view) {
        cleanTap = false;
        reset();
        // Option+Shift+click adds a caret. CodeMirror itself reads Shift as "extend the selection".
        if (e.altKey && e.shiftKey && e.button === 0) {
          const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
          if (pos === null) return false;
          view.dispatch({ selection: view.state.selection.addRange(EditorSelection.cursor(pos)), userEvent: "select.pointer" });
          view.focus();
          e.preventDefault();
          return true;
        }
        return false;
      },
      blur() {
        reset();
        return false;
      },
    }),
  );
}

export interface EditorMeta {
  /** schema -> objects */
  objects: Record<string, DbObject[]>;
  /** schema -> table -> columns */
  columns: Record<string, Record<string, ColumnInfo[]>>;
}

export interface RunTarget {
  text: string;
  /** Offset of `text` in the document. */
  from: number;
}

export interface EditorHandle {
  focus(): void;
  runTarget(): RunTarget;
  insert(text: string): void;
  format(): Promise<void>;
  getValue(): string;
}

interface Props {
  value: string;
  driver: Driver;
  schema: string;
  meta: EditorMeta;
  onChange(value: string): void;
  onRun(): void;
}

const highlight = HighlightStyle.define([
  { tag: t.keyword, color: "var(--syn-keyword)" },
  { tag: [t.string, t.special(t.string)], color: "var(--syn-string)" },
  { tag: [t.number, t.bool, t.null], color: "var(--syn-number)" },
  { tag: [t.lineComment, t.blockComment], color: "var(--syn-comment)", fontStyle: "italic" },
  { tag: [t.typeName, t.standard(t.name)], color: "var(--syn-type)" },
  { tag: t.special(t.name), color: "var(--syn-var)" },
  { tag: [t.operator, t.punctuation], color: "var(--syn-punct)" },
]);

const theme = EditorView.theme({
  "&": { height: "100%", fontSize: "13px", backgroundColor: "var(--bg)", color: "var(--fg)" },
  ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.55" },
  ".cm-content": { caretColor: "var(--fg)", padding: "6px 0" },
  "&.cm-focused": { outline: "none" },
  ".cm-gutters": { backgroundColor: "var(--bg)", color: "var(--fg-faint)", border: "none", paddingRight: "4px" },
  ".cm-activeLine": { backgroundColor: "var(--line-active)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--line-active)", color: "var(--fg-dim)" },
  ".cm-cursor": { borderLeftColor: "var(--fg)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground": { background: "var(--sel)" },
  ".cm-selectionMatch": { backgroundColor: "var(--match)" },
  ".cm-matchingBracket": { backgroundColor: "var(--match)", outline: "1px solid var(--border-strong)" },
  ".cm-tooltip": { backgroundColor: "var(--panel)", border: "1px solid var(--border-strong)", borderRadius: "6px", color: "var(--fg)", boxShadow: "var(--shadow)" },
  ".cm-tooltip-autocomplete > ul": { fontFamily: "var(--mono)", fontSize: "12.5px", maxHeight: "260px" },
  ".cm-tooltip-autocomplete > ul > li": { padding: "2px 8px" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--accent)", color: "#fff" },
  ".cm-completionDetail": { color: "var(--fg-dim)", fontStyle: "normal", marginLeft: "12px" },
  "li[aria-selected] .cm-completionDetail": { color: "#dfe6ff" },
  ".cm-panels": { backgroundColor: "var(--panel)", color: "var(--fg)", borderTop: "1px solid var(--border)" },
  ".cm-textfield": { backgroundColor: "var(--bg)", color: "var(--fg)", border: "1px solid var(--border-strong)", borderRadius: "4px" },
  ".cm-button": { backgroundImage: "none", backgroundColor: "var(--btn)", color: "var(--fg)", border: "1px solid var(--border-strong)", borderRadius: "4px" },
});

function buildNamespace(meta: EditorMeta): SQLNamespace {
  const ns: Record<string, SQLNamespace> = {};
  for (const [schema, objects] of Object.entries(meta.objects)) {
    const tables: Record<string, SQLNamespace> = {};
    for (const o of objects) {
      const cols = meta.columns[schema]?.[o.name] ?? [];
      tables[o.name] = {
        self: { label: o.name, type: o.kind === "view" ? "interface" : "class", detail: o.comment || o.kind },
        children: cols.map((c) => ({ label: c.name, type: "property", detail: c.type + (c.comment ? "  " + c.comment : "") })),
      };
    }
    ns[schema] = { self: { label: schema, type: "namespace" }, children: tables };
  }
  return ns;
}

const TABLE_REF = /\b(?:from|join|update|into|table)\s+((?:[`"]?[\w$]+[`"]?\s*\.\s*)?[`"]?[\w$]+[`"]?(?:\s*(?:as\s+)?[\w$]+)?(?:\s*,\s*(?:[`"]?[\w$]+[`"]?\s*\.\s*)?[`"]?[\w$]+[`"]?(?:\s*(?:as\s+)?[\w$]+)?)*)/gi;

/** Offers columns of the tables referenced in the current statement, without needing a `table.` prefix. */
function columnSource(getCtx: () => { driver: Driver; schema: string; meta: EditorMeta }) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const word = ctx.matchBefore(/[\w$]+/);
    if (!word && !ctx.explicit) return null;
    const from = word ? word.from : ctx.pos;
    if (from > 0 && ctx.state.sliceDoc(from - 1, from) === ".") return null;
    const { driver, schema, meta } = getCtx();
    const stmt = statementAt(ctx.state.doc.toString(), ctx.pos, driver);
    if (!stmt) return null;
    const seen = new Set<string>();
    const options: Completion[] = [];
    for (const m of stmt.text.matchAll(TABLE_REF)) {
      for (const part of m[1].split(",")) {
        const name = part.trim().split(/\s+/)[0].replace(/[`"]/g, "");
        const [a, b] = name.split(/\s*\.\s*/);
        const cols = b ? meta.columns[a]?.[b] : meta.columns[schema]?.[a];
        if (!cols) continue;
        const table = b ?? a;
        for (const c of cols) {
          if (seen.has(c.name)) continue;
          seen.add(c.name);
          options.push({ label: c.name, type: "property", detail: `${c.type}  ${table}`, boost: 60 });
        }
      }
    }
    if (!options.length) return null;
    return { from, options, validFor: /^[\w$]*$/ };
  };
}

export const SqlEditor = forwardRef<EditorHandle, Props>(function SqlEditor(props, ref) {
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const langConf = useRef(new Compartment());
  const latest = useRef(props);
  latest.current = props;

  const langExtension = () => {
    const p = latest.current;
    const dialect = p.driver === "mysql" ? MySQL : PostgreSQL;
    return [
      sql({ dialect, schema: buildNamespace(p.meta), defaultSchema: p.schema || undefined, upperCaseKeywords: true }),
      dialect.language.data.of({
        autocomplete: columnSource(() => ({ driver: latest.current.driver, schema: latest.current.schema, meta: latest.current.meta })),
      }),
    ];
  };

  useEffect(() => {
    const view = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: props.value,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightSpecialChars(),
          history(),
          drawSelection(),
          EditorState.allowMultipleSelections.of(true),
          // Option+drag selects a column block; Cmd+click adds a caret.
          rectangularSelection({ eventFilter: (e) => e.altKey && !e.shiftKey }),
          crosshairCursor(),
          doubleOptionCarets(),
          indentOnInput(),
          syntaxHighlighting(highlight),
          bracketMatching(),
          closeBrackets(),
          // Listed before autocompletion so that one Escape always collapses several carets, even
          // while a completion is active.
          Prec.highest(
            keymap.of([
              {
                key: "Escape",
                run: (view) => {
                  if (view.state.selection.ranges.length < 2) return false;
                  closeCompletion(view);
                  return simplifySelection(view);
                },
              },
            ]),
          ),
          autocompletion({ icons: true, maxRenderedOptions: 80 }),
          highlightActiveLine(),
          highlightSelectionMatches(),
          Prec.highest(
            keymap.of([
              {
                key: "Mod-Enter",
                run: () => {
                  latest.current.onRun();
                  return true;
                },
              },
              {
                key: "Mod-Alt-l",
                run: () => {
                  void formatDoc();
                  return true;
                },
              },
            ]),
          ),
          keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...completionKeymap, indentWithTab]),
          langConf.current.of(langExtension()),
          theme,
          EditorView.updateListener.of((u) => {
            if (u.docChanged) latest.current.onChange(u.state.doc.toString());
          }),
        ],
      }),
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // The editor is created once; later prop changes go through the compartment below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: langConf.current.reconfigure(langExtension()) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.driver, props.schema, props.meta]);

  const formatDoc = async () => {
    const view = viewRef.current;
    if (!view) return;
    const { format } = await import("sql-formatter");
    const range = view.state.selection.main;
    const from = range.empty ? 0 : range.from;
    const to = range.empty ? view.state.doc.length : range.to;
    const source = view.state.sliceDoc(from, to);
    try {
      const out = format(source, {
        language: latest.current.driver === "mysql" ? "mysql" : "postgresql",
        keywordCase: "upper",
        tabWidth: 2,
      });
      view.dispatch({ changes: { from, to, insert: out } });
    } catch {
      // Text the formatter cannot parse is left untouched.
    }
  };

  useImperativeHandle(ref, () => ({
    focus: () => viewRef.current?.focus(),
    getValue: () => viewRef.current?.state.doc.toString() ?? "",
    runTarget: () => {
      const view = viewRef.current!;
      const range = view.state.selection.main;
      if (!range.empty) return { text: view.state.sliceDoc(range.from, range.to), from: range.from };
      const doc = view.state.doc.toString();
      const stmt = statementAt(doc, range.head, latest.current.driver);
      return stmt ? { text: stmt.text, from: stmt.start } : { text: "", from: 0 };
    },
    insert: (text) => {
      const view = viewRef.current!;
      const range = view.state.selection.main;
      view.dispatch({ changes: { from: range.from, to: range.to, insert: text }, selection: { anchor: range.from + text.length } });
      view.focus();
    },
    format: formatDoc,
  }));

  return <div className="editor" ref={host} />;
});
