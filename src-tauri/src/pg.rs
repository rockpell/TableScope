//! PostgreSQL driver layer.

use crate::model::*;
use crate::sqlutil::{quote_pg_ident as q, quote_pg_literal as lit};
use futures_util::StreamExt;
use native_tls::TlsConnector;
use postgres_native_tls::MakeTlsConnector;
use serde_json::{Value as J, json};
use std::time::{Duration, Instant};
use tokio_postgres::config::SslMode;
use tokio_postgres::error::ErrorPosition;
use tokio_postgres::{CancelToken, Client, Config, SimpleQueryMessage};

pub struct PgConn {
    pub client: Client,
    cancel: CancelToken,
    tls: MakeTlsConnector,
}

pub fn map_err(e: tokio_postgres::Error) -> AppError {
    if let Some(db) = e.as_db_error() {
        let mut message = format!("[{}] {}", db.code().code(), db.message());
        if let Some(d) = db.detail() {
            message.push_str(&format!("\n상세: {d}"));
        }
        if let Some(h) = db.hint() {
            message.push_str(&format!("\n힌트: {h}"));
        }
        let position = match db.position() {
            Some(ErrorPosition::Original(p)) => Some(*p),
            _ => None,
        };
        return AppError { message, code: Some(db.code().code().to_string()), position };
    }
    let mut message = e.to_string();
    let mut source = std::error::Error::source(&e);
    while let Some(s) = source {
        message.push_str(&format!(": {s}"));
        source = s.source();
    }
    AppError::msg(message)
}

fn tls_connector() -> AppResult<MakeTlsConnector> {
    let connector = TlsConnector::builder()
        .danger_accept_invalid_certs(true)
        .danger_accept_invalid_hostnames(true)
        .build()
        .map_err(|e| AppError::msg(format!("TLS 초기화 실패: {e}")))?;
    Ok(MakeTlsConnector::new(connector))
}

pub async fn connect(cfg: &ConnectionConfig, password: &str) -> AppResult<PgConn> {
    let mut config = Config::new();
    config
        .host(&cfg.host)
        .port(cfg.port)
        .user(&cfg.user)
        .password(password)
        .dbname(if cfg.database.is_empty() { "postgres" } else { &cfg.database })
        .application_name("TableScope")
        .connect_timeout(Duration::from_secs(10))
        .ssl_mode(match cfg.ssl.as_str() {
            "disabled" => SslMode::Disable,
            "required" => SslMode::Require,
            _ => SslMode::Prefer,
        });
    if cfg.read_only {
        config.options("-c default_transaction_read_only=on");
    }
    let tls = tls_connector()?;
    let (client, connection) = config.connect(tls.clone()).await.map_err(map_err)?;
    tokio::spawn(async move {
        let _ = connection.await;
    });
    let cancel = client.cancel_token();
    Ok(PgConn { client, cancel, tls })
}

impl PgConn {
    pub fn canceller(&self) -> (CancelToken, MakeTlsConnector) {
        (self.cancel.clone(), self.tls.clone())
    }
}

pub async fn cancel(token: CancelToken, tls: MakeTlsConnector) -> AppResult<()> {
    token.cancel_query(tls).await.map_err(map_err)
}

fn kind_of(type_name: &str) -> &'static str {
    match type_name {
        "int2" | "int4" | "int8" | "float4" | "float8" | "numeric" | "oid" | "money" => "num",
        "bool" => "bool",
        "json" | "jsonb" => "json",
        "bytea" => "bin",
        "date" | "time" | "timetz" | "timestamp" | "timestamptz" | "interval" => "date",
        _ => "text",
    }
}

/// Runs a statement over the simple query protocol so every value arrives as text.
/// Column types come from a separate Parse step, which is skipped when it fails.
/// Fills schema, table and column name for result columns that come straight from a table, which
/// is what lets the result grid write edits back. Failures leave the columns marked as expressions.
async fn resolve_origins(client: &Client, origins: &[(u32, i16)], columns: &mut [ColumnMeta]) {
    let mut oids: Vec<u32> = origins.iter().map(|o| o.0).filter(|oid| *oid != 0).collect();
    oids.sort_unstable();
    oids.dedup();
    if oids.is_empty() {
        return;
    }
    let rows = client
        .query(
            "SELECT a.attrelid, a.attnum, n.nspname::text, c.relname::text, a.attname::text \
             FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE a.attrelid = ANY($1) AND a.attnum > 0 AND NOT a.attisdropped",
            &[&oids],
        )
        .await;
    let Ok(rows) = rows else { return };
    let mut names: std::collections::HashMap<(u32, i16), (String, String, String)> = std::collections::HashMap::new();
    for r in rows {
        names.insert((r.get::<_, u32>(0), r.get::<_, i16>(1)), (r.get(2), r.get(3), r.get(4)));
    }
    for (col, origin) in columns.iter_mut().zip(origins) {
        if let Some((schema, table, name)) = names.get(origin) {
            col.schema = schema.clone();
            col.table = table.clone();
            col.org_name = name.clone();
        }
    }
}

