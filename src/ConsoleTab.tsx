import { useEffect, useMemo, useRef, useState } from "react";
import { rpc, toApiError } from "./api";
import type { ApiError, QueryResult, RowChange } from "./api";
import { EditableResult } from "./EditableResult";
import type { CellDiff, CellEdits, EditRecord } from "./EditableResult";
import { SqlEditor } from "./editor";
import type { EditorHandle, EditorMeta } from "./editor";
import { addHistory } from "./history";
import { dangerOf, formatDuration, isDdl, splitStatements, topWords } from "./sql";
import { COLORS, useStore } from "./store";
import type { ConsoleTabDef } from "./store";
import { Icon, copyText, useDrag } from "./ui";

interface Entry {
  id: number;
  sql: string;
  /** When the statement started (epoch ms). */
  at: number;
  result?: QueryResult;
  error?: ApiError;
  /** Row limit the statement ran with, reused when the result is reloaded after an edit. */
  maxRows: number;
  /** Cell edits not yet submitted: row index -> column index -> new value. */
  edits: CellEdits;
  /** Present on the record of a grid-edit submission; `sql` then holds the generated UPDATEs. */
  apply?: { table: string; diffs: CellDiff[]; affectedRows: number | null; ms: number };
}

/** The statements of one press of "run", kept in memory so earlier results can be looked at again. */
interface Run {
  id: number;
  at: number;
  entries: Entry[];
}

const NO_EDITS: CellEdits = new Map();
const MAX_RUNS = 10;
/** Older runs are dropped once the kept results exceed this many cells in total. */
const MAX_KEPT_CELLS = 2_000_000;
let runSeq = 1;

const cellsOf = (run: Run) => run.entries.reduce((n, e) => n + (e.result ? e.result.rows.length * e.result.columns.length : 0), 0);

/** Drops the oldest runs over the limits. The newest run and runs with unsubmitted edits stay. */
function trimRuns(runs: Run[]): Run[] {
  const kept: Run[] = [];
  let cells = 0;
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i];
    const size = cellsOf(run);
    const pinned = i === runs.length - 1 || run.entries.some((e) => e.edits.size > 0);
    if (pinned || (kept.length < MAX_RUNS && cells + size <= MAX_KEPT_CELLS)) {
      kept.unshift(run);
      cells += size;
    }
  }
  return kept;
}

const clock = (at: number) => {
  const d = new Date(at);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
};
const shown = (v: string | null) => (v === null ? "NULL" : v.length > 120 ? v.slice(0, 120) + "…" : v);

let entrySeq = 1;
const ROW_LIMITS = [500, 1000, 5000, 20000, 200000];
const EMPTY_META: EditorMeta = { objects: {}, columns: {} };

