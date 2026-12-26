import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { rpc, toApiError } from "./api";
import type { Cell, ConnectionConfig, QueryResult, RowChange, TableDetail } from "./api";
import type { GridHandle, GridSelection } from "./DataGrid";
import { ResultView } from "./ResultView";
import { literal, qualified, quoteIdent, singleTableOf } from "./sql";
import { useStore } from "./store";
import { Icon } from "./ui";
import type { MenuItem } from "./ui";

export type CellEdits = Map<number, Map<number, Cell>>;

/** One changed value of a submitted edit, kept so the console can show what was written. */
export interface CellDiff {
  /** Primary key of the row, e.g. "id=11". */
  key: string;
  column: string;
  before: Cell;
  after: Cell;
}

export interface EditRecord {
  schema: string;
  table: string;
  sql: string;
  diffs: CellDiff[];
}

interface Props {
  cfg: ConnectionConfig;
  sql: string;
  result: QueryResult;
  edits: CellEdits;
  onEdits: (next: CellEdits) => void;
  /** Runs the changes on the console session and resolves once the result has been reloaded. */
  onSubmit: (changes: RowChange[], record: EditRecord) => Promise<void>;
  /** Set when the console cannot write right now (a statement is running, manual transaction). */
  blocked: string | null;
  footer: ReactNode;
}

interface Target {
  schema: string;
  table: string;
}

/** Decides from the statement and the column origins whether result rows map to rows of one table. */
function findTarget(cfg: ConnectionConfig, sql: string, result: QueryResult): Target | string {
  const parsed = singleTableOf(sql, cfg.driver);
  if (!parsed) return "테이블 하나를 조회한 SELECT 결과만 편집할 수 있음";
  const same = (a: string, b: string) => (cfg.driver === "mysql" ? a.toLowerCase() === b.toLowerCase() : a === b);
  const origin = result.columns.find((c) => c.table && c.orgName && same(c.table, parsed.table) && (!parsed.schema || same(c.schema, parsed.schema)));
  if (!origin || !origin.schema) return "결과 컬럼의 원본 테이블을 확인할 수 없음";
  return { schema: origin.schema, table: origin.table };
}

