//! MySQL driver layer.

use crate::model::*;
use crate::sqlutil::quote_mysql_ident as q;
use mysql_async::consts::{ColumnFlags, ColumnType};
use mysql_async::prelude::*;
use mysql_async::{Conn, Opts, OptsBuilder, Params, Pool, PoolConstraints, PoolOpts, Row, SslOpts, Value};
use serde_json::{Value as J, json};
use std::time::{Duration, Instant};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Binary cells are rendered as hex up to this many bytes.
const BIN_PREVIEW_BYTES: usize = 4096;

pub fn map_err(e: mysql_async::Error) -> AppError {
    match e {
        mysql_async::Error::Server(s) => AppError {
            message: format!("[{}][{}] {}", s.code, s.state, s.message),
            code: Some(s.code.to_string()),
            position: None,
        },
        other => AppError::msg(other.to_string()),
    }
}

fn build_opts(cfg: &ConnectionConfig, password: &str, database: Option<&str>, tls: bool) -> OptsBuilder {
    let db = database.filter(|d| !d.is_empty()).or(Some(cfg.database.as_str()).filter(|d| !d.is_empty()));
    let mut init = Vec::new();
    if cfg.read_only {
        init.push("SET SESSION TRANSACTION READ ONLY".to_string());
    }
    let mut b = OptsBuilder::default()
        .ip_or_hostname(cfg.host.clone())
        .tcp_port(cfg.port)
        .user(Some(cfg.user.clone()))
        .pass(Some(password.to_string()))
        .db_name(db.map(|s| s.to_string()))
        .prefer_socket(false)
        .client_found_rows(true)
        .tcp_keepalive(Some(Duration::from_secs(60)))
        .stmt_cache_size(16usize)
        .init(init);
    if tls {
        b = b.ssl_opts(
            SslOpts::default()
                .with_danger_accept_invalid_certs(true)
                .with_danger_skip_domain_validation(true),
        );
    }
    b
}

async fn connect_with(opts: OptsBuilder) -> Result<Conn, mysql_async::Error> {
    match tokio::time::timeout(CONNECT_TIMEOUT, Conn::new(Opts::from(opts))).await {
        Ok(r) => r,
        Err(_) => Err(mysql_async::Error::Other(
            format!("연결 시간 초과 ({}초)", CONNECT_TIMEOUT.as_secs()).into(),
        )),
    }
}

/// Opens a connection and reports whether TLS ended up being used.
pub async fn connect(cfg: &ConnectionConfig, password: &str, database: Option<&str>) -> AppResult<(Conn, bool)> {
    match cfg.ssl.as_str() {
        "disabled" => Ok((connect_with(build_opts(cfg, password, database, false)).await.map_err(map_err)?, false)),
        "required" => Ok((connect_with(build_opts(cfg, password, database, true)).await.map_err(map_err)?, true)),
        _ => match connect_with(build_opts(cfg, password, database, true)).await {
            Ok(c) => Ok((c, true)),
            // Authentication and similar server-side failures would repeat without TLS.
            Err(e @ mysql_async::Error::Server(_)) => Err(map_err(e)),
            Err(_) => Ok((connect_with(build_opts(cfg, password, database, false)).await.map_err(map_err)?, false)),
        },
    }
}

pub fn pool(cfg: &ConnectionConfig, password: &str, tls: bool) -> Pool {
    let pool_opts = PoolOpts::default()
        .with_constraints(PoolConstraints::new(0, 4).unwrap())
        .with_inactive_connection_ttl(Duration::from_secs(120))
        .with_reset_connection(false);
    Pool::new(Opts::from(build_opts(cfg, password, None, tls).pool_opts(pool_opts)))
}

pub async fn kill_query(cfg: &ConnectionConfig, password: &str, conn_id: u32) -> AppResult<()> {
    let (mut conn, _) = connect(cfg, password, None).await?;
    let r = conn.query_drop(format!("KILL QUERY {conn_id}")).await.map_err(map_err);
    let _ = conn.disconnect().await;
    r
}

