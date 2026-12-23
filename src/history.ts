import { rpc } from "./api";

export interface HistoryEntry {
  sql: string;
  at: number;
  ms: number;
  ok: boolean;
}

const MAX_ENTRIES = 300;
const cache = new Map<string, HistoryEntry[]>();

const key = (connId: string) => `history-${connId}`;

export async function loadHistory(connId: string): Promise<HistoryEntry[]> {
  const hit = cache.get(connId);
  if (hit) return hit;
  const saved = await rpc<HistoryEntry[] | null>("kv_get", { key: key(connId) }).catch(() => null);
  const list = Array.isArray(saved) ? saved : [];
  cache.set(connId, list);
  return list;
}

export async function addHistory(connId: string, entry: HistoryEntry): Promise<void> {
  const list = await loadHistory(connId);
  if (list[0]?.sql === entry.sql) list.shift();
  list.unshift(entry);
  if (list.length > MAX_ENTRIES) list.length = MAX_ENTRIES;
  void rpc("kv_set", { key: key(connId), value: list }).catch(() => {});
}
