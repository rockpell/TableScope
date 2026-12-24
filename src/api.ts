import { invoke } from "@tauri-apps/api/core";

export type Driver = "mysql" | "postgres";

export interface ConnectionConfig {
  id: string;
  name: string;
  driver: Driver;
  host: string;
  port: number;
  user: string;
  database: string;
  ssl: string;
  readOnly: boolean;
  color: string;
  group: string;
  ssh: SshConfig;
}

/** Reaches the database through a bastion host with the system ssh client. */
export interface SshConfig {
  enabled: boolean;
  host: string;
  /** 0 leaves the port to ssh. */
  port: number;
  user: string;
  keyPath: string;
}

export const noSsh = (): SshConfig => ({ enabled: false, host: "", port: 0, user: "", keyPath: "" });

export type Cell = string | null;
export type ColumnKind = "num" | "text" | "date" | "json" | "bin" | "bool";

export interface ColumnMeta {
  name: string;
  typeName: string;
  kind: ColumnKind;
  /** Schema, table and column the value was read from; empty for expressions. */
  schema: string;
  table: string;
  orgName: string;
}

export interface QueryResult {
  hasRows: boolean;
  columns: ColumnMeta[];
  rows: Cell[][];
  affectedRows: number;
  lastInsertId: number | null;
  elapsedMs: number;
  truncated: boolean;
  info: string;
  reconnected: boolean;
}

export interface ApiError {
  message: string;
  code?: string;
  position?: number;
}

export interface SchemaInfo {
  name: string;
  system: boolean;
  current: boolean;
}

export interface DbObject {
  name: string;
  kind: "table" | "view";
  comment: string;
  rows: string | null;
}

export interface ColumnInfo {
  table: string;
  name: string;
  type: string;
  nullable: boolean;
  key: string;
  default: string | null;
  extra: string;
  comment: string;
}

export interface TableDetail {
  ddl: string;
  primaryKey: string[];
  indexes: { name: string; unique: boolean; columns: string[] }[];
}

export type RowChange =
  | { op: "update"; key: [string, Cell][]; set: [string, Cell][] }
  | { op: "insert"; set: [string, Cell][] }
  | { op: "delete"; key: [string, Cell][] };

const inTauri = "__TAURI_INTERNALS__" in window;
const DEV_BRIDGE = "http://127.0.0.1:1430/rpc";

export function toApiError(e: unknown): ApiError {
  if (e && typeof e === "object" && "message" in e) return e as ApiError;
  return { message: String(e) };
}

/** Single entry point to the backend. In a plain browser it talks to the dev bridge instead. */
export async function rpc<T = unknown>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  if (inTauri) {
    try {
      return await invoke<T>("rpc", { cmd, args });
    } catch (e) {
      throw toApiError(e);
    }
  }
  let res: Response;
  try {
    res = await fetch(DEV_BRIDGE, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cmd, args }),
    });
  } catch {
    throw { message: "개발 브리지(127.0.0.1:1430)에 연결할 수 없습니다" } satisfies ApiError;
  }
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = { message: text };
  }
  if (!res.ok) throw toApiError(body);
  return body as T;
}