pub fn value_to_string(v: Value) -> Option<String> {
    match v {
        Value::NULL => None,
        Value::Bytes(b) => Some(String::from_utf8_lossy(&b).into_owned()),
        Value::Int(i) => Some(i.to_string()),
        Value::UInt(u) => Some(u.to_string()),
        Value::Float(f) => Some(f.to_string()),
        Value::Double(d) => Some(d.to_string()),
        Value::Date(y, mo, d, h, mi, s, us) => Some(if us > 0 {
            format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02}.{us:06}")
        } else {
            format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02}")
        }),
        Value::Time(neg, d, h, m, s, us) => {
            let sign = if neg { "-" } else { "" };
            let hours = d * 24 + u32::from(h);
            Some(if us > 0 {
                format!("{sign}{hours:02}:{m:02}:{s:02}.{us:06}")
            } else {
                format!("{sign}{hours:02}:{m:02}:{s:02}")
            })
        }
    }
}

fn hex(bytes: &[u8]) -> String {
    let shown = &bytes[..bytes.len().min(BIN_PREVIEW_BYTES)];
    let mut s = String::with_capacity(2 + shown.len() * 2 + 16);
    s.push_str("0x");
    for b in shown {
        s.push_str(&format!("{b:02X}"));
    }
    if bytes.len() > shown.len() {
        s.push_str(&format!("… ({} bytes)", bytes.len()));
    }
    s
}

fn column_kind(t: ColumnType, binary: bool) -> &'static str {
    use ColumnType::*;
    match t {
        MYSQL_TYPE_TINY | MYSQL_TYPE_SHORT | MYSQL_TYPE_LONG | MYSQL_TYPE_LONGLONG | MYSQL_TYPE_INT24
        | MYSQL_TYPE_FLOAT | MYSQL_TYPE_DOUBLE | MYSQL_TYPE_DECIMAL | MYSQL_TYPE_NEWDECIMAL
        | MYSQL_TYPE_YEAR | MYSQL_TYPE_BIT => "num",
        MYSQL_TYPE_DATE | MYSQL_TYPE_NEWDATE | MYSQL_TYPE_DATETIME | MYSQL_TYPE_DATETIME2
        | MYSQL_TYPE_TIMESTAMP | MYSQL_TYPE_TIMESTAMP2 | MYSQL_TYPE_TIME | MYSQL_TYPE_TIME2 => "date",
        MYSQL_TYPE_JSON => "json",
        MYSQL_TYPE_GEOMETRY => "bin",
        MYSQL_TYPE_TINY_BLOB | MYSQL_TYPE_MEDIUM_BLOB | MYSQL_TYPE_LONG_BLOB | MYSQL_TYPE_BLOB if binary => "bin",
        _ => "text",
    }
}