pub async fn run_query(conn: &PgConn, sql: &str, max_rows: usize, describe: bool) -> AppResult<QueryResult> {
    let started = Instant::now();
    let mut out = QueryResult::default();
    let mut types: Vec<String> = Vec::new();
    // (table oid, attribute number) of each result column; 0 when it is not a plain table column.
    let mut origins: Vec<(u32, i16)> = Vec::new();
    if describe {
        if let Ok(stmt) = conn.client.prepare(sql).await {
            types = stmt.columns().iter().map(|c| c.type_().name().to_string()).collect();
            origins = stmt.columns().iter().map(|c| (c.table_oid().unwrap_or(0), c.column_id().unwrap_or(0))).collect();
        }
    }
    let stream = conn.client.simple_query_raw(sql).await.map_err(map_err)?;
    futures_util::pin_mut!(stream);
    let mut first_set_done = false;
    while let Some(msg) = stream.next().await {
        match msg.map_err(map_err)? {
            SimpleQueryMessage::RowDescription(cols) => {
                if !out.has_rows {
                    out.has_rows = true;
                    for (i, c) in cols.iter().enumerate() {
                        let type_name = types.get(i).cloned().unwrap_or_default();
                        out.columns.push(ColumnMeta {
                            name: c.name().to_string(),
                            kind: kind_of(&type_name),
                            type_name,
                            schema: String::new(),
                            table: String::new(),
                            org_name: c.name().to_string(),
                        });
                    }
                }
            }
            SimpleQueryMessage::Row(row) => {
                if first_set_done {
                    continue;
                }
                if out.rows.len() >= max_rows {
                    out.truncated = true;
                    let (token, tls) = conn.canceller();
                    let _ = cancel(token, tls).await;
                    while let Some(rest) = stream.next().await {
                        if rest.is_err() {
                            break;
                        }
                    }
                    break;
                }
                let mut cells = Vec::with_capacity(row.len());
                for i in 0..row.len() {
                    cells.push(match row.get(i) {
                        Some(v) => J::String(v.to_string()),
                        None => J::Null,
                    });
                }
                out.rows.push(cells);
            }
            SimpleQueryMessage::CommandComplete(n) => {
                if out.has_rows {
                    first_set_done = true;
                } else {
                    out.affected_rows += n;
                }
            }
            _ => {}
        }
    }
    if out.has_rows && origins.len() == out.columns.len() {
        resolve_origins(&conn.client, &origins, &mut out.columns).await;
    }
    out.elapsed_ms = started.elapsed().as_millis() as u64;
    Ok(out)
}

async fn fetch(client: &Client, sql: &str, params: &[&str]) -> AppResult<Vec<Vec<Option<String>>>> {
    let refs: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
        params.iter().map(|p| p as &(dyn tokio_postgres::types::ToSql + Sync)).collect();
    let rows = client.query(sql, &refs).await.map_err(map_err)?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let mut cells = Vec::with_capacity(row.len());
        for i in 0..row.len() {
            cells.push(row.try_get::<_, Option<String>>(i).map_err(map_err)?);
        }
        out.push(cells);
    }
    Ok(out)
}

fn s(v: &Option<String>) -> String {
    v.clone().unwrap_or_default()
}

pub async fn server_version(client: &Client) -> AppResult<String> {
    let rows = fetch(client, "SELECT current_setting('server_version')::text", &[]).await?;
    Ok(format!("PostgreSQL {}", rows.first().map(|r| s(&r[0])).unwrap_or_default()))
}

pub async fn schemas(client: &Client) -> AppResult<J> {
    let rows = fetch(
        client,
        "SELECT nspname::text, (nspname = current_schema())::text FROM pg_namespace \
         WHERE nspname !~ '^pg_(toast|temp)' \
         ORDER BY (nspname IN ('pg_catalog', 'information_schema')), nspname",
        &[],
    )
    .await?;
    Ok(J::Array(
        rows.iter()
            .map(|r| {
                let name = s(&r[0]);
                let system = matches!(name.as_str(), "pg_catalog" | "information_schema");
                json!({ "name": name, "system": system, "current": s(&r[1]) == "true" })
            })
            .collect(),
    ))
}

