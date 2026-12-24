import type { Cell, ColumnMeta, Driver } from "./api";

export interface Statement {
  /** Offset of the first non-space character. */
  start: number;
  /** Offset just past the last character, excluding the terminating semicolon. */
  end: number;
  /** Offset just past the terminating semicolon (or end of text). */
  sepEnd: number;
  text: string;
}

interface Scan {
  statements: Statement[];
}

function isWordChar(c: string) {
  return /[A-Za-z0-9_$]/.test(c);
}

/** Walks SQL text and reports semicolons and words that sit outside strings and comments. */
function scan(
  text: string,
  driver: Driver,
  onSemicolon: (pos: number) => void,
  onWord?: (word: string, depth: number, pos: number) => void,
) {
  const n = text.length;
  let i = 0;
  let depth = 0;
  while (i < n) {
    const c = text[i];
    const next = text[i + 1];
    if (c === "-" && next === "-") {
      while (i < n && text[i] !== "\n") i++;
    } else if (c === "#" && driver === "mysql") {
      while (i < n && text[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close < 0 ? n : close + 2;
    } else if (c === "'" || c === '"' || c === "`") {
      const backslash = driver === "mysql" && c !== "`";
      i++;
      while (i < n) {
        if (backslash && text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text[i] === c) {
          if (text[i + 1] === c) {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      i++;
    } else if (c === "$" && driver === "postgres") {
      const m = /^\$[A-Za-z_0-9]*\$/.exec(text.slice(i, i + 64));
      if (m) {
        const close = text.indexOf(m[0], i + m[0].length);
        i = close < 0 ? n : close + m[0].length;
      } else {
        i++;
      }
    } else if (c === "(") {
      depth++;
      i++;
    } else if (c === ")") {
      depth--;
      i++;
    } else if (c === ";") {
      onSemicolon(i);
      depth = 0;
      i++;
    } else if (/[A-Za-z_]/.test(c)) {
      const s = i;
      while (i < n && isWordChar(text[i])) i++;
      onWord?.(text.slice(s, i).toLowerCase(), depth, s);
    } else {
      i++;
    }
  }
}

export function splitStatements(text: string, driver: Driver): Statement[] {
  const out: Scan["statements"] = [];
  let from = 0;
  const push = (to: number, sepEnd: number) => {
    const raw = text.slice(from, to);
    const lead = raw.length - raw.trimStart().length;
    const body = raw.trim();
    if (body && hasCode(body, driver)) {
      out.push({ start: from + lead, end: from + lead + body.length, sepEnd, text: body });
    }
    from = sepEnd;
  };
  scan(text, driver, (pos) => push(pos, pos + 1));
  push(text.length, text.length);
  return out;
}

/** False when the text is only comments. */
function hasCode(text: string, driver: Driver): boolean {
  let found = false;
  scan(text, driver, () => {}, () => {
    found = true;
  });
  if (found) return true;
  // Statements without any word (e.g. `(1)`) are rare enough to treat as empty.
  return false;
}

/** The statement the caret is in, or the one right before it. */
export function statementAt(text: string, pos: number, driver: Driver): Statement | null {
  const all = splitStatements(text, driver);
  if (!all.length) return null;
  for (let i = 0; i < all.length; i++) {
    const s = all[i];
    if (pos <= s.sepEnd) {
      // Caret in the gap before a statement but on an earlier line: prefer the previous one.
      if (pos < s.start && i > 0 && !text.slice(all[i - 1].sepEnd, pos).includes("\n")) return all[i - 1];
      return s;
    }
  }
  return all[all.length - 1];
}

export function topWords(sql: string, driver: Driver): string[] {
  const words: string[] = [];
  scan(sql, driver, () => {}, (w, depth) => {
    if (depth <= 0) words.push(w);
  });
  return words;
}

/** Returns a warning when a statement is destructive enough to ask before running. */
export function dangerOf(sql: string, driver: Driver): string | null {
  const w = topWords(sql, driver);
  const first = w[0];
  if ((first === "update" || first === "delete") && !w.includes("where")) {
    return `WHERE 절이 없는 ${first.toUpperCase()} 문입니다. 테이블 전체에 적용됩니다.`;
  }
  if (first === "truncate") return "TRUNCATE 문입니다. 테이블의 모든 행이 삭제됩니다.";
  if (first === "drop") return `DROP ${(w[1] ?? "").toUpperCase()} 문입니다. 되돌릴 수 없습니다.`;
  return null;
}

export function isDdl(sql: string, driver: Driver): boolean {
  const first = topWords(sql, driver)[0];
  return first === "create" || first === "alter" || first === "drop" || first === "rename" || first === "truncate";
}

export function quoteIdent(driver: Driver, name: string): string {
  return driver === "mysql" ? "`" + name.replace(/`/g, "``") + "`" : '"' + name.replace(/"/g, '""') + '"';
}

export function qualified(driver: Driver, schema: string, table: string): string {
  return schema ? `${quoteIdent(driver, schema)}.${quoteIdent(driver, table)}` : quoteIdent(driver, table);
}

export function literal(driver: Driver, value: Cell, kind?: string): string {
  if (value === null) return "NULL";
  if (kind === "num" && /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(value)) return value;
  if (kind === "bool" && (value === "t" || value === "f")) return value === "t" ? "TRUE" : "FALSE";
  if (kind === "bin" && /^0x[0-9A-Fa-f]*$/.test(value)) {
    return driver === "mysql" ? value : `'\\x${value.slice(2)}'`;
  }
  const escaped = driver === "mysql" ? value.replace(/\\/g, "\\\\").replace(/'/g, "''") : value.replace(/'/g, "''");
  return `'${escaped}'`;
}

// ---- export formats ---------------------------------------------------------

function delimited(columns: ColumnMeta[], rows: Cell[][], sep: string, header: boolean): string {
  const esc = (v: Cell) => {
    if (v === null) return "";
    if (sep === ",") return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
    return v.replace(/\t/g, " ").replace(/\r?\n/g, " ");
  };
  const lines = rows.map((r) => r.map(esc).join(sep));
  if (header) lines.unshift(columns.map((c) => esc(c.name)).join(sep));
  return lines.join("\n");
}

export const toCsv = (c: ColumnMeta[], r: Cell[][]) => delimited(c, r, ",", true);
export const toTsv = (c: ColumnMeta[], r: Cell[][], header = true) => delimited(c, r, "\t", header);

export function toJson(columns: ColumnMeta[], rows: Cell[][]): string {
  const objects = rows.map((r) => {
    const o: Record<string, unknown> = {};
    columns.forEach((c, i) => {
      const v = r[i];
      if (v === null) o[c.name] = null;
      else if (c.kind === "num" && /^-?\d+(\.\d+)?$/.test(v) && Number.isSafeInteger(Math.trunc(Number(v)))) o[c.name] = Number(v);
      else if (c.kind === "bool") o[c.name] = v === "t" || v === "true" || v === "1";
      else if (c.kind === "json") {
        try {
          o[c.name] = JSON.parse(v);
        } catch {
          o[c.name] = v;
        }
      } else o[c.name] = v;
    });
    return o;
  });
  return JSON.stringify(objects, null, 2);
}

export function toInserts(driver: Driver, table: string, columns: ColumnMeta[], rows: Cell[][]): string {
  const cols = columns.map((c) => quoteIdent(driver, c.name)).join(", ");
  return rows
    .map((r) => `INSERT INTO ${table} (${cols}) VALUES (${r.map((v, i) => literal(driver, v, columns[i].kind)).join(", ")});`)
    .join("\n");
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`;
  return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
}

type Token = { kind: "word" | "ident" | "other"; text: string; depth: number };

function tokenize(sql: string, driver: Driver): Token[] {
  const out: Token[] = [];
  const n = sql.length;
  let i = 0;
  let depth = 0;
  while (i < n) {
    const c = sql[i];
    const next = sql[i + 1];
    if (/\s/.test(c)) {
      i++;
    } else if ((c === "-" && next === "-") || (c === "#" && driver === "mysql")) {
      while (i < n && sql[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      const close = sql.indexOf("*/", i + 2);
      i = close < 0 ? n : close + 2;
    } else if (c === "'" || c === '"' || c === "`") {
      const backslash = driver === "mysql" && c !== "`";
      i++;
      let text = "";
      while (i < n) {
        if (backslash && sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === c) {
          if (sql[i + 1] !== c) break;
          text += c;
          i += 2;
          continue;
        }
        text += sql[i];
        i++;
      }
      i++;
      const isIdent = c === "`" || (c === '"' && driver === "postgres");
      out.push({ kind: isIdent ? "ident" : "other", text: isIdent ? text : "'", depth });
    } else if (c === "$" && driver === "postgres" && /^\$[A-Za-z_]*\$/.test(sql.slice(i, i + 64))) {
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i, i + 64))![0];
      const close = sql.indexOf(tag, i + tag.length);
      i = close < 0 ? n : close + tag.length;
      out.push({ kind: "other", text: "'", depth });
    } else if (/[A-Za-z_\u0080-\uffff]/.test(c)) {
      const start = i;
      while (i < n && /[\w$\u0080-\uffff]/.test(sql[i])) i++;
      out.push({ kind: "word", text: sql.slice(start, i), depth });
    } else if (c === "(") {
      out.push({ kind: "other", text: c, depth });
      depth++;
      i++;
    } else if (c === ")") {
      depth--;
      out.push({ kind: "other", text: c, depth });
      i++;
    } else {
      out.push({ kind: "other", text: c, depth });
      i++;
    }
  }
  return out;
}

const NOT_ROW_PRESERVING = new Set(["union", "intersect", "except", "join", "straight_join", "group", "having", "distinct", "into"]);
const AFTER_TABLE = new Set(["where", "order", "limit", "offset", "fetch", "for", "lock", "window", "use", "force", "ignore", "tablesample"]);

/**
 * Returns the table of a plain `SELECT ... FROM one_table ...` statement. Returns null for joins,
 * subqueries in FROM, set operations, grouping and anything else where a result row may not be
 * exactly one row of one table — the cases in which writing an edited cell back would be a guess.
 */
export function singleTableOf(sql: string, driver: Driver): { schema: string | null; table: string } | null {
  const top = tokenize(sql, driver).filter((t) => t.depth === 0);
  const lower = (t: Token | undefined) => (t?.kind === "word" ? t.text.toLowerCase() : "");
  if (lower(top[0]) !== "select") return null;
  if (top.some((t) => NOT_ROW_PRESERVING.has(lower(t)))) return null;
  const froms = top.map((t, i) => (lower(t) === "from" ? i : -1)).filter((i) => i >= 0);
  if (froms.length !== 1) return null;
  let i = froms[0] + 1;
  const isName = (t: Token | undefined) => !!t && (t.kind === "ident" || (t.kind === "word" && !AFTER_TABLE.has(t.text.toLowerCase())));
  const nameOf = (t: Token) => (t.kind === "word" && driver === "postgres" ? t.text.toLowerCase() : t.text);
  if (!isName(top[i])) return null;
  let schema: string | null = null;
  let table = nameOf(top[i++]);
  if (top[i]?.text === "." && top[i].kind === "other") {
    if (!isName(top[i + 1])) return null;
    schema = table;
    table = nameOf(top[i + 1]);
    i += 2;
  }
  if (lower(top[i]) === "as") i++;
  if (isName(top[i]) && lower(top[i]) !== "as") i++;
  const rest = top[i];
  if (!rest || (rest.kind === "other" && rest.text === ";") || AFTER_TABLE.has(lower(rest))) return { schema, table };
  return null;
}
