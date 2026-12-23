import { useMemo, useState } from "react";
import { rpc, toApiError } from "./api";
import type { ConnectionConfig } from "./api";
import { qualified } from "./sql";
import { COLORS, useStore } from "./store";
import { Icon, copyText, openMenu } from "./ui";

export function Sidebar() {
  const connections = useStore((s) => s.connections);
  const conn = useStore((s) => s.conn);
  const expanded = useStore((s) => s.expanded);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState("");
  const st = useStore.getState();
  const needle = filter.trim().toLowerCase();

  const expandConnection = async (c: ConnectionConfig, open?: boolean) => {
    const key = `c:${c.id}`;
    const willOpen = open ?? !expanded[key];
    st.toggle(key, willOpen);
    if (willOpen) {
      try {
        await st.connect(c.id);
      } catch (e) {
        st.toast(`${c.name}: ${toApiError(e).message}`, "error");
      }
    }
  };

  const expandSchema = async (c: ConnectionConfig, schema: string) => {
    const key = `s:${c.id}:${schema}`;
    const willOpen = !expanded[key];
    st.toggle(key, willOpen);
    if (willOpen) {
      try {
        await st.loadSchema(c.id, schema);
      } catch (e) {
        st.toast(toApiError(e).message, "error");
      }
    }
  };

  const removeConnection = async (c: ConnectionConfig) => {
    const ok = await st.ask({ title: "연결 삭제", body: `"${c.name}" 연결과 저장된 비밀번호를 삭제합니다.`, confirmLabel: "삭제", danger: true });
    if (!ok) return;
    useStore.getState().tabs.filter((t) => t.connId === c.id).forEach((t) => st.closeTab(t.id));
    await rpc("conn_delete", { id: c.id });
    await st.reloadConnections();
  };

  const nodes = useMemo(() => {
    const out: React.ReactNode[] = [];
    for (const c of connections) {
      const cs = conn[c.id];
      const open = !!expanded[`c:${c.id}`];
      const color = COLORS[c.color];
      const key = `c:${c.id}`;
      out.push(
        <div
          key={key}
          className={"node" + (selected === key ? " selected" : "")}
          style={{ paddingLeft: 4 }}
          onClick={() => setSelected(key)}
          onDoubleClick={() => void expandConnection(c)}
          onContextMenu={(e) => {
            setSelected(key);
            openMenu(e, [
              { label: "새 콘솔", hint: "⌘T", onClick: () => st.openConsole(c.id) },
              { label: "새로고침", onClick: () => void st.connect(c.id, true).then(() => st.toggle(key, true)).catch((err) => st.toast(toApiError(err).message, "error")) },
              { label: "연결 끊기", disabled: !cs, onClick: () => void st.disconnect(c.id) },
              { separator: true },
              { label: "연결 편집…", onClick: () => st.setDialog({ kind: "connection", config: c }) },
              { label: "연결 복제…", onClick: () => st.setDialog({ kind: "connection", config: { ...c, id: "", name: `${c.name} 복사본` } }) },
              { label: "연결 삭제", danger: true, onClick: () => void removeConnection(c) },
            ]);
          }}
        >
          <span className={"twisty" + (open ? " open" : "")} onClick={(e) => { e.stopPropagation(); void expandConnection(c); }}>
            <Icon name="chevron" />
          </span>
          <span className="node-icon" style={color ? { color } : undefined}>
            <Icon name="db" />
          </span>
          <span className="node-label">{c.name}</span>
          {c.readOnly && (
            <span className="node-tag" title="읽기 전용">
              <Icon name="lock" />
            </span>
          )}
          <span className="node-dim">{c.driver === "mysql" ? "MySQL" : "PG"}</span>
          <button className="node-action" title="새 콘솔" onClick={(e) => { e.stopPropagation(); st.openConsole(c.id); }}>
            <Icon name="console" />
          </button>
        </div>,
      );
      if (!open) continue;
      if (!cs || cs.status === "loading") {
        out.push(<div key={key + ":l"} className="node-note" style={{ paddingLeft: 40 }}>연결 중…</div>);
        continue;
      }
      if (cs.status === "error") {
        out.push(
          <div key={key + ":e"} className="node-note error" style={{ paddingLeft: 40 }} title={cs.error}>
            {cs.error}
            <button className="link" onClick={() => void st.connect(c.id, true).catch(() => {})}>다시 시도</button>
          </div>,
        );
        continue;
      }
      for (const s of cs.schemas) {
        const sKey = `s:${c.id}:${s.name}`;
        const sOpen = !!expanded[sKey];
        const objects = cs.objects[s.name];
        out.push(
          <div
            key={sKey}
            className={"node" + (selected === sKey ? " selected" : "") + (s.system ? " dim" : "")}
            style={{ paddingLeft: 20 }}
            onClick={() => setSelected(sKey)}
            onDoubleClick={() => void expandSchema(c, s.name)}
            onContextMenu={(e) => {
              setSelected(sKey);
              openMenu(e, [
                { label: "여기서 새 콘솔", onClick: () => st.openConsole(c.id, s.name) },
                { label: "새로고침", onClick: () => void st.loadSchema(c.id, s.name, true).catch((err) => st.toast(toApiError(err).message, "error")) },
                { label: "이름 복사", onClick: () => void copyText(s.name) },
              ]);
            }}
          >
            <span className={"twisty" + (sOpen ? " open" : "")} onClick={(e) => { e.stopPropagation(); void expandSchema(c, s.name); }}>
              <Icon name="chevron" />
            </span>
            <span className="node-icon">
              <Icon name="schema" />
            </span>
            <span className="node-label">{s.name}</span>
            {objects && <span className="node-dim">{objects.length}</span>}
          </div>,
        );
        if (!sOpen) continue;
        if (!objects) {
          out.push(
            <div key={sKey + ":l"} className="node-note" style={{ paddingLeft: 56 }}>
              {cs.schemaStatus[s.name] === "error" ? "불러오지 못했습니다" : "불러오는 중…"}
            </div>,
          );
          continue;
        }
        const shown = needle ? objects.filter((o) => o.name.toLowerCase().includes(needle)) : objects;
        if (needle && !shown.length) continue;
        for (const o of shown) {
          const tKey = `t:${c.id}:${s.name}:${o.name}`;
          const tOpen = !!expanded[tKey];
          out.push(
            <div
              key={tKey}
              className={"node" + (selected === tKey ? " selected" : "")}
              style={{ paddingLeft: 36 }}
              title={o.comment || undefined}
              onClick={() => setSelected(tKey)}
              onDoubleClick={() => st.openTable(c.id, s.name, o.name)}
              onContextMenu={(e) => {
                setSelected(tKey);
                const name = qualified(c.driver, s.name, o.name);
                openMenu(e, [
                  { label: "데이터 열기", onClick: () => st.openTable(c.id, s.name, o.name) },
                  { label: "콘솔에서 SELECT", onClick: () => st.openConsole(c.id, s.name, `SELECT * FROM ${name}\nWHERE 1 = 1\nLIMIT 100;\n`) },
                  { separator: true },
                  { label: "이름 복사", onClick: () => void copyText(o.name) },
                  { label: "전체 이름 복사", onClick: () => void copyText(name) },
                  {
                    label: "DDL 복사",
                    onClick: () =>
                      void rpc<{ ddl: string }>("meta_table", { connId: c.id, schema: s.name, table: o.name })
                        .then((d) => copyText(d.ddl))
                        .then(() => st.toast("DDL을 복사했습니다", "ok"))
                        .catch((err) => st.toast(toApiError(err).message, "error")),
                  },
                ]);
              }}
            >
              <span className={"twisty" + (tOpen ? " open" : "")} onClick={(e) => { e.stopPropagation(); st.toggle(tKey); }}>
                <Icon name="chevron" />
              </span>
              <span className={"node-icon " + o.kind}>
                <Icon name={o.kind === "view" ? "view" : "table"} />
              </span>
              <span className="node-label">{o.name}</span>
              {o.comment && o.comment !== "VIEW" && <span className="node-dim">{o.comment}</span>}
            </div>,
          );
          if (!tOpen) continue;
          for (const col of cs.columns[s.name]?.[o.name] ?? []) {
            out.push(
              <div
                key={`${tKey}:${col.name}`}
                className="node col"
                style={{ paddingLeft: 68 }}
                title={[col.comment, col.default !== null ? `기본값: ${col.default}` : "", col.extra].filter(Boolean).join("\n") || undefined}
                onContextMenu={(e) => openMenu(e, [{ label: "이름 복사", onClick: () => void copyText(col.name) }])}
              >
                <span className={"node-icon" + (col.key === "PRI" ? " key" : "")}>
                  <Icon name={col.key === "PRI" ? "key" : "column"} />
                </span>
                <span className="node-label">{col.name}</span>
                <span className="node-dim">
                  {col.type}
                  {col.nullable ? "" : " NOT NULL"}
                </span>
              </div>,
            );
          }
        }
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connections, conn, expanded, needle, selected]);

  return (
    <div className="sidebar">
      <div className="sidebar-head">
        <span className="sidebar-title">데이터베이스</span>
        <button className="tb" title="연결 추가" onClick={() => st.setDialog({ kind: "connection", config: null })}>
          <Icon name="plus" />
        </button>
        <button className="tb" title="IntelliJ/DataGrip 데이터 소스 가져오기" onClick={() => st.setDialog({ kind: "import" })}>
          <Icon name="import" />
        </button>
        <button className="tb" title="테이블 찾기 (⌘P)" onClick={() => st.setDialog({ kind: "quickOpen" })}>
          <Icon name="search" />
        </button>
      </div>
      <input className="sidebar-filter" placeholder="테이블 이름 필터" spellCheck={false} value={filter} onChange={(e) => setFilter(e.target.value)} />
      <div className="tree" onContextMenu={(e) => e.preventDefault()}>
        {connections.length === 0 ? (
          <div className="tree-empty">
            <p>등록된 연결이 없습니다.</p>
            <button className="btn primary" onClick={() => st.setDialog({ kind: "connection", config: null })}>
              연결 추가
            </button>
            <button className="btn" onClick={() => st.setDialog({ kind: "import" })}>
              IntelliJ에서 가져오기
            </button>
          </div>
        ) : (
          nodes
        )}
      </div>
    </div>
  );
}
