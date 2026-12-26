import { create } from "zustand";
import { rpc, toApiError } from "./api";
import type { ColumnInfo, ConnectionConfig, DbObject, SchemaInfo } from "./api";

export interface ConnState {
  status: "idle" | "loading" | "ready" | "error";
  error?: string;
  schemas: SchemaInfo[];
  objects: Record<string, DbObject[]>;
  columns: Record<string, Record<string, ColumnInfo[]>>;
  schemaStatus: Record<string, "loading" | "ready" | "error">;
}

export interface ConsoleTabDef {
  id: string;
  kind: "console";
  connId: string;
  schema: string;
  title: string;
  sql: string;
}

export interface TableTabDef {
  id: string;
  kind: "table";
  connId: string;
  schema: string;
  table: string;
  title: string;
}

export type TabDef = ConsoleTabDef | TableTabDef;

export interface Toast {
  id: number;
  kind: "info" | "error" | "ok";
  text: string;
}

export interface ConfirmRequest {
  title: string;
  body: string;
  detail?: string;
  /** Shows a button that copies `detail`; only for a detail that holds the complete SQL. */
  copyDetail?: boolean;
  confirmLabel?: string;
  danger?: boolean;
  resolve: (ok: boolean) => void;
}

export type Dialog =
  | { kind: "connection"; config: ConnectionConfig | null }
  | { kind: "import" }
  | { kind: "quickOpen" }
  | { kind: "history"; connId: string; onPick: (sql: string) => void }
  | null;

interface State {
  connections: ConnectionConfig[];
  conn: Record<string, ConnState>;
  expanded: Record<string, boolean>;
  tabs: TabDef[];
  activeTabId: string | null;
  sidebarWidth: number;
  dialog: Dialog;
  confirm: ConfirmRequest | null;
  toasts: Toast[];
  loaded: boolean;

  init(): Promise<void>;
  reloadConnections(): Promise<void>;
  connect(connId: string, force?: boolean): Promise<void>;
  disconnect(connId: string): Promise<void>;
  loadSchema(connId: string, schema: string, force?: boolean): Promise<void>;
  toggle(key: string, open?: boolean): void;
  openConsole(connId: string, schema?: string, sql?: string): void;
  openTable(connId: string, schema: string, table: string): void;
  closeTab(id: string): void;
  activate(id: string): void;
  patchTab(id: string, patch: Partial<ConsoleTabDef>): void;
  moveTab(delta: number): void;
  setSidebarWidth(w: number): void;
  setDialog(d: Dialog): void;
  toast(text: string, kind?: Toast["kind"]): void;
  dismissToast(id: number): void;
  ask(req: Omit<ConfirmRequest, "resolve">): Promise<boolean>;
  settleConfirm(ok: boolean): void;
}

const emptyConn = (): ConnState => ({ status: "idle", schemas: [], objects: {}, columns: {}, schemaStatus: {} });

let toastSeq = 1;
const newId = () => crypto.randomUUID();

