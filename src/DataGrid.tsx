import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { Cell, ColumnMeta } from "./api";
import { toTsv } from "./sql";
import { Icon, copyText, openMenu, useDrag } from "./ui";
import type { MenuItem } from "./ui";

const ROW_H = 24;
const HEAD_H = 26;
const OVERSCAN = 8;
const MAX_CELL_CHARS = 300;

export interface GridSelection {
  r1: number;
  r2: number;
  c1: number;
  c2: number;
  /** Active (focus) cell. */
  r: number;
  c: number;
}

export interface GridHandle {
  focus(): void;
  selection(): GridSelection | null;
  select(r: number, c: number): void;
  scrollToTop(): void;
}

export interface GridProps {
  columns: ColumnMeta[];
  rows: Cell[][];
  rowOffset?: number;
  editable?: boolean;
  editableCol?: (c: number) => boolean;
  cellClass?: (r: number, c: number) => string | undefined;
  rowClass?: (r: number) => string | undefined;
  onEdit?: (r: number, c: number, value: Cell) => void;
  onActive?: (r: number, c: number) => void;
  sort?: { col: number; dir: "asc" | "desc" } | null;
  onSort?: (c: number) => void;
  headerTitle?: (c: number) => string;
  keyCols?: Set<number>;
  menu?: (sel: GridSelection) => MenuItem[];
}

interface Sel {
  ar: number;
  ac: number;
  fr: number;
  fc: number;
}

