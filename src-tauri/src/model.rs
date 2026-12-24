use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Driver {
    Mysql,
    Postgres,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionConfig {
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub driver: Driver,
    pub host: String,
    pub port: u16,
    pub user: String,
    #[serde(default)]
    pub database: String,
    /// "preferred" | "required" | "disabled"
    #[serde(default = "default_ssl")]
    pub ssl: String,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub group: String,
    #[serde(default)]
    pub ssh: SshConfig,
}

/// Reaches the database through `ssh -L` on a bastion host. Authentication is left to the system
/// ssh client (agent, `~/.ssh/config`, or `key_path`); passwords are not supported.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SshConfig {
    pub enabled: bool,
    /// Host name or a `Host` alias from `~/.ssh/config`.
    pub host: String,
    /// 0 leaves the port to ssh (22 or whatever the ssh config says).
    pub port: u16,
    pub user: String,
    pub key_path: String,
}

fn default_ssl() -> String {
    "preferred".into()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnMeta {
    pub name: String,
    pub type_name: String,
    /// "num" | "text" | "date" | "json" | "bin" | "bool"
    pub kind: &'static str,
    /// Schema, table and column the value was read from; empty for expressions.
    pub schema: String,
    pub table: String,
    pub org_name: String,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct QueryResult {
    pub has_rows: bool,
    pub columns: Vec<ColumnMeta>,
    pub rows: Vec<Vec<Value>>,
    pub affected_rows: u64,
    pub last_insert_id: Option<u64>,
    pub elapsed_ms: u64,
    pub truncated: bool,
    pub info: String,
    pub reconnected: bool,
}

/// Error surfaced to the UI.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// 1-based character offset into the statement (PostgreSQL only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position: Option<u32>,
}

impl AppError {
    pub fn msg(m: impl Into<String>) -> Self {
        AppError { message: m.into(), code: None, position: None }
    }
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl From<std::io::Error> for AppError {
    fn from(e: std::io::Error) -> Self {
        AppError::msg(e.to_string())
    }
}

impl From<serde_json::Error> for AppError {
    fn from(e: serde_json::Error) -> Self {
        AppError::msg(format!("invalid arguments: {e}"))
    }
}

pub type AppResult<T> = Result<T, AppError>;

/// One pending row change submitted from the table editor.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum RowChange {
    /// `key`: primary key column -> original value, `set`: column -> new value (null = NULL)
    Update { key: Vec<(String, Option<String>)>, set: Vec<(String, Option<String>)> },
    Insert { set: Vec<(String, Option<String>)> },
    Delete { key: Vec<(String, Option<String>)> },
}