export const useStore = create<State>((set, get) => ({
  connections: [],
  conn: {},
  expanded: {},
  tabs: [],
  activeTabId: null,
  sidebarWidth: 280,
  dialog: null,
  confirm: null,
  toasts: [],
  loaded: false,

  async init() {
    const connections = await rpc<ConnectionConfig[]>("conn_list");
    const saved = await rpc<{
      tabs?: TabDef[];
      activeTabId?: string | null;
      sidebarWidth?: number;
      expanded?: Record<string, boolean>;
    } | null>("kv_get", { key: "workspace" }).catch(() => null);
    const ids = new Set(connections.map((c) => c.id));
    const tabs = (saved?.tabs ?? []).filter((t) => ids.has(t.connId));
    set({
      connections,
      tabs,
      activeTabId: tabs.some((t) => t.id === saved?.activeTabId) ? saved!.activeTabId! : (tabs[0]?.id ?? null),
      sidebarWidth: saved?.sidebarWidth ?? 280,
      // Connection nodes start collapsed so that launching the app never opens a connection by itself.
      expanded: Object.fromEntries(Object.entries(saved?.expanded ?? {}).filter(([k]) => !k.startsWith("c:"))),
      loaded: true,
    });
  },

  async reloadConnections() {
    set({ connections: await rpc<ConnectionConfig[]>("conn_list") });
  },

  async connect(connId, force) {
    const cur = get().conn[connId];
    if (!force && cur && (cur.status === "loading" || cur.status === "ready")) return;
    const base = force ? emptyConn() : (cur ?? emptyConn());
    set((s) => ({ conn: { ...s.conn, [connId]: { ...base, status: "loading", error: undefined } } }));
    try {
      const schemas = await rpc<SchemaInfo[]>("meta_schemas", { connId });
      set((s) => ({ conn: { ...s.conn, [connId]: { ...(s.conn[connId] ?? emptyConn()), status: "ready", schemas } } }));
      const current = schemas.find((x) => x.current);
      if (current) {
        get().toggle(`s:${connId}:${current.name}`, true);
        void get().loadSchema(connId, current.name);
      }
    } catch (e) {
      const message = toApiError(e).message;
      set((s) => ({ conn: { ...s.conn, [connId]: { ...emptyConn(), status: "error", error: message } } }));
      throw e;
    }
  },

  async disconnect(connId) {
    await rpc("conn_disconnect", { connId }).catch(() => {});
    set((s) => {
      const conn = { ...s.conn };
      delete conn[connId];
      return { conn, expanded: { ...s.expanded, [`c:${connId}`]: false } };
    });
  },

  async loadSchema(connId, schema, force) {
    const cur = get().conn[connId];
    const status = cur?.schemaStatus[schema];
    if (!force && (status === "loading" || status === "ready")) return;
    const mark = (st: "loading" | "ready" | "error", extra?: Partial<ConnState>) =>
      set((s) => {
        const c = s.conn[connId] ?? emptyConn();
        return {
          conn: { ...s.conn, [connId]: { ...c, ...extra, schemaStatus: { ...c.schemaStatus, [schema]: st } } },
        };
      });
    mark("loading");
    try {
      const [objects, cols] = await Promise.all([
        rpc<DbObject[]>("meta_objects", { connId, schema }),
        rpc<ColumnInfo[]>("meta_columns", { connId, schema }),
      ]);
      const byTable: Record<string, ColumnInfo[]> = {};
      for (const c of cols) (byTable[c.table] ??= []).push(c);
      const c = get().conn[connId] ?? emptyConn();
      mark("ready", {
        objects: { ...c.objects, [schema]: objects },
        columns: { ...c.columns, [schema]: byTable },
      });
    } catch (e) {
      mark("error");
      throw e;
    }
  },

  toggle(key, open) {
    set((s) => ({ expanded: { ...s.expanded, [key]: open ?? !s.expanded[key] } }));
  },

  openConsole(connId, schema, sql) {
    const cfg = get().connections.find((c) => c.id === connId);
    if (!cfg) return;
    const count = get().tabs.filter((t) => t.kind === "console" && t.connId === connId).length;
    const tab: ConsoleTabDef = {
      id: newId(),
      kind: "console",
      connId,
      schema: schema ?? cfg.database ?? "",
      title: count ? `${cfg.name} (${count + 1})` : cfg.name,
      sql: sql ?? "",
    };
    set((s) => ({ tabs: [...s.tabs, tab], activeTabId: tab.id }));
  },

  openTable(connId, schema, table) {
    const existing = get().tabs.find(
      (t) => t.kind === "table" && t.connId === connId && t.schema === schema && t.table === table,
    );
    if (existing) {
      set({ activeTabId: existing.id });
      return;
    }
    const tab: TableTabDef = { id: newId(), kind: "table", connId, schema, table, title: table };
    set((s) => ({ tabs: [...s.tabs, tab], activeTabId: tab.id }));
  },

  closeTab(id) {
    set((s) => {
      const idx = s.tabs.findIndex((t) => t.id === id);
      if (idx < 0) return s;
      const tabs = s.tabs.filter((t) => t.id !== id);
      const activeTabId = s.activeTabId === id ? (tabs[Math.min(idx, tabs.length - 1)]?.id ?? null) : s.activeTabId;
      return { tabs, activeTabId };
    });
  },

  activate(id) {
    set({ activeTabId: id });
  },

  patchTab(id, patch) {
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === id && t.kind === "console" ? { ...t, ...patch } : t)) }));
  },

  moveTab(delta) {
    const { tabs, activeTabId } = get();
    if (!tabs.length) return;
    const idx = tabs.findIndex((t) => t.id === activeTabId);
    set({ activeTabId: tabs[(idx + delta + tabs.length) % tabs.length].id });
  },

  setSidebarWidth(w) {
    set({ sidebarWidth: Math.max(180, Math.min(600, w)) });
  },

  setDialog(dialog) {
    set({ dialog });
  },

  toast(text, kind = "info") {
    const id = toastSeq++;
    set((s) => ({ toasts: [...s.toasts.slice(-3), { id, kind, text }] }));
    setTimeout(() => get().dismissToast(id), kind === "error" ? 8000 : 3500);
  },

  dismissToast(id) {
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },

  ask(req) {
    return new Promise<boolean>((resolve) => set({ confirm: { ...req, resolve } }));
  },

  settleConfirm(ok) {
    const c = get().confirm;
    set({ confirm: null });
    c?.resolve(ok);
  },
}));

// Persist the workspace (open tabs, console text, layout) shortly after it changes.
let saveTimer: ReturnType<typeof setTimeout> | undefined;
useStore.subscribe((s, prev) => {
  if (!s.loaded) return;
  if (s.tabs === prev.tabs && s.activeTabId === prev.activeTabId && s.sidebarWidth === prev.sidebarWidth && s.expanded === prev.expanded) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const { tabs, activeTabId, sidebarWidth, expanded } = useStore.getState();
    const keep: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(expanded)) if (v && !k.startsWith("t:")) keep[k] = true;
    void rpc("kv_set", { key: "workspace", value: { tabs, activeTabId, sidebarWidth, expanded: keep } }).catch(() => {});
  }, 600);
});

export function connectionOf(connId: string): ConnectionConfig | undefined {
  return useStore.getState().connections.find((c) => c.id === connId);
}

export const COLORS: Record<string, string> = {
  red: "#e5484d",
  orange: "#f08c2e",
  yellow: "#d9b300",
  green: "#3fb950",
  blue: "#4c8dff",
  purple: "#a371f7",
};