fn type_name(t: ColumnType, flags: ColumnFlags, binary: bool) -> String {
    use ColumnType::*;
    let base = match t {
        MYSQL_TYPE_TINY => "tinyint",
        MYSQL_TYPE_SHORT => "smallint",
        MYSQL_TYPE_LONG => "int",
        MYSQL_TYPE_LONGLONG => "bigint",
        MYSQL_TYPE_INT24 => "mediumint",
        MYSQL_TYPE_FLOAT => "float",
        MYSQL_TYPE_DOUBLE => "double",
        MYSQL_TYPE_DECIMAL | MYSQL_TYPE_NEWDECIMAL => "decimal",
        MYSQL_TYPE_YEAR => "year",
        MYSQL_TYPE_BIT => "bit",
        MYSQL_TYPE_DATE | MYSQL_TYPE_NEWDATE => "date",
        MYSQL_TYPE_DATETIME | MYSQL_TYPE_DATETIME2 => "datetime",
        MYSQL_TYPE_TIMESTAMP | MYSQL_TYPE_TIMESTAMP2 => "timestamp",
        MYSQL_TYPE_TIME | MYSQL_TYPE_TIME2 => "time",
        MYSQL_TYPE_JSON => "json",
        MYSQL_TYPE_GEOMETRY => "geometry",
        MYSQL_TYPE_ENUM => "enum",
        MYSQL_TYPE_SET => "set",
        MYSQL_TYPE_TINY_BLOB | MYSQL_TYPE_MEDIUM_BLOB | MYSQL_TYPE_LONG_BLOB | MYSQL_TYPE_BLOB => {
            if binary { "blob" } else { "text" }
        }
        MYSQL_TYPE_VARCHAR | MYSQL_TYPE_VAR_STRING => {
            if binary { "varbinary" } else { "varchar" }
        }
        MYSQL_TYPE_STRING => {
            if flags.contains(ColumnFlags::ENUM_FLAG) {
                "enum"
            } else if flags.contains(ColumnFlags::SET_FLAG) {
                "set"
            } else if binary {
                "binary"
            } else {
                "char"
            }
        }
        MYSQL_TYPE_NULL => "null",
        _ => "unknown",
    };
    if flags.contains(ColumnFlags::UNSIGNED_FLAG) && column_kind(t, binary) == "num" && t != MYSQL_TYPE_BIT {
        format!("{base} unsigned")
    } else {
        base.to_string()
    }
}

fn looks_like_text(bytes: &[u8]) -> bool {
    match std::str::from_utf8(bytes) {
        Ok(s) => !s.chars().any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t')),
        Err(_) => false,
    }
}

fn cell(v: Value, t: ColumnType, binary: bool) -> J {
    match v {
        Value::NULL => J::Null,
        Value::Bytes(b) => {
            if t == ColumnType::MYSQL_TYPE_BIT {
                if b.len() <= 8 {
                    let n = b.iter().fold(0u64, |acc, x| (acc << 8) | u64::from(*x));
                    return J::String(n.to_string());
                }
                return J::String(hex(&b));
            }
            if t == ColumnType::MYSQL_TYPE_GEOMETRY || (binary && !looks_like_text(&b)) {
                return J::String(hex(&b));
            }
            match String::from_utf8(b) {
                Ok(s) => J::String(s),
                Err(e) => J::String(String::from_utf8_lossy(e.as_bytes()).into_owned()),
            }
        }
        other => value_to_string(other).map(J::String).unwrap_or(J::Null),
    }
}

/// Runs one statement over the text protocol and returns at most `max_rows` rows of the first
/// result set. When more rows are pending, the running statement is killed so the remaining
/// rows never have to cross the network.
pub async fn run_query(
    conn: &mut Conn,
    sql: &str,
    max_rows: usize,
    killer: Option<(&ConnectionConfig, &str)>,
) -> AppResult<QueryResult> {
    let started = Instant::now();
    let conn_id = conn.id();
    let mut out = QueryResult::default();
    let mut result = conn.query_iter(sql).await.map_err(map_err)?;
    let columns = result.columns();
    let mut meta: Vec<(ColumnType, bool)> = Vec::new();
    if let Some(cols) = columns.as_ref().filter(|c| !c.is_empty()) {
        out.has_rows = true;
        for c in cols.iter() {
            let binary = c.character_set() == 63;
            meta.push((c.column_type(), binary));
            out.columns.push(ColumnMeta {
                name: c.name_str().into_owned(),
                type_name: type_name(c.column_type(), c.flags(), binary),
                kind: column_kind(c.column_type(), binary),
                schema: c.schema_str().into_owned(),
                table: c.org_table_str().into_owned(),
                org_name: c.org_name_str().into_owned(),
            });
        }
        let mut overflow = false;
        loop {
            match result.next().await {
                Ok(Some(row)) => {
                    if out.rows.len() >= max_rows {
                        overflow = true;
                        break;
                    }
                    let values: Vec<Value> = row.unwrap();
                    out.rows.push(
                        values.into_iter().zip(meta.iter()).map(|(v, (t, bin))| cell(v, *t, *bin)).collect(),
                    );
                }
                Ok(None) => break,
                Err(e) => return Err(map_err(e)),
            }
        }
        if overflow {
            out.truncated = true;
            if let Some((cfg, password)) = killer {
                let _ = kill_query(cfg, password, conn_id).await;
            }
            // Drains whatever the server had already buffered; ends early with error 1317.
            let _ = result.drop_result().await;
            out.elapsed_ms = started.elapsed().as_millis() as u64;
            return Ok(out);
        }
    } else {
        out.affected_rows = result.affected_rows();
        out.last_insert_id = result.last_insert_id().filter(|id| *id != 0);
        out.info = result.info().into_owned();
    }
    result.drop_result().await.map_err(map_err)?;
    out.elapsed_ms = started.elapsed().as_millis() as u64;
    Ok(out)
}