let measureCtx: CanvasRenderingContext2D | null = null;
function textWidth(text: string): number {
  if (!measureCtx) {
    measureCtx = document.createElement("canvas").getContext("2d");
    if (measureCtx) measureCtx.font = '12.5px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  }
  return measureCtx ? measureCtx.measureText(text).width : text.length * 7;
}

function fitWidth(col: ColumnMeta, rows: Cell[][], c: number, sample = 60): number {
  let w = textWidth(col.name) + 34;
  const n = Math.min(rows.length, sample);
  for (let r = 0; r < n; r++) {
    const v = rows[r][c];
    w = Math.max(w, textWidth(v === null ? "NULL" : v.length > 60 ? v.slice(0, 60) : v) + 18);
  }
  return Math.round(Math.max(56, Math.min(420, w)));
}

function display(v: string): string {
  const s = v.length > MAX_CELL_CHARS ? v.slice(0, MAX_CELL_CHARS) + "…" : v;
  return s.includes("\n") ? s.replace(/\r?\n/g, "⏎") : s;
}

export const DataGrid = forwardRef<GridHandle, GridProps>(function DataGrid(props, ref) {
  const { columns, rows } = props;
  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, left: 0, w: 800, h: 400 });
  const [sel, setSel] = useState<Sel | null>(null);
  const [editing, setEditing] = useState<{ r: number; c: number; value: string } | null>(null);
  const colKey = useMemo(() => columns.map((c) => c.name).join("\u0001"), [columns]);
  const [widths, setWidths] = useState<number[]>([]);
  const widthsKey = useRef("");

  // Column widths are recomputed only when the column set changes, so paging keeps manual sizes.
  useLayoutEffect(() => {
    if (widthsKey.current === colKey && widths.length === columns.length) return;
    widthsKey.current = colKey;
    setWidths(columns.map((col, c) => fitWidth(col, rows, c)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [colKey, rows]);

  const rowNumW = Math.max(38, String(rows.length + (props.rowOffset ?? 0)).length * 8 + 16);
  const offsets = useMemo(() => {
    const out = [0];
    for (let i = 0; i < columns.length; i++) out.push(out[i] + (widths[i] ?? 100));
    return out;
  }, [widths, columns.length]);
  const totalW = rowNumW + offsets[columns.length];

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setView((v) => ({ ...v, w: el.clientWidth, h: el.clientHeight })));
    ro.observe(el);
    setView((v) => ({ ...v, w: el.clientWidth, h: el.clientHeight }));
    return () => ro.disconnect();
  }, []);

  const raf = useRef(0);
  const onScroll = () => {
    cancelAnimationFrame(raf.current);
    raf.current = requestAnimationFrame(() => {
      const el = scroller.current;
      if (el) setView((v) => ({ ...v, top: el.scrollTop, left: el.scrollLeft }));
    });
  };

  // Keep the selection inside the data after the rows change.
  useEffect(() => {
    setEditing(null);
    setSel((s) => {
      if (!s) return s;
      if (!rows.length || !columns.length) return null;
      const clampR = (r: number) => Math.min(r, rows.length - 1);
      const clampC = (c: number) => Math.min(c, columns.length - 1);
      return { ar: clampR(s.ar), fr: clampR(s.fr), ac: clampC(s.ac), fc: clampC(s.fc) };
    });
  }, [rows, columns.length]);

  const range = useMemo<GridSelection | null>(() => {
    if (!sel) return null;
    return {
      r1: Math.min(sel.ar, sel.fr),
      r2: Math.max(sel.ar, sel.fr),
      c1: Math.min(sel.ac, sel.fc),
      c2: Math.max(sel.ac, sel.fc),
      r: sel.fr,
      c: sel.fc,
    };
  }, [sel]);

  const onActive = props.onActive;
  useEffect(() => {
    if (sel) onActive?.(sel.fr, sel.fc);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel?.fr, sel?.fc]);

  const reveal = useCallback(
    (r: number, c: number) => {
      const el = scroller.current;
      if (!el) return;
      const top = r * ROW_H;
      const visibleH = el.clientHeight - HEAD_H;
      if (top < el.scrollTop) el.scrollTop = top;
      else if (top + ROW_H > el.scrollTop + visibleH) el.scrollTop = top + ROW_H - visibleH;
      const left = offsets[c];
      const right = offsets[c + 1];
      const visibleW = el.clientWidth - rowNumW;
      if (left < el.scrollLeft) el.scrollLeft = left;
      else if (right > el.scrollLeft + visibleW) el.scrollLeft = right - visibleW;
    },
    [offsets, rowNumW],
  );

  useImperativeHandle(ref, () => ({
    focus: () => scroller.current?.focus(),
    selection: () => range,
    select: (r, c) => {
      setSel({ ar: r, ac: c, fr: r, fc: c });
      reveal(r, c);
    },
    scrollToTop: () => {
      if (scroller.current) scroller.current.scrollTop = 0;
    },
  }));

  const canEdit = (c: number) => !!props.editable && (props.editableCol?.(c) ?? true);

  const startEdit = (r: number, c: number, initial?: string) => {
    if (!canEdit(c) || props.rowClass?.(r) === "del") return;
    setEditing({ r, c, value: initial ?? rows[r][c] ?? "" });
  };

  const commitEdit = (move?: "down" | "right") => {
    const e = editing;
    if (!e) return;
    setEditing(null);
    const before = rows[e.r]?.[e.c];
    if (before !== e.value && !(before === null && e.value === "")) props.onEdit?.(e.r, e.c, e.value);
    scroller.current?.focus();
    if (move) {
      const r = move === "down" ? Math.min(rows.length - 1, e.r + 1) : e.r;
      const c = move === "right" ? Math.min(columns.length - 1, e.c + 1) : e.c;
      setSel({ ar: r, ac: c, fr: r, fc: c });
      reveal(r, c);
    }
  };

  const selectionText = (header: boolean): string => {
    if (!range) return "";
    const cols = columns.slice(range.c1, range.c2 + 1);
    const data: Cell[][] = [];
    for (let r = range.r1; r <= range.r2; r++) data.push(rows[r].slice(range.c1, range.c2 + 1));
    if (!header && data.length === 1 && data[0].length === 1) return data[0][0] ?? "";
    return toTsv(cols, data, header);
  };

  const cellFromEvent = (target: EventTarget | null): { r: number; c: number } | null => {
    const el = (target as HTMLElement | null)?.closest?.("[data-r]") as HTMLElement | null;
    if (!el) return null;
    return { r: Number(el.dataset.r), c: Number(el.dataset.c) };
  };

  const onMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest(".cell-editor")) return;
    const hit = cellFromEvent(e.target);
    if (!hit) return;
    if (editing) commitEdit();
    const last = columns.length - 1;
    if (hit.c < 0) {
      // Row number gutter selects the whole row.
      setSel(e.shiftKey && sel ? { ...sel, fr: hit.r, ac: 0, fc: last } : { ar: hit.r, ac: 0, fr: hit.r, fc: last });
    } else {
      setSel(e.shiftKey && sel ? { ...sel, fr: hit.r, fc: hit.c } : { ar: hit.r, ac: hit.c, fr: hit.r, fc: hit.c });
    }
    const gutter = hit.c < 0;
    const move = (ev: MouseEvent) => {
      const over = cellFromEvent(document.elementFromPoint(ev.clientX, ev.clientY));
      if (!over) return;
      setSel((s) => (s ? { ...s, fr: over.r, fc: gutter ? last : Math.max(0, over.c) } : s));
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    const hit = cellFromEvent(e.target);
    if (hit && hit.c >= 0) startEdit(hit.r, hit.c);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (editing) return;
    if (!sel || !rows.length) return;
    const mod = e.metaKey || e.ctrlKey;
    const lastR = rows.length - 1;
    const lastC = columns.length - 1;
    const page = Math.max(1, Math.floor((view.h - HEAD_H) / ROW_H) - 1);
    let r = sel.fr;
    let c = sel.fc;
    let handled = true;
    switch (e.key) {
      case "ArrowUp":
        r = mod ? 0 : r - 1;
        break;
      case "ArrowDown":
        r = mod ? lastR : r + 1;
        break;
      case "ArrowLeft":
        c = mod ? 0 : c - 1;
        break;
      case "ArrowRight":
        c = mod ? lastC : c + 1;
        break;
      case "PageUp":
        r -= page;
        break;
      case "PageDown":
        r += page;
        break;
      case "Home":
        c = 0;
        if (mod) r = 0;
        break;
      case "End":
        c = lastC;
        if (mod) r = lastR;
        break;
      case "Tab":
        c += e.shiftKey ? -1 : 1;
        break;
      case "Enter":
      case "F2":
        if (canEdit(c)) startEdit(r, c);
        e.preventDefault();
        return;
      default:
        handled = false;
    }
    if (handled) {
      e.preventDefault();
      r = Math.max(0, Math.min(lastR, r));
      c = Math.max(0, Math.min(lastC, c));
      setSel(e.shiftKey && e.key !== "Tab" ? { ...sel, fr: r, fc: c } : { ar: r, ac: c, fr: r, fc: c });
      reveal(r, c);
      return;
    }
    if (mod && e.key.toLowerCase() === "c") {
      e.preventDefault();
      void copyText(selectionText(false));
      return;
    }
    if (mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      setSel({ ar: 0, ac: 0, fr: lastR, fc: lastC });
      return;
    }
    // Typing replaces the cell value. The editor is mounted and focused synchronously and the
    // key event is left alone, so the browser delivers the character (or the IME composition)
    // to the editor itself.
    const printable = e.key.length === 1 || e.key === "Process" || e.nativeEvent.keyCode === 229;
    if (!mod && !e.altKey && printable && canEdit(c) && props.rowClass?.(r) !== "del") {
      flushSync(() => setEditing({ r, c, value: "" }));
    }
  };

  const onCopy = (e: React.ClipboardEvent) => {
    if (editing || !range) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", selectionText(false));
  };

  const onContextMenu = (e: React.MouseEvent) => {
    const hit = cellFromEvent(e.target);
    if (!hit) {
      e.preventDefault();
      return;
    }
    let current = range;
    const c = Math.max(0, hit.c);
    const inside = current && hit.r >= current.r1 && hit.r <= current.r2 && c >= current.c1 && c <= current.c2;
    if (!inside) {
      const next: Sel = hit.c < 0 ? { ar: hit.r, ac: 0, fr: hit.r, fc: columns.length - 1 } : { ar: hit.r, ac: c, fr: hit.r, fc: c };
      setSel(next);
      current = { r1: next.ar, r2: next.fr, c1: Math.min(next.ac, next.fc), c2: Math.max(next.ac, next.fc), r: next.fr, c: next.fc };
    }
    const cur = current!;
    const textOf = (header: boolean) => {
      const cols = columns.slice(cur.c1, cur.c2 + 1);
      const data: Cell[][] = [];
      for (let r = cur.r1; r <= cur.r2; r++) data.push(rows[r].slice(cur.c1, cur.c2 + 1));
      if (!header && data.length === 1 && data[0].length === 1) return data[0][0] ?? "";
      return toTsv(cols, data, header);
    };
    openMenu(e, [
      { label: "복사", hint: "⌘C", onClick: () => void copyText(textOf(false)) },
      { label: "헤더 포함 복사", onClick: () => void copyText(textOf(true)) },
      { label: "컬럼명 복사", onClick: () => void copyText(columns.slice(cur.c1, cur.c2 + 1).map((x) => x.name).join(", ")) },
      ...(props.menu ? [{ separator: true } as MenuItem, ...props.menu(cur)] : []),
    ]);
  };

  // ---- column resize --------------------------------------------------------
  const resizing = useRef(-1);
  const dragResize = useDrag((dx) => {
    const c = resizing.current;
    if (c < 0) return;
    setWidths((w) => w.map((x, i) => (i === c ? Math.max(40, x + dx) : x)));
  });

  // ---- virtual window -------------------------------------------------------
  const firstRow = Math.max(0, Math.floor(view.top / ROW_H) - OVERSCAN);
  const lastRow = Math.min(rows.length - 1, Math.ceil((view.top + view.h) / ROW_H) + OVERSCAN);
  let firstCol = 0;
  while (firstCol < columns.length - 1 && offsets[firstCol + 1] < view.left - 200) firstCol++;
  let lastCol = firstCol;
  while (lastCol < columns.length - 1 && offsets[lastCol] < view.left + view.w + 200) lastCol++;
  const padLeft = offsets[firstCol];
  const visibleCols: number[] = [];
  for (let c = firstCol; c <= lastCol && c < columns.length; c++) visibleCols.push(c);

  const body = [];
  for (let r = firstRow; r <= lastRow; r++) {
    const row = rows[r];
    const rowCls = props.rowClass?.(r);
    const rowSelected = range && r >= range.r1 && r <= range.r2;
    body.push(
      <div key={r} className={"grid-row" + (rowCls ? " " + rowCls : "") + (r % 2 ? " odd" : "")} style={{ top: r * ROW_H, width: totalW }}>
        <div className={"cell rownum" + (rowSelected ? " active" : "")} style={{ width: rowNumW }} data-r={r} data-c={-1}>
          {r + 1 + (props.rowOffset ?? 0)}
        </div>
        {padLeft > 0 && <div style={{ width: padLeft, flex: "none" }} />}
        {visibleCols.map((c) => {
          const v = row[c];
          const kind = columns[c].kind;
          let cls = "cell";
          if (kind === "num") cls += " num";
          if (rowSelected && c >= range!.c1 && c <= range!.c2) cls += " sel";
          if (sel && sel.fr === r && sel.fc === c) cls += " focus";
          const extra = props.cellClass?.(r, c);
          if (extra) cls += " " + extra;
          const isEditing = editing && editing.r === r && editing.c === c;
          return (
            <div key={c} className={cls} style={{ width: widths[c] ?? 100 }} data-r={r} data-c={c}>
              {isEditing ? (
                <textarea
                  className="cell-editor"
                  autoFocus
                  rows={1}
                  value={editing!.value}
                  onChange={(ev) => setEditing({ r, c, value: ev.target.value })}
                  onFocus={(ev) => {
                    const len = ev.target.value.length;
                    if (len <= 1) ev.target.setSelectionRange(len, len);
                    else ev.target.select();
                  }}
                  onBlur={() => commitEdit()}
                  onKeyDown={(ev) => {
                    ev.stopPropagation();
                    if (ev.key === "Escape") {
                      setEditing(null);
                      scroller.current?.focus();
                    } else if (ev.key === "Enter" && !ev.shiftKey && !ev.altKey && !ev.nativeEvent.isComposing) {
                      ev.preventDefault();
                      commitEdit("down");
                    } else if (ev.key === "Tab") {
                      ev.preventDefault();
                      commitEdit("right");
                    }
                  }}
                />
              ) : v === null ? (
                <span className="null">NULL</span>
              ) : (
                display(v)
              )}
            </div>
          );
        })}
      </div>,
    );
  }

  return (
    <div
      ref={scroller}
      className="grid"
      tabIndex={0}
      onScroll={onScroll}
      onKeyDown={onKeyDown}
      onCopy={onCopy}
      onMouseDown={onMouseDown}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
    >
      <div className="grid-head" style={{ width: totalW, height: HEAD_H }}>
        <div
          className="hcell rownum"
          style={{ width: rowNumW }}
          title="전체 선택"
          onMouseDown={(e) => {
            e.stopPropagation();
            if (rows.length) setSel({ ar: 0, ac: 0, fr: rows.length - 1, fc: columns.length - 1 });
            scroller.current?.focus();
          }}
        />
        {padLeft > 0 && <div style={{ width: padLeft, flex: "none" }} />}
        {visibleCols.map((c) => (
          <div
            key={c}
            className={"hcell" + (props.onSort ? " sortable" : "") + (range && c >= range.c1 && c <= range.c2 ? " active" : "")}
            style={{ width: widths[c] ?? 100 }}
            title={props.headerTitle?.(c) ?? `${columns[c].name}  ${columns[c].typeName}`}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={() => props.onSort?.(c)}
          >
            {props.keyCols?.has(c) && (
              <span className="hkey">
                <Icon name="key" />
              </span>
            )}
            <span className="hname">{columns[c].name}</span>
            {props.sort && props.sort.col === c && <span className="hsort">{props.sort.dir === "asc" ? "▲" : "▼"}</span>}
            <span
              className="hresize"
              onClick={(e) => e.stopPropagation()}
              onMouseDown={(e) => {
                resizing.current = c;
                dragResize(e);
              }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                setWidths((w) => w.map((x, i) => (i === c ? fitWidth(columns[c], rows, c, 500) : x)));
              }}
            />
          </div>
        ))}
      </div>
      <div className="grid-body" style={{ height: rows.length * ROW_H, width: totalW }}>
        {body}
      </div>
    </div>
  );
});