/** Query result grid whose cells can be edited and written back with UPDATE by primary key. */
export function EditableResult({ cfg, sql, result, edits, onEdits, onSubmit, blocked, footer }: Props) {
  const { toast, ask } = useStore.getState();
  const driver = cfg.driver;
  const grid = useRef<GridHandle>(null);
  const [detail, setDetail] = useState<{ key: string; value: TableDetail | null; error: string | null } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const columns = result.columns;
  const base = result.rows;

  const target = useMemo(() => findTarget(cfg, sql, result), [cfg, sql, result]);
  const targetKey = typeof target === "string" ? "" : `${target.schema}\u0000${target.table}`;

  useEffect(() => {
    if (typeof target === "string" || cfg.readOnly) return;
    let stale = false;
    setDetail(null);
    rpc<TableDetail>("meta_table", { connId: cfg.id, schema: target.schema, table: target.table })
      .then((value) => !stale && setDetail({ key: targetKey, value, error: null }))
      .catch((e) => !stale && setDetail({ key: targetKey, value: null, error: toApiError(e).message }));
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey, cfg.id, cfg.readOnly]);

  const pk = detail?.key === targetKey ? (detail.value?.primaryKey ?? null) : null;
  const owned = (c: number) => typeof target !== "string" && columns[c].table === target.table && columns[c].schema === target.schema && !!columns[c].orgName;
  const pkIdx = useMemo(
    () => (pk ? pk.map((name) => columns.findIndex((col, c) => owned(c) && col.orgName === name)) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pk, columns, targetKey],
  );

  const reason = cfg.readOnly
    ? "읽기 전용 연결"
    : typeof target === "string"
      ? target
      : detail?.key === targetKey && detail.error
        ? "테이블 정보를 불러오지 못함"
        : !pk
          ? "테이블 정보를 불러오는 중"
          : pk.length === 0
            ? `${target.table} 에 기본 키가 없음`
            : pkIdx.some((i) => i < 0)
              ? `결과에 기본 키 컬럼(${pk.filter((_, k) => pkIdx[k] < 0).join(", ")})이 없음`
              : pkIdx.some((i) => columns[i].kind === "bin")
                ? "기본 키 컬럼을 편집에 사용할 수 없음"
                : null;
  const editable = reason === null;
  const keyCols = useMemo(() => new Set(editable ? pkIdx : []), [editable, pkIdx]);
  const pending = edits.size;

  const rows = useMemo<Cell[][]>(() => {
    if (!edits.size) return base;
    return base.map((row, r) => {
      const e = edits.get(r);
      if (!e) return row;
      const copy = row.slice();
      e.forEach((v, c) => (copy[c] = v));
      return copy;
    });
  }, [base, edits]);

  const setCells = (cells: [number, number, Cell][]) => {
    const next = new Map(edits);
    for (const [r, c, value] of cells) {
      const row = new Map(next.get(r) ?? []);
      if (base[r][c] === value) row.delete(c);
      else row.set(c, value);
      if (row.size) next.set(r, row);
      else next.delete(r);
    }
    onEdits(next);
  };

  const revertRows = (r1: number, r2: number) => {
    const next = new Map(edits);
    for (let r = r1; r <= r2; r++) next.delete(r);
    onEdits(next);
  };

  const submit = async () => {
    if (!editable || !pending || submitting || typeof target === "string") return;
    if (blocked) {
      toast(blocked, "error");
      return;
    }
    const name = qualified(driver, target.schema, target.table);
    const changes: RowChange[] = [];
    const lines: string[] = [];
    const diffs: CellDiff[] = [];
    [...edits.keys()].sort((a, b) => a - b).forEach((r) => {
      const key = pk!.map((n, k) => [n, base[r][pkIdx[k]]] as [string, Cell]);
      // Two result columns can show the same table column; the rightmost edit is the one written.
      const set = new Map<string, [Cell, string]>();
      const before = new Map<string, Cell>();
      edits.get(r)!.forEach((v, c) => {
        set.set(columns[c].orgName, [v, columns[c].kind]);
        before.set(columns[c].orgName, base[r][c]);
      });
      const rowKey = key.map(([n, v]) => `${n}=${v}`).join(", ");
      set.forEach(([after], column) => diffs.push({ key: rowKey, column, before: before.get(column) ?? null, after }));
      changes.push({ op: "update", key, set: [...set].map(([n, [v]]) => [n, v]) });
      const assigns = [...set].map(([n, [v, kind]]) => `${quoteIdent(driver, n)} = ${literal(driver, v, kind)}`);
      const where = pk!.map((n, k) => `${quoteIdent(driver, n)} = ${literal(driver, base[r][pkIdx[k]], columns[pkIdx[k]].kind)}`);
      lines.push(`UPDATE ${name} SET ${assigns.join(", ")} WHERE ${where.join(" AND ")};`);
    });
    const ok = await ask({
      title: `${cfg.name} · ${target.table} 변경 제출`,
      body: `${changes.length}행을 한 트랜잭션으로 수정합니다. 한 행이라도 실패하면 전체를 되돌립니다.`,
      detail: lines.join("\n"),
      copyDetail: true,
      confirmLabel: "제출",
    });
    if (!ok) return;
    setSubmitting(true);
    try {
      await onSubmit(changes, { schema: target.schema, table: target.table, sql: lines.join("\n"), diffs });
    } catch (e) {
      toast(toApiError(e).message, "error");
    } finally {
      setSubmitting(false);
    }
  };

  const menu = (sel: GridSelection): MenuItem[] => {
    if (!editable) return [];
    const nullable: [number, number, Cell][] = [];
    for (let r = sel.r1; r <= sel.r2; r++) for (let c = sel.c1; c <= sel.c2; c++) if (owned(c) && !keyCols.has(c) && columns[c].kind !== "bin") nullable.push([r, c, null]);
    return [
      { label: "NULL로 설정", disabled: !nullable.length, onClick: () => setCells(nullable) },
      { label: "선택한 행의 변경 되돌리기", disabled: !pending, onClick: () => revertRows(sel.r1, sel.r2) },
    ];
  };

  return (
    <div
      className="result-edit"
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && pending) {
          e.preventDefault();
          e.stopPropagation();
          void submit();
        }
      }}
    >
      <ResultView
        ref={grid}
        driver={driver}
        exportName={columns.find((c) => c.table)?.table ?? "result"}
        columns={columns}
        rows={rows}
        editable={editable}
        editableCol={(c) => owned(c) && columns[c].kind !== "bin"}
        keyCols={keyCols}
        cellClass={(r, c) => (edits.get(r)?.has(c) ? "mod" : undefined)}
        onEdit={(r, c, value) => setCells([[r, c, value]])}
        menu={menu}
        footer={
          <>
            {editable && (
              <>
                <button className="tb" title="모든 변경 되돌리기" disabled={!pending || submitting} onClick={() => onEdits(new Map())}>
                  <Icon name="undo" />
                </button>
                <button className={"tb" + (pending ? " run" : "")} title="변경 제출 (⌘↵)" disabled={!pending || submitting} onClick={() => void submit()}>
                  <Icon name="upload" /> 제출{pending ? ` (${pending})` : ""}
                </button>
              </>
            )}
            {footer}
            <span className="foot-text dim">{editable ? `${(target as Target).table} 편집 가능` : `편집 불가: ${reason}`}</span>
          </>
        }
      />
    </div>
  );
}