async fn fetch(conn: &mut Conn, sql: &str, params: Vec<String>) -> AppResult<Vec<Vec<Option<String>>>> {
    let rows: Vec<Row> = if params.is_empty() {
        conn.query(sql).await.map_err(map_err)?
    } else {
        let p = Params::Positional(params.into_iter().map(Value::from).collect());
        conn.exec(sql, p).await.map_err(map_err)?
    };
    Ok(rows.into_iter().map(|r| r.unwrap().into_iter().map(value_to_string).collect()).collect())
}

fn s(v: &Option<String>) -> String {
    v.clone().unwrap_or_default()
}

pub async fn server_version(conn: &mut Conn) -> AppResult<String> {
    let rows = fetch(conn, "SELECT VERSION()", vec![]).await?;
    Ok(format!("MySQL {}", rows.first().map(|r| s(&r[0])).unwrap_or_default()))
}

pub async fn schemas(conn: &mut Conn) -> AppResult<J> {
    let rows = fetch(conn, "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME", vec![]).await?;
    let current = fetch(conn, "SELECT DATABASE()", vec![]).await?;
    let current = current.first().map(|r| s(&r[0])).unwrap_or_default();
    Ok(J::Array(
        rows.iter()
            .map(|r| {
                let name = s(&r[0]);
                let system = matches!(name.as_str(), "information_schema" | "mysql" | "performance_schema" | "sys");
                json!({ "name": name, "system": system, "current": name == current })
            })
            .collect(),
    ))
}

pub async fn objects(conn: &mut Conn, schema: &str) -> AppResult<J> {
    let rows = fetch(
        conn,
        "SELECT TABLE_NAME, TABLE_TYPE, TABLE_COMMENT, TABLE_ROWS FROM information_schema.TABLES \
         WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME",
        vec![schema.to_string()],
    )
    .await?;
    Ok(J::Array(
        rows.iter()
            .map(|r| {
                let kind = if s(&r[1]).contains("VIEW") { "view" } else { "table" };
                json!({ "name": s(&r[0]), "kind": kind, "comment": s(&r[2]), "rows": r[3] })
            })
            .collect(),
    ))
}

pub async fn columns(conn: &mut Conn, schema: &str) -> AppResult<J> {
    let rows = fetch(
        conn,
        "SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT, EXTRA, COLUMN_COMMENT \
         FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION",
        vec![schema.to_string()],
    )
    .await?;
    Ok(J::Array(
        rows.iter()
            .map(|r| {
                json!({
                    "table": s(&r[0]), "name": s(&r[1]), "type": s(&r[2]), "nullable": s(&r[3]) == "YES",
                    "key": s(&r[4]), "default": r[5], "extra": s(&r[6]), "comment": s(&r[7]),
                })
            })
            .collect(),
    ))
}