export function ConsoleTab({ tab, active }: { tab: ConsoleTabDef; active: boolean }) {
  const cfg = useStore((s) => s.connections.find((c) => c.id === tab.connId));
  const connState = useStore((s) => s.conn[tab.connId]);
  const { patchTab, toast, ask, connect, loadSchema, setDialog } = useStore.getState();
  const editor = useRef<EditorHandle>(null);
  const session = useRef<{ id: string; schema: string } | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [activeRun, setActiveRun] = useState(0);
  const [activeEntry, setActiveEntry] = useState(0);
  const [running, setRunning] = useState(false);
  const [manualTx, setManualTx] = useState(false);
  const [maxRows, setMaxRows] = useState(500);
  const [editorH, setEditorH] = useState(260);
  const drag = useDrag((_, dy) => setEditorH((h) => Math.max(80, Math.min(window.innerHeight - 220, h + dy))));
  const driver = cfg?.driver ?? "mysql";

  const meta = useMemo<EditorMeta>(
    () => (connState ? { objects: connState.objects, columns: connState.columns } : EMPTY_META),
    [connState?.objects, connState?.columns], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // Metadata for completion is loaded the first time the tab is shown.
  const metaRequested = useRef("");
  useEffect(() => {
    if (!active || !cfg) return;
    const want = `${tab.connId}:${tab.schema}`;
    if (metaRequested.current === want) return;
    metaRequested.current = want;
    void (async () => {
      try {
        await connect(tab.connId);
        if (tab.schema) await loadSchema(tab.connId, tab.schema);
      } catch {
        // The sidebar shows the connection error; completion simply stays empty.
      }
    })();
  }, [active, tab.connId, tab.schema, cfg, connect, loadSchema]);

  useEffect(() => {
    if (active) editor.current?.focus();
  }, [active]);

  useEffect(
    () => () => {
      if (session.current) void rpc("session_close", { sessionId: session.current.id }).catch(() => {});
    },
    [],
  );

  const closeSession = () => {
    if (session.current) void rpc("session_close", { sessionId: session.current.id }).catch(() => {});
    session.current = null;
    setManualTx(false);
  };

  const ensureSession = async (): Promise<string> => {
    if (session.current && session.current.schema === tab.schema) return session.current.id;
    closeSession();
    const { sessionId } = await rpc<{ sessionId: string }>("session_open", { connId: tab.connId, schema: tab.schema });
    session.current = { id: sessionId, schema: tab.schema };
    return sessionId;
  };

  const run = async () => {
    if (running || !editor.current) return;
    const target = editor.current.runTarget();
    const statements = splitStatements(target.text, driver);
    if (!statements.length) return;
    for (const s of statements) {
      const danger = dangerOf(s.text, driver);
      if (danger) {
        const ok = await ask({ title: "실행 확인", body: danger, detail: s.text.slice(0, 800), confirmLabel: "실행", danger: true });
        if (!ok) return;
      }
    }
    setRunning(true);
    const runId = runSeq++;
    const runAt = Date.now();
    let count = 0;
    // Entries are appended one by one so edits made to an earlier result of this run are kept.
    const push = (entry: Entry) => {
      const index = count++;
      setRuns((prev) => {
        const run = prev.find((r) => r.id === runId);
        return run ? prev.map((r) => (r.id === runId ? { ...r, entries: [...r.entries, entry] } : r)) : trimRuns([...prev, { id: runId, at: runAt, entries: [entry] }]);
      });
      setActiveRun(runId);
      setActiveEntry(index);
    };
    let schemaChanged = false;
    try {
      const sessionId = await ensureSession();
      for (const s of statements) {
        const started = performance.now();
        const at = Date.now();
        try {
          const result = await rpc<QueryResult>("query_run", { sessionId, sql: s.text, maxRows });
          push({ id: entrySeq++, sql: s.text, at, result, maxRows, edits: NO_EDITS });
          if (result.reconnected) toast("연결이 끊겨 다시 연결했습니다. 세션 변수와 트랜잭션은 초기화되었습니다");
          if (isDdl(s.text, driver)) schemaChanged = true;
          void addHistory(tab.connId, { sql: s.text, at: Date.now(), ms: result.elapsedMs, ok: true });
          const words = topWords(s.text, driver);
          if (driver === "mysql" && words[0] === "use") {
            const m = /^\s*use\s+`?([^`;\s]+)`?/i.exec(s.text);
            if (m) {
              session.current = { id: sessionId, schema: m[1] };
              patchTab(tab.id, { schema: m[1] });
            }
          }
        } catch (e) {
          push({ id: entrySeq++, sql: s.text, at, error: toApiError(e), maxRows, edits: NO_EDITS });
          void addHistory(tab.connId, { sql: s.text, at: Date.now(), ms: Math.round(performance.now() - started), ok: false });
          break;
        }
      }
    } catch (e) {
      push({ id: entrySeq++, sql: statements[0].text, at: Date.now(), error: toApiError(e), maxRows, edits: NO_EDITS });
    }
    setRunning(false);
    if (schemaChanged && tab.schema) void loadSchema(tab.connId, tab.schema, true).catch(() => {});
  };

  const patchEntry = (id: number, patch: Partial<Entry>) =>
    setRuns((prev) => prev.map((r) => (r.entries.some((e) => e.id === id) ? { ...r, entries: r.entries.map((e) => (e.id === id ? { ...e, ...patch } : e)) } : r)));

  /**
   * Writes edited result cells back, leaves a record of what was written next to the result, then
   * runs the statement again to show what the table holds now.
   */
  const applyEdits = async (entry: Entry, changes: RowChange[], record: EditRecord) => {
    setRunning(true);
    const at = Date.now();
    const started = performance.now();
    const log = (outcome: { affectedRows: number } | { error: ApiError }) => {
      const ms = Math.round(performance.now() - started);
      const affectedRows = "affectedRows" in outcome ? outcome.affectedRows : null;
      const logged: Entry = {
        id: entrySeq++,
        sql: record.sql,
        at,
        maxRows: entry.maxRows,
        edits: NO_EDITS,
        error: "error" in outcome ? outcome.error : undefined,
        apply: { table: record.table, diffs: record.diffs, affectedRows, ms },
      };
      setRuns((prev) => prev.map((r) => (r.entries.some((e) => e.id === entry.id) ? { ...r, entries: [...r.entries, logged] } : r)));
      void addHistory(tab.connId, { sql: record.sql, at, ms, ok: affectedRows !== null, source: "edit" });
    };
    try {
      const sessionId = await ensureSession();
      let applied: { affectedRows: number };
      try {
        applied = await rpc<{ affectedRows: number }>("table_apply", { sessionId, schema: record.schema, table: record.table, changes });
      } catch (e) {
        log({ error: toApiError(e) });
        throw e;
      }
      log(applied);
      toast(`${applied.affectedRows}행을 반영했습니다`, "ok");
      try {
        const result = await rpc<QueryResult>("query_run", { sessionId, sql: entry.sql, maxRows: entry.maxRows });
        patchEntry(entry.id, { result, edits: NO_EDITS });
      } catch (e) {
        // The write went through; keep the grid and tell the user it no longer reflects the table.
        patchEntry(entry.id, { edits: NO_EDITS });
        toast(`반영은 됐지만 결과를 다시 불러오지 못했습니다: ${toApiError(e).message}`, "error");
      }
    } finally {
      setRunning(false);
    }
  };

  const cancel = () => {
    if (session.current) void rpc("query_cancel", { sessionId: session.current.id }).catch((e) => toast(toApiError(e).message, "error"));
  };

  const tx = async (action: "manual" | "auto" | "commit" | "rollback") => {
    try {
      const sessionId = await ensureSession();
      const r = await rpc<{ manual: boolean }>("session_tx", { sessionId, action });
      setManualTx(r.manual);
      if (action === "commit") toast("커밋했습니다", "ok");
      if (action === "rollback") toast("롤백했습니다", "ok");
    } catch (e) {
      toast(toApiError(e).message, "error");
    }
  };

  const changeSchema = async (schema: string) => {
    if (manualTx && !(await ask({ title: "스키마 변경", body: "세션을 새로 열기 때문에 커밋하지 않은 변경은 롤백됩니다.", confirmLabel: "변경", danger: true }))) return;
    closeSession();
    patchTab(tab.id, { schema });
  };

  if (!cfg) return <div className="pane-empty">연결이 삭제되었습니다</div>;

  const shownRun = runs.find((r) => r.id === activeRun) ?? runs[runs.length - 1];
  const entries = shownRun?.entries ?? [];
  const current = entries[Math.min(activeEntry, entries.length - 1)];
  const runLabel = (r: Run) => {
    const first = r.entries[0]?.sql.replace(/\s+/g, " ").slice(0, 40) ?? "";
    const more = r.entries.filter((e) => !e.apply).length - 1;
    const unsaved = r.entries.some((e) => e.edits.size > 0);
    return `${clock(r.at)} · ${first}${more > 0 ? ` 외 ${more}문장` : ""}${unsaved ? " ●" : ""}`;
  };
  const schemas = connState?.schemas ?? [];
  const color = COLORS[cfg.color];

  return (
    <div className="pane" style={{ display: active ? "flex" : "none" }}>
      <div className="toolbar">
        {running ? (
          <button className="tb danger" title="실행 중지" onClick={cancel}>
            <Icon name="stop" /> 중지
          </button>
        ) : (
          <button className="tb run" title="실행 (⌘↵) — 선택 영역 또는 커서가 있는 문장" onClick={() => void run()}>
            <Icon name="play" /> 실행
          </button>
        )}
        <span className="tb-sep" />
        <select className="tb-select" title="트랜잭션 모드" value={manualTx ? "manual" : "auto"} onChange={(e) => void tx(e.target.value as "manual" | "auto")} disabled={running}>
          <option value="auto">Tx: 자동 커밋</option>
          <option value="manual">Tx: 수동</option>
        </select>
        {manualTx && (
          <>
            <button className="tb ok" title="커밋" disabled={running} onClick={() => void tx("commit")}>
              <Icon name="check" /> 커밋
            </button>
            <button className="tb" title="롤백" disabled={running} onClick={() => void tx("rollback")}>
              <Icon name="undo" /> 롤백
            </button>
          </>
        )}
        <span className="tb-sep" />
        <select className="tb-select" title="가져올 최대 행 수" value={maxRows} onChange={(e) => setMaxRows(Number(e.target.value))}>
          {ROW_LIMITS.map((n) => (
            <option key={n} value={n}>
              최대 {n.toLocaleString()}행
            </option>
          ))}
        </select>
        <button className="tb" title="SQL 정렬 (⌥⌘L)" onClick={() => void editor.current?.format()}>
          <Icon name="format" /> 정렬
        </button>
        <button className="tb" title="실행 기록" onClick={() => setDialog({ kind: "history", connId: tab.connId, onPick: (sql) => editor.current?.insert(sql) })}>
          <Icon name="history" /> 기록
        </button>
        <span className="spacer" />
        {cfg.readOnly && (
          <span className="badge ro" title="읽기 전용 연결">
            <Icon name="lock" /> 읽기 전용
          </span>
        )}
        <span className="conn-chip" style={color ? { borderColor: color, color } : undefined}>
          {cfg.name}
        </span>
        <select className="tb-select" title="기본 스키마" value={tab.schema} onChange={(e) => void changeSchema(e.target.value)} disabled={running}>
          {!schemas.some((s) => s.name === tab.schema) && <option value={tab.schema}>{tab.schema || "(스키마 없음)"}</option>}
          {schemas.map((s) => (
            <option key={s.name} value={s.name}>
              {s.name}
            </option>
          ))}
        </select>
      </div>
      <div className="editor-wrap" style={runs.length ? { height: editorH, flex: "none" } : { flex: 1 }}>
        <SqlEditor ref={editor} value={tab.sql} driver={driver} schema={tab.schema} meta={meta} onChange={(sql) => patchTab(tab.id, { sql })} onRun={() => void run()} />
      </div>
      {shownRun && (
        <>
          <div className="split-h" onMouseDown={drag} />
          <div className="results">
            <div className="result-tabs">
              <select
                className="tb-select run-select"
                title={`이전 실행 결과 (이 콘솔에서 최근 ${MAX_RUNS}회, 앱을 끄면 사라짐)`}
                value={shownRun.id}
                onChange={(e) => {
                  setActiveRun(Number(e.target.value));
                  setActiveEntry(0);
                }}
              >
                {[...runs].reverse().map((r) => (
                  <option key={r.id} value={r.id}>
                    {runLabel(r)}
                  </option>
                ))}
              </select>
              {entries.map((e, i) => (
                <button key={e.id} className={"result-tab" + (e === current ? " on" : "") + (e.error ? " err" : "")} onClick={() => setActiveEntry(i)} title={e.sql}>
                  {e.apply ? (e.error ? "반영 실패" : "반영") : e.error ? "오류" : e.result?.hasRows ? "결과" : "완료"} {i + 1}
                  {e.edits.size > 0 && " ●"}
                  <span className="result-tab-sql">{e.sql.replace(/\s+/g, " ").slice(0, 28)}</span>
                </button>
              ))}
              {running && <span className="running">실행 중…</span>}
            </div>
            {current?.apply && (
              <div className={"message" + (current.error ? " error" : "")}>
                <div className={"message-title" + (current.error ? "" : " ok")}>
                  {current.error ? current.error.message : `${current.apply.table} · ${current.apply.affectedRows?.toLocaleString()}행 반영 · ${formatDuration(current.apply.ms)}`}
                </div>
                <div className="message-sub">
                  {clock(current.at)} · 결과 그리드에서 제출
                  {current.error ? " · 반영되지 않았습니다 (전체 롤백)" : ""}
                </div>
                <table className="diff">
                  <thead>
                    <tr>
                      <th>행</th>
                      <th>컬럼</th>
                      <th>이전 값</th>
                      <th>{current.error ? "넣으려던 값" : "반영한 값"}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {current.apply.diffs.map((d, i) => (
                      <tr key={i}>
                        <td>{d.key}</td>
                        <td>{d.column}</td>
                        <td className={d.before === null ? "null" : ""}>{shown(d.before)}</td>
                        <td className={d.after === null ? "null" : ""}>{shown(d.after)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div className="message-actions">
                  <button className="btn" onClick={() => void copyText(current.sql).then(() => toast("SQL을 복사했습니다", "ok"))}>
                    SQL 복사
                  </button>
                </div>
                <pre className="message-sql">{current.sql}</pre>
              </div>
            )}
            {current?.error && !current.apply && (
              <div className="message error">
                <div className="message-title">{current.error.message}</div>
                {current.error.position != null && <div className="message-sub">위치: {current.error.position}번째 문자</div>}
                <pre className="message-sql">{current.sql}</pre>
              </div>
            )}
            {current?.result && !current.result.hasRows && !current.apply && (
              <div className="message">
                <div className="message-title ok">
                  {current.result.affectedRows.toLocaleString()}행 영향 · {formatDuration(current.result.elapsedMs)}
                </div>
                {current.result.info && <div className="message-sub">{current.result.info}</div>}
                {current.result.lastInsertId != null && <div className="message-sub">LAST_INSERT_ID: {current.result.lastInsertId}</div>}
                <pre className="message-sql">{current.sql}</pre>
              </div>
            )}
            {current?.result?.hasRows && (
              <EditableResult
                key={current.id}
                cfg={cfg}
                sql={current.sql}
                result={current.result}
                edits={current.edits}
                onEdits={(edits) => patchEntry(current.id, { edits })}
                onSubmit={(changes, record) => applyEdits(current, changes, record)}
                blocked={running ? "실행 중인 문장이 끝난 뒤 제출하세요" : manualTx ? "수동 트랜잭션 모드에서는 결과 편집을 제출할 수 없습니다. 자동 커밋으로 바꾸세요" : null}
                footer={
                  <span className="foot-text">
                    {clock(current.at)} · {current.result.rows.length.toLocaleString()}
                    {current.result.truncated ? "+" : ""}행 · {formatDuration(current.result.elapsedMs)}
                    {current.result.truncated && <span className="warn"> · 최대 행 수에서 잘렸습니다</span>}
                  </span>
                }
              />
            )}
          </div>
        </>
      )}
    </div>
  );
}
