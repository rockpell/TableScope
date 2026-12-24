import { useEffect } from "react";
import { toApiError } from "./api";
import { ConsoleTab } from "./ConsoleTab";
import { ConfirmDialog, ConnectionDialog, HistoryDialog, ImportDialog, QuickOpen } from "./dialogs";
import { Sidebar } from "./Sidebar";
import { COLORS, useStore } from "./store";
import { TableTab } from "./TableTab";
import { Icon, MenuHost, Toasts, openMenu, useDrag } from "./ui";

export default function App() {
  const loaded = useStore((s) => s.loaded);
  const tabs = useStore((s) => s.tabs);
  const activeTabId = useStore((s) => s.activeTabId);
  const connections = useStore((s) => s.connections);
  const sidebarWidth = useStore((s) => s.sidebarWidth);
  const dialog = useStore((s) => s.dialog);
  const st = useStore.getState();
  const dragSidebar = useDrag((dx) => st.setSidebarWidth(useStore.getState().sidebarWidth + dx));

  useEffect(() => {
    void st.init().catch((e) => st.toast(toApiError(e).message, "error"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const s = useStore.getState();
      const key = e.key.toLowerCase();
      const active = s.tabs.find((t) => t.id === s.activeTabId);
      if (key === "w") {
        e.preventDefault();
        if (s.activeTabId) s.closeTab(s.activeTabId);
      } else if (key === "t" || (e.shiftKey && key === "l")) {
        e.preventDefault();
        const connId = active?.connId ?? s.connections[0]?.id;
        if (connId) s.openConsole(connId, active?.schema);
        else s.setDialog({ kind: "connection", config: null });
      } else if (key === "p" || key === "o") {
        e.preventDefault();
        s.setDialog({ kind: "quickOpen" });
      } else if (e.shiftKey && (e.key === "]" || e.key === "}")) {
        e.preventDefault();
        s.moveTab(1);
      } else if (e.shiftKey && (e.key === "[" || e.key === "{")) {
        e.preventDefault();
        s.moveTab(-1);
      }
    };
    const onCtrlTab = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key === "Tab") {
        e.preventDefault();
        useStore.getState().moveTab(e.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("keydown", onCtrlTab, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keydown", onCtrlTab, true);
    };
  }, []);

  if (!loaded) return <div className="boot" />;

  return (
    <div className="app" onContextMenu={(e) => { if (!(e.target as HTMLElement).closest("input, textarea, .cm-content, pre")) e.preventDefault(); }}>
      <div style={{ width: sidebarWidth, flex: "none", display: "flex", minHeight: 0 }}>
        <Sidebar />
      </div>
      <div className="split-v" onMouseDown={dragSidebar} />
      <div className="main">
        <div className="tabs">
          {tabs.map((t) => {
            const cfg = connections.find((c) => c.id === t.connId);
            const color = cfg ? COLORS[cfg.color] : undefined;
            return (
              <div
                key={t.id}
                className={"tab" + (t.id === activeTabId ? " on" : "")}
                style={color ? { boxShadow: `inset 0 2px 0 ${color}` } : undefined}
                title={cfg ? `${cfg.name} · ${t.schema}` : undefined}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    st.closeTab(t.id);
                  } else if (e.button === 0) st.activate(t.id);
                }}
                onContextMenu={(e) =>
                  openMenu(e, [
                    { label: "닫기", hint: "⌘W", onClick: () => st.closeTab(t.id) },
                    { label: "다른 탭 모두 닫기", onClick: () => useStore.getState().tabs.filter((x) => x.id !== t.id).forEach((x) => st.closeTab(x.id)) },
                    { label: "모두 닫기", onClick: () => useStore.getState().tabs.forEach((x) => st.closeTab(x.id)) },
                  ])
                }
              >
                <span className="tab-icon">
                  <Icon name={t.kind === "console" ? "console" : "table"} />
                </span>
                <span className="tab-title">{t.title}</span>
                <button
                  className="tab-close"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => st.closeTab(t.id)}
                >
                  <Icon name="close" />
                </button>
              </div>
            );
          })}
        </div>
        <div className="panes">
          {tabs.length === 0 && (
            <div className="welcome">
              <h1>TableScope</h1>
              <table>
                <tbody>
                  <tr><td>연결을 더블 클릭</td><td>스키마 펼치기</td></tr>
                  <tr><td>테이블을 더블 클릭</td><td>데이터 열기 / 편집</td></tr>
                  <tr><td><kbd>⌘T</kbd></td><td>새 콘솔</td></tr>
                  <tr><td><kbd>⌘↵</kbd></td><td>커서가 있는 문장 또는 선택 영역 실행 / 그리드 변경 제출</td></tr>
                  <tr><td><kbd>⌘P</kbd></td><td>테이블 찾기</td></tr>
                  <tr><td><kbd>⌥⌘L</kbd></td><td>SQL 정렬</td></tr>
                  <tr><td><kbd>⌘W</kbd></td><td>탭 닫기</td></tr>
                </tbody>
              </table>
            </div>
          )}
          {tabs.map((t) =>
            t.kind === "console" ? (
              <ConsoleTab key={t.id} tab={t} active={t.id === activeTabId} />
            ) : (
              <TableTab key={t.id} tab={t} active={t.id === activeTabId} />
            ),
          )}
        </div>
      </div>
      {dialog?.kind === "connection" && <ConnectionDialog key={dialog.config?.id ?? "new"} initial={dialog.config} />}
      {dialog?.kind === "import" && <ImportDialog />}
      {dialog?.kind === "quickOpen" && <QuickOpen />}
      {dialog?.kind === "history" && <HistoryDialog connId={dialog.connId} onPick={dialog.onPick} />}
      <ConfirmDialog />
      <MenuHost />
      <Toasts />
    </div>
  );
}