pub async fn table_detail(conn: &mut Conn, schema: &str, table: &str) -> AppResult<J> {
    let ddl_rows = fetch(conn, &format!("SHOW CREATE TABLE {}.{}", q(schema), q(table)), vec![]).await?;
    let ddl = ddl_rows.first().and_then(|r| r.get(1)).map(s).unwrap_or_default();
    let idx = fetch(
        conn,
        "SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME FROM information_schema.STATISTICS \
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX",
        vec![schema.to_string(), table.to_string()],
    )
    .await?;
    let mut indexes: Vec<(String, bool, Vec<String>)> = Vec::new();
    for r in &idx {
        let name = s(&r[0]);
        match indexes.last_mut() {
            Some(last) if last.0 == name => last.2.push(s(&r[2])),
            _ => indexes.push((name, s(&r[1]) == "0", vec![s(&r[2])])),
        }
    }
    let primary: Vec<String> = indexes.iter().find(|i| i.0 == "PRIMARY").map(|i| i.2.clone()).unwrap_or_default();
    Ok(json!({
        "ddl": ddl,
        "primaryKey": primary,
        "indexes": indexes.iter().map(|(n, u, c)| json!({ "name": n, "unique": u, "columns": c })).collect::<Vec<_>>(),
    }))
}

fn where_key(key: &[(String, Option<String>)], params: &mut Vec<Value>) -> AppResult<String> {
    if key.is_empty() {
        return Err(AppError::msg("기본 키가 없어 행을 특정할 수 없습니다"));
    }
    let mut parts = Vec::new();
    for (col, val) in key {
        parts.push(format!("{} <=> ?", q(col)));
        params.push(val.clone().map(Value::from).unwrap_or(Value::NULL));
    }
    Ok(parts.join(" AND "))
}

/// Applies row edits in one transaction. Every UPDATE/DELETE must hit exactly one row.
pub async fn apply_changes(conn: &mut Conn, schema: &str, table: &str, changes: &[RowChange]) -> AppResult<u64> {
    let target = format!("{}.{}", q(schema), q(table));
    conn.query_drop("START TRANSACTION").await.map_err(map_err)?;
    let mut total = 0u64;
    let outcome: AppResult<()> = async {
        for change in changes {
            let mut params: Vec<Value> = Vec::new();
            let (sql, exactly_one) = match change {
                RowChange::Update { key, set } => {
                    let assigns: Vec<String> = set
                        .iter()
                        .map(|(col, val)| {
                            params.push(val.clone().map(Value::from).unwrap_or(Value::NULL));
                            format!("{} = ?", q(col))
                        })
                        .collect();
                    let w = where_key(key, &mut params)?;
                    (format!("UPDATE {target} SET {} WHERE {w}", assigns.join(", ")), true)
                }
                RowChange::Delete { key } => {
                    let w = where_key(key, &mut params)?;
                    (format!("DELETE FROM {target} WHERE {w}"), true)
                }
                RowChange::Insert { set } => {
                    if set.is_empty() {
                        (format!("INSERT INTO {target} () VALUES ()"), false)
                    } else {
                        let cols: Vec<String> = set.iter().map(|(c, _)| q(c)).collect();
                        let marks: Vec<&str> = set.iter().map(|_| "?").collect();
                        for (_, val) in set {
                            params.push(val.clone().map(Value::from).unwrap_or(Value::NULL));
                        }
                        (format!("INSERT INTO {target} ({}) VALUES ({})", cols.join(", "), marks.join(", ")), false)
                    }
                }
            };
            let p = if params.is_empty() { Params::Empty } else { Params::Positional(params) };
            conn.exec_drop(sql.as_str(), p).await.map_err(map_err)?;
            let affected = conn.affected_rows();
            if exactly_one && affected != 1 {
                return Err(AppError::msg(format!(
                    "행 1개가 아니라 {affected}개가 대상이 되어 전체 변경을 취소했습니다: {sql}"
                )));
            }
            total += affected;
        }
        Ok(())
    }
    .await;
    match outcome {
        Ok(()) => {
            conn.query_drop("COMMIT").await.map_err(map_err)?;
            Ok(total)
        }
        Err(e) => {
            let _ = conn.query_drop("ROLLBACK").await;
            Err(e)
        }
    }
}