pub async fn objects(client: &Client, schema: &str) -> AppResult<J> {
    let rows = fetch(
        client,
        "SELECT c.relname::text, c.relkind::text, coalesce(obj_description(c.oid, 'pg_class'), '')::text, \
                CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint::text END \
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
         WHERE n.nspname = $1::text AND c.relkind IN ('r', 'p', 'v', 'm', 'f') ORDER BY c.relname",
        &[schema],
    )
    .await?;
    Ok(J::Array(
        rows.iter()
            .map(|r| {
                let kind = if matches!(s(&r[1]).as_str(), "v" | "m") { "view" } else { "table" };
                json!({ "name": s(&r[0]), "kind": kind, "comment": s(&r[2]), "rows": r[3] })
            })
            .collect(),
    ))
}

const COLUMNS_SQL: &str = "\
SELECT c.relname::text, a.attname::text, format_type(a.atttypid, a.atttypmod)::text, (NOT a.attnotnull)::text, \
       CASE WHEN pk.attnum IS NOT NULL THEN 'PRI' ELSE '' END::text, \
       pg_get_expr(d.adbin, d.adrelid)::text, \
       CASE WHEN a.attidentity <> '' THEN 'identity' WHEN a.attgenerated <> '' THEN 'generated' ELSE '' END::text, \
       coalesce(col_description(c.oid, a.attnum), '')::text \
FROM pg_attribute a \
JOIN pg_class c ON c.oid = a.attrelid \
JOIN pg_namespace n ON n.oid = c.relnamespace \
LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum \
LEFT JOIN (SELECT i.indrelid, unnest(i.indkey) AS attnum FROM pg_index i WHERE i.indisprimary) pk \
       ON pk.indrelid = a.attrelid AND pk.attnum = a.attnum \
WHERE n.nspname = $1::text AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND a.attnum > 0 AND NOT a.attisdropped";

fn column_json(r: &[Option<String>]) -> J {
    json!({
        "table": s(&r[0]), "name": s(&r[1]), "type": s(&r[2]), "nullable": s(&r[3]) == "true",
        "key": s(&r[4]), "default": r[5], "extra": s(&r[6]), "comment": s(&r[7]),
    })
}

pub async fn columns(client: &Client, schema: &str) -> AppResult<J> {
    let sql = format!("{COLUMNS_SQL} ORDER BY c.relname, a.attnum");
    let rows = fetch(client, &sql, &[schema]).await?;
    Ok(J::Array(rows.iter().map(|r| column_json(r)).collect()))
}

pub async fn table_detail(client: &Client, schema: &str, table: &str) -> AppResult<J> {
    let pk = fetch(
        client,
        "SELECT a.attname::text FROM pg_index i \
         JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace \
         CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) \
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum \
         WHERE i.indisprimary AND n.nspname = $1::text AND c.relname = $2::text ORDER BY k.ord",
        &[schema, table],
    )
    .await?;
    let primary: Vec<String> = pk.iter().map(|r| s(&r[0])).collect();
    let idx = fetch(
        client,
        "SELECT indexname::text, indexdef::text FROM pg_indexes \
         WHERE schemaname = $1::text AND tablename = $2::text ORDER BY indexname",
        &[schema, table],
    )
    .await?;
    let rel = fetch(
        client,
        "SELECT c.relkind::text, CASE WHEN c.relkind IN ('v', 'm') THEN pg_get_viewdef(c.oid, true) END::text, \
                coalesce(obj_description(c.oid, 'pg_class'), '')::text \
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
         WHERE n.nspname = $1::text AND c.relname = $2::text",
        &[schema, table],
    )
    .await?;
    let Some(rel) = rel.first() else {
        return Err(AppError::msg(format!("테이블을 찾을 수 없습니다: {schema}.{table}")));
    };
    let target = format!("{}.{}", q(schema), q(table));
    let ddl = if matches!(s(&rel[0]).as_str(), "v" | "m") {
        let keyword = if s(&rel[0]) == "m" { "MATERIALIZED VIEW" } else { "VIEW" };
        format!("CREATE {keyword} {target} AS\n{}", s(&rel[1]))
    } else {
        let sql = format!("{COLUMNS_SQL} AND c.relname = $2::text ORDER BY a.attnum");
        let cols = fetch(client, &sql, &[schema, table]).await?;
        let cons = fetch(
            client,
            "SELECT con.conname::text, pg_get_constraintdef(con.oid, true)::text FROM pg_constraint con \
             JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = $1::text AND c.relname = $2::text \
             ORDER BY (con.contype <> 'p'), con.conname",
            &[schema, table],
        )
        .await?;
        let mut lines: Vec<String> = cols
            .iter()
            .map(|r| {
                let mut line = format!("    {} {}", q(&s(&r[1])), s(&r[2]));
                if s(&r[3]) != "true" {
                    line.push_str(" NOT NULL");
                }
                if let Some(d) = &r[5] {
                    line.push_str(&format!(" DEFAULT {d}"));
                }
                if s(&r[6]) == "identity" {
                    line.push_str(" GENERATED AS IDENTITY");
                }
                line
            })
            .collect();
        for c in &cons {
            lines.push(format!("    CONSTRAINT {} {}", q(&s(&c[0])), s(&c[1])));
        }
        let mut ddl = format!("CREATE TABLE {target} (\n{}\n);\n", lines.join(",\n"));
        let constraint_names: Vec<String> = cons.iter().map(|c| s(&c[0])).collect();
        for i in idx.iter().filter(|i| !constraint_names.contains(&s(&i[0]))) {
            ddl.push_str(&format!("\n{};", s(&i[1])));
        }
        if !s(&rel[2]).is_empty() {
            ddl.push_str(&format!("\n\nCOMMENT ON TABLE {target} IS {};", lit(&s(&rel[2]))));
        }
        for r in cols.iter().filter(|r| !s(&r[7]).is_empty()) {
            ddl.push_str(&format!("\nCOMMENT ON COLUMN {target}.{} IS {};", q(&s(&r[1])), lit(&s(&r[7]))));
        }
        ddl
    };
    Ok(json!({
        "ddl": ddl,
        "primaryKey": primary,
        "indexes": idx.iter().map(|i| json!({
            "name": s(&i[0]), "unique": s(&i[1]).contains("UNIQUE INDEX"), "columns": [s(&i[1])],
        })).collect::<Vec<_>>(),
    }))
}

