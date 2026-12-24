//! Application state and the single RPC entry point shared by the Tauri shell and the dev bridge.

use crate::model::*;
use crate::store::Store;
use crate::tunnel::Tunnels;
use crate::{importer, mysql, pg, sqlutil};
use mysql_async::prelude::Queryable;
use serde::Deserialize;
use serde_json::{Value as J, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Mutex as AsyncMutex;

const IDLE_PING_AFTER: Duration = Duration::from_secs(30);
const MAX_ROWS_LIMIT: usize = 200_000;

enum Backend {
    None,
    Mysql(mysql_async::Conn),
    Pg(pg::PgConn),
}

enum CancelHandle {
    Mysql(u32),
    Pg(tokio_postgres::CancelToken, postgres_native_tls::MakeTlsConnector),
}

struct SessionInner {
    backend: Backend,
    last_used: Instant,
    connected_once: bool,
    manual_tx: bool,
    pg_in_tx: bool,
}

struct Session {
    cfg: ConnectionConfig,
    password: String,
    default_schema: String,
    tunnels: Arc<Tunnels>,
    inner: AsyncMutex<SessionInner>,
    cancel: Mutex<Option<CancelHandle>>,
}

impl Session {
    /// Makes sure a live connection exists. Returns true when a dropped connection was replaced.
    async fn ensure(&self, inner: &mut SessionInner) -> AppResult<bool> {
        // A connection that ran through an SSH tunnel is gone once that ssh process has exited.
        let tunnel_up = !self.cfg.ssh.enabled || self.tunnels.is_running(&self.cfg.id);
        let alive = tunnel_up
            && match &mut inner.backend {
                Backend::None => false,
                Backend::Mysql(conn) => inner.last_used.elapsed() < IDLE_PING_AFTER || conn.ping().await.is_ok(),
                Backend::Pg(c) => !c.client.is_closed(),
            };
        if alive {
            return Ok(false);
        }
        inner.backend = Backend::None;
        *self.cancel.lock().unwrap() = None;
        let route = self.tunnels.resolve(&self.cfg.id, &self.cfg).await?;
        if let Err(e) = self.open(&route, inner).await {
            return Err(self.tunnels.annotate(&self.cfg.id, e).await);
        }
        inner.pg_in_tx = false;
        let reconnected = inner.connected_once;
        inner.connected_once = true;
        inner.last_used = Instant::now();
        if reconnected {
            eprintln!("Session reconnected: connection={} driver={:?}", self.cfg.name, self.cfg.driver);
        }
        Ok(reconnected)
    }

    /// Opens the backend connection at `route`, which is `cfg` or the local end of its SSH tunnel.
    async fn open(&self, route: &ConnectionConfig, inner: &mut SessionInner) -> AppResult<()> {
        match self.cfg.driver {
            Driver::Mysql => {
                let (mut conn, _) = mysql::connect(route, &self.password, Some(&self.default_schema)).await?;
                if inner.manual_tx {
                    conn.query_drop("SET autocommit = 0").await.map_err(mysql::map_err)?;
                }
                *self.cancel.lock().unwrap() = Some(CancelHandle::Mysql(conn.id()));
                inner.backend = Backend::Mysql(conn);
            }
            Driver::Postgres => {
                let conn = pg::connect(route, &self.password).await?;
                if !self.default_schema.is_empty() && self.default_schema != "public" {
                    let sql = format!("SET search_path TO {}, public", sqlutil::quote_pg_ident(&self.default_schema));
                    conn.client.batch_execute(&sql).await.map_err(pg::map_err)?;
                }
                let (token, tls) = conn.canceller();
                *self.cancel.lock().unwrap() = Some(CancelHandle::Pg(token, tls));
                inner.backend = Backend::Pg(conn);
            }
        }
        Ok(())
    }
}

struct MysqlPool {
    pool: mysql_async::Pool,
    /// Port the pool dials; an SSH tunnel gets a new local port whenever it restarts.
    port: u16,
}

pub struct App {
    store: Store,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    mysql_pools: AsyncMutex<HashMap<String, Arc<MysqlPool>>>,
    pg_meta: AsyncMutex<HashMap<String, Arc<AsyncMutex<Option<pg::PgConn>>>>>,
    tunnels: Arc<Tunnels>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveArgs {
    config: ConnectionConfig,
    password: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnArgs {
    conn_id: String,
    #[serde(default)]
    schema: String,
    #[serde(default)]
    table: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionArgs {
    session_id: String,
    #[serde(default)]
    sql: String,
    #[serde(default)]
    max_rows: Option<usize>,
    #[serde(default)]
    action: String,
    #[serde(default)]
    schema: String,
    #[serde(default)]
    table: String,
    #[serde(default)]
    changes: Vec<RowChange>,
}

fn arg<T: serde::de::DeserializeOwned>(args: J) -> AppResult<T> {
    Ok(serde_json::from_value(args)?)
}

fn str_arg(args: &J, key: &str) -> String {
    args.get(key).and_then(|v| v.as_str()).unwrap_or("").to_string()
}

impl App {
    pub fn new() -> AppResult<App> {
        Ok(App {
            store: Store::open()?,
            sessions: Mutex::new(HashMap::new()),
            mysql_pools: AsyncMutex::new(HashMap::new()),
            pg_meta: AsyncMutex::new(HashMap::new()),
            tunnels: Arc::new(Tunnels::default()),
        })
    }

    fn session(&self, id: &str) -> AppResult<Arc<Session>> {
        self.sessions
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| AppError::msg("세션이 닫혔습니다. 탭을 다시 열어 주세요"))
    }

    async fn drop_cached(&self, conn_id: &str) {
        if let Some(p) = self.mysql_pools.lock().await.remove(conn_id) {
            let pool = p.pool.clone();
            tokio::spawn(async move {
                let _ = pool.disconnect().await;
            });
        }
        self.pg_meta.lock().await.remove(conn_id);
    }

    async fn mysql_conn(&self, conn_id: &str) -> AppResult<mysql_async::Conn> {
        let cfg = self.store.connection(conn_id)?;
        let route = self.tunnels.resolve(conn_id, &cfg).await?;
        let opened = async {
            let entry = {
                let mut pools = self.mysql_pools.lock().await;
                match pools.get(conn_id) {
                    Some(p) if p.port == route.port => p.clone(),
                    _ => {
                        let password = self.store.get_secret(conn_id)?;
                        // One probe decides whether this server speaks TLS; the pool then reuses that choice.
                        let (probe, tls) = mysql::connect(&route, &password, None).await?;
                        let _ = probe.disconnect().await;
                        let entry = Arc::new(MysqlPool { pool: mysql::pool(&route, &password, tls), port: route.port });
                        if let Some(old) = pools.insert(conn_id.to_string(), entry.clone()) {
                            let pool = old.pool.clone();
                            tokio::spawn(async move {
                                let _ = pool.disconnect().await;
                            });
                        }
                        entry
                    }
                }
            };
            entry.pool.get_conn().await.map_err(mysql::map_err)
        }
        .await;
        match opened {
            Ok(conn) => Ok(conn),
            Err(e) => Err(self.tunnels.annotate(conn_id, e).await),
        }
    }

    /// Stops the SSH tunnel of a connection unless an open tab still depends on it.
    fn close_tunnel_if_unused(&self, conn_id: &str) {
        if !self.sessions.lock().unwrap().values().any(|s| s.cfg.id == conn_id) {
            self.tunnels.close(conn_id);
        }
    }

    async fn pg_slot(&self, conn_id: &str) -> Arc<AsyncMutex<Option<pg::PgConn>>> {
        self.pg_meta.lock().await.entry(conn_id.to_string()).or_insert_with(|| Arc::new(AsyncMutex::new(None))).clone()
    }

    async fn meta(&self, kind: &str, a: ConnArgs) -> AppResult<J> {
        let cfg = self.store.connection(&a.conn_id)?;
        match cfg.driver {
            Driver::Mysql => {
                let mut conn = self.mysql_conn(&a.conn_id).await?;
                match kind {
                    "schemas" => mysql::schemas(&mut conn).await,
                    "objects" => mysql::objects(&mut conn, &a.schema).await,
                    "columns" => mysql::columns(&mut conn, &a.schema).await,
                    _ => mysql::table_detail(&mut conn, &a.schema, &a.table).await,
                }
            }
            Driver::Postgres => {
                let slot = self.pg_slot(&a.conn_id).await;
                let mut guard = slot.lock().await;
                if guard.as_ref().map(|c| c.client.is_closed()).unwrap_or(true) {
                    let password = self.store.get_secret(&a.conn_id)?;
                    let route = self.tunnels.resolve(&a.conn_id, &cfg).await?;
                    *guard = Some(match pg::connect(&route, &password).await {
                        Ok(conn) => conn,
                        Err(e) => return Err(self.tunnels.annotate(&a.conn_id, e).await),
                    });
                }
                let client = &guard.as_ref().unwrap().client;
                match kind {
                    "schemas" => pg::schemas(client).await,
                    "objects" => pg::objects(client, &a.schema).await,
                    "columns" => pg::columns(client, &a.schema).await,
                    _ => pg::table_detail(client, &a.schema, &a.table).await,
                }
            }
        }
    }

    async fn conn_test(&self, a: SaveArgs) -> AppResult<J> {
        let password = match a.password {
            Some(p) => p,
            None if !a.config.id.is_empty() => self.store.get_secret(&a.config.id)?,
            None => String::new(),
        };
        let started = Instant::now();
        // The form may differ from the saved connection, so the test gets a tunnel of its own.
        let tunnel_key = format!("test-{}", uuid::Uuid::new_v4());
        let route = self.tunnels.resolve(&tunnel_key, &a.config).await?;
        let tested = async {
            match a.config.driver {
                Driver::Mysql => {
                    let (mut conn, tls) = mysql::connect(&route, &password, None).await?;
                    let v = mysql::server_version(&mut conn).await?;
                    let _ = conn.disconnect().await;
                    Ok((v, Some(tls)))
                }
                Driver::Postgres => {
                    let conn = pg::connect(&route, &password).await?;
                    Ok((pg::server_version(&conn.client).await?, None))
                }
            }
        }
        .await;
        let tested = match tested {
            Ok(v) => Ok(v),
            Err(e) => Err(self.tunnels.annotate(&tunnel_key, e).await),
        };
        self.tunnels.close(&tunnel_key);
        let (version, tls): (String, Option<bool>) = tested?;
        Ok(json!({
            "version": version,
            "tls": tls,
            "ssh": a.config.ssh.enabled,
            "elapsedMs": started.elapsed().as_millis() as u64,
        }))
    }

    async fn query_run(&self, a: SessionArgs) -> AppResult<J> {
        let session = self.session(&a.session_id)?;
        if session.cfg.read_only {
            if let Some(reason) = sqlutil::read_only_violation(&a.sql) {
                return Err(AppError::msg(reason));
            }
        }
        let max_rows = a.max_rows.unwrap_or(500).clamp(1, MAX_ROWS_LIMIT);
        let mut guard = session.inner.lock().await;
        let reconnected = session.ensure(&mut guard).await?;
        let route = self.tunnels.resolve(&session.cfg.id, &session.cfg).await?;
        let SessionInner { backend, pg_in_tx, manual_tx, last_used, .. } = &mut *guard;
        let first = sqlutil::first_word(&a.sql);
        let result = match backend {
            Backend::Mysql(conn) => {
                let r = mysql::run_query(conn, &a.sql, max_rows, Some((&route, &session.password))).await;
                // Anything other than a server-reported error leaves the connection in an unknown state.
                if matches!(&r, Err(e) if e.code.is_none()) {
                    *backend = Backend::None;
                }
                r
            }
            Backend::Pg(conn) => {
                let tx_control = matches!(first.as_str(), "begin" | "start" | "commit" | "rollback" | "end" | "abort");
                if *manual_tx && !*pg_in_tx && !tx_control {
                    conn.client.batch_execute("BEGIN").await.map_err(pg::map_err)?;
                    *pg_in_tx = true;
                }
                let describe = matches!(first.as_str(), "select" | "with" | "table" | "values" | "show");
                let r = pg::run_query(conn, &a.sql, max_rows, describe).await;
                if r.is_ok() {
                    match first.as_str() {
                        "begin" | "start" => *pg_in_tx = true,
                        "commit" | "rollback" | "end" | "abort" => *pg_in_tx = false,
                        _ => {}
                    }
                }
                r
            }
            Backend::None => Err(AppError::msg("연결되지 않았습니다")),
        };
        *last_used = Instant::now();
        let mut result = result?;
        result.reconnected = reconnected;
        Ok(serde_json::to_value(result)?)
    }

    async fn query_cancel(&self, a: SessionArgs) -> AppResult<J> {
        let session = self.session(&a.session_id)?;
        let handle = match &*session.cancel.lock().unwrap() {
            Some(CancelHandle::Mysql(id)) => Some(CancelHandle::Mysql(*id)),
            Some(CancelHandle::Pg(t, tls)) => Some(CancelHandle::Pg(t.clone(), tls.clone())),
            None => None,
        };
        match handle {
            Some(CancelHandle::Mysql(id)) => {
                let route = self.tunnels.resolve(&session.cfg.id, &session.cfg).await?;
                mysql::kill_query(&route, &session.password, id).await?
            }
            Some(CancelHandle::Pg(token, tls)) => pg::cancel(token, tls).await?,
            None => {}
        }
        Ok(J::Null)
    }

    async fn session_tx(&self, a: SessionArgs) -> AppResult<J> {
        let session = self.session(&a.session_id)?;
        let mut guard = session.inner.lock().await;
        if a.action == "manual" {
            guard.manual_tx = true;
        }
        session.ensure(&mut guard).await?;
        let SessionInner { backend, pg_in_tx, manual_tx, last_used, .. } = &mut *guard;
        match backend {
            Backend::Mysql(conn) => {
                let sql = match a.action.as_str() {
                    "manual" => "SET autocommit = 0",
                    "auto" => "SET autocommit = 1",
                    "commit" => "COMMIT",
                    "rollback" => "ROLLBACK",
                    other => return Err(AppError::msg(format!("unknown transaction action: {other}"))),
                };
                conn.query_drop(sql).await.map_err(mysql::map_err)?;
            }
            Backend::Pg(conn) => match a.action.as_str() {
                "manual" => {}
                "auto" | "commit" | "rollback" => {
                    if *pg_in_tx {
                        let sql = if a.action == "rollback" { "ROLLBACK" } else { "COMMIT" };
                        conn.client.batch_execute(sql).await.map_err(pg::map_err)?;
                        *pg_in_tx = false;
                    }
                }
                other => return Err(AppError::msg(format!("unknown transaction action: {other}"))),
            },
            Backend::None => {}
        }
        if a.action == "auto" {
            *manual_tx = false;
        }
        *last_used = Instant::now();
        Ok(json!({ "manual": *manual_tx }))
    }

    async fn table_apply(&self, a: SessionArgs) -> AppResult<J> {
        let session = self.session(&a.session_id)?;
        if session.cfg.read_only {
            return Err(AppError::msg("읽기 전용 연결에서는 데이터를 수정할 수 없습니다"));
        }
        if a.changes.is_empty() {
            return Ok(json!({ "affectedRows": 0 }));
        }
        let mut guard = session.inner.lock().await;
        session.ensure(&mut guard).await?;
        if guard.manual_tx {
            return Err(AppError::msg("수동 트랜잭션 모드에서는 그리드 편집을 제출할 수 없습니다"));
        }
        let affected = match &mut guard.backend {
            Backend::Mysql(conn) => mysql::apply_changes(conn, &a.schema, &a.table, &a.changes).await?,
            Backend::Pg(conn) => pg::apply_changes(&conn.client, &a.schema, &a.table, &a.changes).await?,
            Backend::None => return Err(AppError::msg("연결되지 않았습니다")),
        };
        guard.last_used = Instant::now();
        Ok(json!({ "affectedRows": affected }))
    }

    fn export_write(&self, args: &J) -> AppResult<J> {
        let name = str_arg(args, "name");
        let content = str_arg(args, "content");
        let clean: String = name
            .chars()
            .map(|c| if c.is_alphanumeric() || matches!(c, '-' | '_' | '.') { c } else { '_' })
            .collect();
        let (stem, ext) = match clean.rsplit_once('.') {
            Some((s, e)) if !s.is_empty() => (s.to_string(), format!(".{e}")),
            _ => (if clean.is_empty() { "export".to_string() } else { clean.clone() }, String::new()),
        };
        let dir = dirs::download_dir().unwrap_or_else(|| self.store.dir().clone());
        let mut path = dir.join(format!("{stem}{ext}"));
        let mut n = 1;
        while path.exists() {
            path = dir.join(format!("{stem}-{n}{ext}"));
            n += 1;
        }
        std::fs::write(&path, content)?;
        Ok(json!({ "path": path.to_string_lossy() }))
    }

    pub async fn dispatch(&self, cmd: &str, args: J) -> AppResult<J> {
        match cmd {
            "conn_list" => Ok(serde_json::to_value(self.store.connections())?),
            "conn_save" => {
                let a: SaveArgs = arg(args)?;
                if a.config.name.trim().is_empty() || a.config.host.trim().is_empty() {
                    return Err(AppError::msg("이름과 호스트는 필수입니다"));
                }
                if a.config.ssh.enabled && a.config.ssh.host.trim().is_empty() {
                    return Err(AppError::msg("SSH 터널을 쓰려면 SSH 호스트가 필요합니다"));
                }
                let saved = self.store.save_connection(a.config)?;
                if let Some(p) = a.password {
                    self.store.set_secret(&saved.id, &p)?;
                }
                self.drop_cached(&saved.id).await;
                self.tunnels.close(&saved.id);
                Ok(serde_json::to_value(saved)?)
            }
            "conn_delete" => {
                let id = str_arg(&args, "id");
                self.store.delete_connection(&id)?;
                self.drop_cached(&id).await;
                self.sessions.lock().unwrap().retain(|_, s| s.cfg.id != id);
                self.tunnels.close(&id);
                Ok(J::Null)
            }
            "conn_test" => self.conn_test(arg(args)?).await,
            "conn_disconnect" => {
                let id = str_arg(&args, "connId");
                self.drop_cached(&id).await;
                self.close_tunnel_if_unused(&id);
                Ok(J::Null)
            }
            "conn_import_scan" => {
                let root = str_arg(&args, "root");
                tokio::task::spawn_blocking(move || importer::scan(Some(&root)))
                    .await
                    .map_err(|e| AppError::msg(e.to_string()))?
            }
            "meta_schemas" => self.meta("schemas", arg(args)?).await,
            "meta_objects" => self.meta("objects", arg(args)?).await,
            "meta_columns" => self.meta("columns", arg(args)?).await,
            "meta_table" => self.meta("table", arg(args)?).await,
            "session_open" => {
                let a: ConnArgs = arg(args)?;
                let cfg = self.store.connection(&a.conn_id)?;
                let password = self.store.get_secret(&a.conn_id)?;
                let id = uuid::Uuid::new_v4().to_string();
                let session = Session {
                    cfg,
                    password,
                    default_schema: a.schema,
                    tunnels: self.tunnels.clone(),
                    inner: AsyncMutex::new(SessionInner {
                        backend: Backend::None,
                        last_used: Instant::now(),
                        connected_once: false,
                        manual_tx: false,
                        pg_in_tx: false,
                    }),
                    cancel: Mutex::new(None),
                };
                self.sessions.lock().unwrap().insert(id.clone(), Arc::new(session));
                Ok(json!({ "sessionId": id }))
            }
            "session_close" => {
                let id = str_arg(&args, "sessionId");
                let removed = self.sessions.lock().unwrap().remove(&id);
                if let Some(session) = removed {
                    tokio::spawn(async move {
                        let mut guard = session.inner.lock().await;
                        if let Backend::Mysql(conn) = std::mem::replace(&mut guard.backend, Backend::None) {
                            let _ = conn.disconnect().await;
                        }
                    });
                }
                Ok(J::Null)
            }
            "query_run" => self.query_run(arg(args)?).await,
            "query_cancel" => self.query_cancel(arg(args)?).await,
            "session_tx" => self.session_tx(arg(args)?).await,
            "table_apply" => self.table_apply(arg(args)?).await,
            "kv_get" => self.store.kv_get(&str_arg(&args, "key")),
            "kv_set" => {
                self.store.kv_set(&str_arg(&args, "key"), args.get("value").unwrap_or(&J::Null))?;
                Ok(J::Null)
            }
            "export_write" => self.export_write(&args),
            "app_info" => Ok(json!({
                "version": env!("CARGO_PKG_VERSION"),
                "dataDir": self.store.dir().to_string_lossy(),
                "home": dirs::home_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
            })),
            other => Err(AppError::msg(format!("unknown command: {other}"))),
        }
    }
}
