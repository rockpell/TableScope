import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { rpc, toApiError } from "./api";
import type { Cell, QueryResult, RowChange, TableDetail } from "./api";
import type { GridHandle, GridSelection } from "./DataGrid";
import { addHistory } from "./history";
import { ResultView } from "./ResultView";
import { formatDuration, literal, qualified, quoteIdent } from "./sql";
import { COLORS, useStore } from "./store";
import type { TableTabDef } from "./store";
import { Icon, copyText } from "./ui";
import type { MenuItem } from "./ui";

const PAGE_SIZE = 500;
/** Marks a column the user left untouched in a new row, so the server default applies. */
type Draft = (Cell | undefined)[];

export function TableTab({ tab, active }: { tab: TableTabDef; active: boolean }) {
  const cfg = useStore((s) => s.connections.find((c) => c.id === tab.connId));
  const columnInfo = useStore((s) => s.conn[tab.connId]?.columns[tab.schema]?.[tab.table]);
  const { toast, ask, loadSchema, connect } = useStore.getState();
  const driver = cfg?.driver ?? "mysql";
  const target = qualified(driver, tab.schema, tab.table);

  const grid = useRef<GridHandle>(null);
  const session = useRef<string | null>(null);
  /** Primary key columns, used as the default order on PostgreSQL so paging is stable. */
  const pkOrder = useRef<string[]>([]);
  const [detail, setDetail] = useState<TableDetail | null>(null);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<"data" | "ddl">("data");
  const [whereDraft, setWhereDraft] = useState("");
  const [query, setQuery] = useState<{ where: string; order: { name: string; dir: "asc" | "desc" } | null; offset: number }>({
    where: "",
    order: null,
    offset: 0,
  });
  const [total, setTotal] = useState<string | null>(null);
  const [edits, setEdits] = useState<Map<number, Map<number, Cell>>>(new Map());
  const [deleted, setDeleted] = useState<Set<number>>(new Set());
  const [inserted, setInserted] = useState<Draft[]>([]);
  const [submitting, setSubmitting] = useState(false);

  const pending = edits.size + deleted.size + inserted.length;
  const columns = result?.columns ?? [];
  const base = result?.rows ?? [];

  const ensureSession = async (): Promise<string> => {
    if (session.current) return session.current;
    const { sessionId } = await rpc<{ sessionId: string }>("session_open", { connId: tab.connId, schema: tab.schema });
    session.current = sessionId;
    return sessionId;
  };

  const clearPending = () => {
    setEdits(new Map());
    setDeleted(new Set());
    setInserted([]);
  };

  const load = useCallback(
    async (q: typeof query) => {
      setLoading(true);
      setError(null);
      try {
        const sessionId = await ensureSession();
        let sql = `SELECT * FROM ${target}`;
        if (q.where.trim()) sql += ` WHERE ${q.where.trim()}`;
        if (q.order) sql += ` ORDER BY ${quoteIdent(driver, q.order.name)} ${q.order.dir.toUpperCase()}`;
        else if (driver === "postgres" && pkOrder.current.length) sql += ` ORDER BY ${pkOrder.current.map((n) => quoteIdent(driver, n)).join(", ")}`;
        sql += ` LIMIT ${PAGE_SIZE + 1} OFFSET ${q.offset}`;
        const r = await rpc<QueryResult>("query_run", { sessionId, sql, maxRows: PAGE_SIZE + 1 });
        setHasMore(r.rows.length > PAGE_SIZE);
        if (r.rows.length > PAGE_SIZE) r.rows.length = PAGE_SIZE;
        setResult(r);
        clearPending();
      } catch (e) {
        setError(toApiError(e).message);
      } finally {
        setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [target, driver, tab.connId, tab.schema],
  );

  const started = useRef(false);
  useEffect(() => {
    if (!active || started.current || !cfg) return;
    started.current = true;
    void rpc<TableDetail>("meta_table", { connId: tab.connId, schema: tab.schema, table: tab.table })
      .then((d) => {
        pkOrder.current = d.primaryKey;
        setDetail(d);
      })
      .catch((e) => toast(toApiError(e).message, "error"))
      .finally(() => void load(query));
    void connect(tab.connId)
      .then(() => loadSchema(tab.connId, tab.schema))
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, cfg]);

  useEffect(
    () => () => {
      if (session.current) void rpc("session_close", { sessionId: session.current }).catch(() => {});
    },
    [],
  );

  const confirmDiscard = async () =>
    pending === 0 || (await ask({ title: "변경 내용 버리기", body: `제출하지 않은 변경 ${pending}건이 사라집니다.`, confirmLabel: "버리기", danger: true }));

  const requery = async (patch: Partial<typeof query>) => {
    if (!(await confirmDiscard())) return;
    const next = { ...query, ...patch };
    setQuery(next);
    if (patch.where !== undefined) setTotal(null);
    await load(next);
    // A different result set starts at its first row; a plain refresh keeps the scroll position.
    if (Object.keys(patch).length) grid.current?.scrollToTop();
  };

  // ---- editability ----------------------------------------------------------
  const pkIdx = useMemo(() => (detail ? detail.primaryKey.map((n) => columns.findIndex((c) => c.name === n)) : []), [detail, columns]);
  const readOnlyReason = !cfg
    ? "연결 없음"
    : cfg.readOnly
      ? "읽기 전용 연결"
      : !detail
        ? "테이블 정보를 불러오는 중"
        : detail.primaryKey.length === 0
          ? "기본 키가 없어 편집할 수 없음"
          : pkIdx.some((i) => i < 0 || columns[i]?.kind === "bin")
            ? "기본 키 컬럼을 편집에 사용할 수 없음"
            : null;
  const editable = readOnlyReason === null;
  const keyCols = useMemo(() => new Set(pkIdx.filter((i) => i >= 0)), [pkIdx]);

  const rows = useMemo<Cell[][]>(() => {
    if (!edits.size && !inserted.length) return base;
    const merged = base.map((row, r) => {
      const e = edits.get(r);
      if (!e) return row;
      const copy = row.slice();
      e.forEach((v, c) => (copy[c] = v));
      return copy;
    });
    for (const draft of inserted) merged.push(draft.map((v) => (v === undefined ? null : v)));
    return merged;
  }, [base, edits, inserted]);

  const setCell = (r: number, c: number, value: Cell) => {
    if (r >= base.length) {
      setInserted((list) => list.map((d, i) => (i === r - base.length ? d.map((v, j) => (j === c ? value : v)) : d)));
      return;
    }
    setEdits((prev) => {
      const next = new Map(prev);
      const row = new Map(next.get(r) ?? []);
      if (base[r][c] === value) row.delete(c);
      else row.set(c, value);
      if (row.size) next.set(r, row);
      else next.delete(r);
      return next;
    });
  };

  const addRow = (copyFrom?: number) => {
    const draft: Draft = columns.map((col, c) => {
      if (copyFrom === undefined || keyCols.has(c) || col.kind === "bin") return undefined;
      return rows[copyFrom][c];
    });
    setInserted((list) => [...list, draft]);
    requestAnimationFrame(() => {
      grid.current?.select(base.length + inserted.length, Math.max(0, columns.findIndex((_, c) => !keyCols.has(c))));
      // Typing right after "add row" must land in the new row, not on the toolbar button.
      grid.current?.focus();
    });
  };

  const deleteRows = (r1: number, r2: number) => {
    const drop = new Set<number>();
    setDeleted((prev) => {
      const next = new Set(prev);
      for (let r = r1; r <= r2; r++) {
        if (r < base.length) next.add(r);
        else drop.add(r - base.length);
      }
      return next;
    });
    if (r2 >= base.length) setInserted((list) => list.filter((_, i) => !(i + base.length >= r1 && i + base.length <= r2)));
  };

  const revertRows = (r1: number, r2: number) => {
    setEdits((prev) => {
      const next = new Map(prev);
      for (let r = r1; r <= r2; r++) next.delete(r);
      return next;
    });
    setDeleted((prev) => {
      const next = new Set(prev);
      for (let r = r1; r <= r2; r++) next.delete(r);
      return next;
    });
  };

  const buildChanges = (): { changes: RowChange[]; preview: string } => {
    const names = detail!.primaryKey;
    const keyOf = (r: number): [string, Cell][] => names.map((n, k) => [n, base[r][pkIdx[k]]]);
    const whereOf = (r: number) =>
      names.map((n, k) => `${quoteIdent(driver, n)} = ${literal(driver, base[r][pkIdx[k]], columns[pkIdx[k]].kind)}`).join(" AND ");
    const changes: RowChange[] = [];
    const lines: string[] = [];
    [...deleted].sort((a, b) => a - b).forEach((r) => {
      changes.push({ op: "delete", key: keyOf(r) });
      lines.push(`DELETE FROM ${target} WHERE ${whereOf(r)};`);
    });
    [...edits.keys()].sort((a, b) => a - b).forEach((r) => {
      if (deleted.has(r)) return;
      const set = [...edits.get(r)!].map(([c, v]) => [columns[c].name, v] as [string, Cell]);
      changes.push({ op: "update", key: keyOf(r), set });
      const assigns = [...edits.get(r)!].map(([c, v]) => `${quoteIdent(driver, columns[c].name)} = ${literal(driver, v, columns[c].kind)}`);
      lines.push(`UPDATE ${target} SET ${assigns.join(", ")} WHERE ${whereOf(r)};`);
    });
    inserted.forEach((draft) => {
      const set: [string, Cell][] = [];
      draft.forEach((v, c) => v !== undefined && set.push([columns[c].name, v]));
      changes.push({ op: "insert", set });
      lines.push(
        set.length
          ? `INSERT INTO ${target} (${set.map(([n]) => quoteIdent(driver, n)).join(", ")}) VALUES (${draft
              .map((v, c) => (v === undefined ? null : literal(driver, v, columns[c].kind)))
              .filter((x) => x !== null)
              .join(", ")});`
          : driver === "mysql"
            ? `INSERT INTO ${target} () VALUES ();`
            : `INSERT INTO ${target} DEFAULT VALUES;`,
      );
    });
    return { changes, preview: lines.join("\n") };
  };

  const submit = async () => {
    if (!editable || !pending || submitting) return;
    const { changes, preview } = buildChanges();
    const ok = await ask({
      title: `${cfg!.name} · ${tab.table} 변경 제출`,
      body: `삭제 ${deleted.size}행, 수정 ${[...edits.keys()].filter((r) => !deleted.has(r)).length}행, 추가 ${inserted.length}행을 한 트랜잭션으로 적용합니다.`,
      detail: preview,
      copyDetail: true,
      confirmLabel: "제출",
      danger: deleted.size > 0,
    });
    if (!ok) return;
    setSubmitting(true);
    const at = Date.now();
    const started = performance.now();
    const record = (ok: boolean) => void addHistory(tab.connId, { sql: preview, at, ms: Math.round(performance.now() - started), ok, source: "edit" });
    try {
      const sessionId = await ensureSession();
      const r = await rpc<{ affectedRows: number }>("table_apply", { sessionId, schema: tab.schema, table: tab.table, changes });
      record(true);
      toast(`${r.affectedRows}행을 반영했습니다`, "ok");
      await load(query);
    } catch (e) {
      record(false);
      toast(toApiError(e).message, "error");
    } finally {
      setSubmitting(false);
    }
  };

  const count = async () => {
    try {
      const sessionId = await ensureSession();
      const sql = `SELECT COUNT(*) FROM ${target}` + (query.where.trim() ? ` WHERE ${query.where.trim()}` : "");
      const r = await rpc<QueryResult>("query_run", { sessionId, sql, maxRows: 1 });
      setTotal(r.rows[0]?.[0] ?? null);
    } catch (e) {
      toast(toApiError(e).message, "error");
    }
  };

  const menu = (sel: GridSelection): MenuItem[] => {
    const col = columns[sel.c];
    const value = rows[sel.r]?.[sel.c];
    const cond = value === null ? `${quoteIdent(driver, col.name)} IS NULL` : `${quoteIdent(driver, col.name)} = ${literal(driver, value, col.kind)}`;
    const items: MenuItem[] = [
      {
        label: "이 값으로 필터",
        onClick: () => {
          const where = query.where.trim() ? `(${query.where.trim()}) AND ${cond}` : cond;
          setWhereDraft(where);
          void requery({ where, offset: 0 });
        },
      },
      { label: "조건식 복사", onClick: () => void copyText(cond) },
    ];
    if (editable) {
      items.push(
        { separator: true },
        {
          label: "NULL로 설정",
          disabled: col.kind === "bin",
          onClick: () => {
            for (let r = sel.r1; r <= sel.r2; r++) for (let c = sel.c1; c <= sel.c2; c++) if (!keyCols.has(c) || r >= base.length) setCell(r, c, null);
          },
        },
        { label: "행 복제", onClick: () => addRow(sel.r) },
        { label: sel.r2 > sel.r1 ? `행 ${sel.r2 - sel.r1 + 1}개 삭제` : "행 삭제", danger: true, onClick: () => deleteRows(sel.r1, sel.r2) },
        { label: "선택한 행의 변경 되돌리기", disabled: !pending, onClick: () => revertRows(sel.r1, sel.r2) },
      );
    }
    return items;
  };

  if (!cfg) return <div className="pane-empty">연결이 삭제되었습니다</div>;
  const color = COLORS[cfg.color];
  const sortIdx = query.order ? columns.findIndex((c) => c.name === query.order!.name) : -1;

  return (
    <div
      className="pane"
      style={{ display: active ? "flex" : "none" }}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && pending) {
          e.preventDefault();
          void submit();
        } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "r") {
          e.preventDefault();
          void requery({});
        }
      }}
    >
      <div className="toolbar">
        <button className="tb" title="새로고침 (⌘R)" disabled={loading} onClick={() => void requery({})}>
          <Icon name="refresh" />
        </button>
        <span className="tb-sep" />
        <button className="tb" title="행 추가" disabled={!editable || mode !== "data"} onClick={() => addRow()}>
          <Icon name="plus" />
        </button>
        <button
          className="tb"
          title="선택한 행 삭제"
          disabled={!editable || mode !== "data"}
          onClick={() => {
            const sel = grid.current?.selection();
            if (sel) deleteRows(sel.r1, sel.r2);
          }}
        >
          <Icon name="minus" />
        </button>
        <button className="tb" title="모든 변경 되돌리기" disabled={!pending} onClick={clearPending}>
          <Icon name="undo" />
        </button>
        <button className={"tb" + (pending ? " run" : "")} title="변경 제출 (⌘↵)" disabled={!pending || submitting} onClick={() => void submit()}>
          <Icon name="upload" /> 제출{pending ? ` (${pending})` : ""}
        </button>
        <span className="tb-sep" />
        <span className="where-label">WHERE</span>
        <input
          className="where-input"
          placeholder="예: status = 'paid' AND total > 100"
          spellCheck={false}
          value={whereDraft}
          onChange={(e) => setWhereDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.stopPropagation();
              void requery({ where: whereDraft, offset: 0 });
            }
          }}
        />
        {query.where && (
          <button
            className="tb"
            title="필터 지우기"
            onClick={() => {
              setWhereDraft("");
              void requery({ where: "", offset: 0 });
            }}
          >
            <Icon name="close" />
          </button>
        )}
        <div className="segment">
          <button className={mode === "data" ? "on" : ""} onClick={() => setMode("data")}>
            데이터
          </button>
          <button className={mode === "ddl" ? "on" : ""} onClick={() => setMode("ddl")}>
            DDL
          </button>
        </div>
        {cfg.readOnly && (
          <span className="badge ro" title="읽기 전용 연결">
            <Icon name="lock" /> 읽기 전용
          </span>
        )}
        <span className="conn-chip" style={color ? { borderColor: color, color } : undefined}>
          {cfg.name} · {tab.schema}
        </span>
      </div>
      {mode === "ddl" ? (
        <div className="ddl">
          <div className="ddl-bar">
            <button className="tb" disabled={!detail} onClick={() => detail && void copyText(detail.ddl).then(() => toast("DDL을 복사했습니다", "ok"))}>
              DDL 복사
            </button>
          </div>
          <pre className="ddl-body">{detail?.ddl ?? "불러오는 중…"}</pre>
        </div>
      ) : error ? (
        <div className="message error">
          <div className="message-title">{error}</div>
          <div className="message-sub">필터를 고친 뒤 Enter를 누르거나 새로고침하세요.</div>
        </div>
      ) : !result ? (
        <div className="pane-empty">{loading ? "불러오는 중…" : ""}</div>
      ) : (
        <ResultView
          ref={grid}
          driver={driver}
          exportName={tab.table}
          columns={columns}
          rows={rows}
          rowOffset={query.offset}
          editable={editable}
          editableCol={(c) => columns[c].kind !== "bin"}
          keyCols={keyCols}
          cellClass={(r, c) => (r < base.length ? (edits.get(r)?.has(c) ? "mod" : undefined) : inserted[r - base.length]?.[c] !== undefined ? "mod" : undefined)}
          rowClass={(r) => (r >= base.length ? "new" : deleted.has(r) ? "del" : undefined)}
          onEdit={setCell}
          sort={sortIdx >= 0 ? { col: sortIdx, dir: query.order!.dir } : null}
          onSort={(c) => {
            const name = columns[c].name;
            const cur = query.order?.name === name ? query.order.dir : null;
            void requery({ order: cur === null ? { name, dir: "asc" } : cur === "asc" ? { name, dir: "desc" } : null, offset: 0 });
          }}
          headerTitle={(c) => {
            const info = columnInfo?.find((x) => x.name === columns[c].name);
            if (!info) return `${columns[c].name}  ${columns[c].typeName}`;
            return [
              `${info.name}  ${info.type}${info.nullable ? "" : "  NOT NULL"}`,
              info.default !== null ? `기본값: ${info.default}` : "",
              info.extra,
              info.comment,
            ]
              .filter(Boolean)
              .join("\n");
          }}
          menu={menu}
          footer={
            <>
              <button className="tb" title="이전 페이지" disabled={loading || query.offset === 0} onClick={() => void requery({ offset: Math.max(0, query.offset - PAGE_SIZE) })}>
                ◀
              </button>
              <span className="foot-text">
                {base.length ? `${(query.offset + 1).toLocaleString()}–${(query.offset + base.length).toLocaleString()}` : "0"}행
                {total !== null ? ` / ${Number(total).toLocaleString()}` : ""}
              </span>
              <button className="tb" title="다음 페이지" disabled={loading || !hasMore} onClick={() => void requery({ offset: query.offset + PAGE_SIZE })}>
                ▶
              </button>
              {total === null && (
                <button className="tb" title="COUNT(*) 실행" onClick={() => void count()}>
                  전체 행 수
                </button>
              )}
              <span className="foot-text dim">
                {loading ? "불러오는 중…" : formatDuration(result.elapsedMs)}
                {readOnlyReason ? ` · ${readOnlyReason}` : ""}
              </span>
            </>
          }
        />
      )}
    </div>
  );
}