fn pg_value(v: &Option<String>) -> String {
    match v {
        Some(x) => lit(x),
        None => "NULL".into(),
    }
}

fn where_key(key: &[(String, Option<String>)]) -> AppResult<String> {
    if key.is_empty() {
        return Err(AppError::msg("기본 키가 없어 행을 특정할 수 없습니다"));
    }
    Ok(key
        .iter()
        .map(|(col, val)| match val {
            Some(v) => format!("{} = {}", q(col), lit(v)),
            None => format!("{} IS NULL", q(col)),
        })
        .collect::<Vec<_>>()
        .join(" AND "))
}

async fn exec_count(client: &Client, sql: &str) -> AppResult<u64> {
    let mut n = 0;
    for m in client.simple_query(sql).await.map_err(map_err)? {
        if let SimpleQueryMessage::CommandComplete(c) = m {
            n += c;
        }
    }
    Ok(n)
}

/// Applies row edits in one transaction. Values are sent as untyped literals so the server
/// coerces them to each column's type.
pub async fn apply_changes(client: &Client, schema: &str, table: &str, changes: &[RowChange]) -> AppResult<u64> {
    let target = format!("{}.{}", q(schema), q(table));
    client.batch_execute("BEGIN; SET LOCAL standard_conforming_strings = on").await.map_err(map_err)?;
    let mut total = 0u64;
    let outcome: AppResult<()> = async {
        for change in changes {
            let (sql, exactly_one) = match change {
                RowChange::Update { key, set } => {
                    let assigns: Vec<String> = set.iter().map(|(c, v)| format!("{} = {}", q(c), pg_value(v))).collect();
                    (format!("UPDATE {target} SET {} WHERE {}", assigns.join(", "), where_key(key)?), true)
                }
                RowChange::Delete { key } => (format!("DELETE FROM {target} WHERE {}", where_key(key)?), true),
                RowChange::Insert { set } => {
                    if set.is_empty() {
                        (format!("INSERT INTO {target} DEFAULT VALUES"), false)
                    } else {
                        let cols: Vec<String> = set.iter().map(|(c, _)| q(c)).collect();
                        let vals: Vec<String> = set.iter().map(|(_, v)| pg_value(v)).collect();
                        (format!("INSERT INTO {target} ({}) VALUES ({})", cols.join(", "), vals.join(", ")), false)
                    }
                }
            };
            let affected = exec_count(client, &sql).await?;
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
            client.batch_execute("COMMIT").await.map_err(map_err)?;
            Ok(total)
        }
        Err(e) => {
            let _ = client.batch_execute("ROLLBACK").await;
            Err(e)
        }
    }
}
