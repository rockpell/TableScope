//! On-disk state: connection definitions, UI key/value state, and secrets.

use crate::model::{AppError, AppResult, ConnectionConfig};
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

const KEYCHAIN_SERVICE: &str = "TableScope";

pub struct Store {
    dir: PathBuf,
    connections: Mutex<Vec<ConnectionConfig>>,
    file_secrets: bool,
    /// Passwords already read from the keychain in this process.
    secret_cache: Mutex<HashMap<String, String>>,
}

impl Store {
    pub fn open() -> AppResult<Store> {
        let dir = match std::env::var("TABLESCOPE_DATA_DIR") {
            Ok(d) if !d.is_empty() => PathBuf::from(d),
            _ => dirs::data_dir()
                .ok_or_else(|| AppError::msg("cannot resolve the user data directory"))?
                .join("TableScope"),
        };
        std::fs::create_dir_all(dir.join("kv"))?;
        let connections = match std::fs::read(dir.join("connections.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|e| AppError::msg(format!("connections.json is corrupted: {e}")))?,
            Err(_) => Vec::new(),
        };
        Ok(Store {
            dir,
            connections: Mutex::new(connections),
            file_secrets: std::env::var("TABLESCOPE_SECRETS").as_deref() == Ok("file"),
            secret_cache: Mutex::new(HashMap::new()),
        })
    }

    pub fn dir(&self) -> &PathBuf {
        &self.dir
    }

    fn write_atomic(&self, name: &str, bytes: &[u8]) -> AppResult<()> {
        let path = self.dir.join(name);
        let tmp = self.dir.join(format!("{name}.tmp"));
        std::fs::write(&tmp, bytes)?;
        std::fs::rename(&tmp, &path)?;
        Ok(())
    }

    pub fn connections(&self) -> Vec<ConnectionConfig> {
        self.connections.lock().unwrap().clone()
    }

    pub fn connection(&self, id: &str) -> AppResult<ConnectionConfig> {
        self.connections
            .lock()
            .unwrap()
            .iter()
            .find(|c| c.id == id)
            .cloned()
            .ok_or_else(|| AppError::msg(format!("연결을 찾을 수 없습니다: {id}")))
    }

    pub fn save_connection(&self, mut cfg: ConnectionConfig) -> AppResult<ConnectionConfig> {
        let mut list = self.connections.lock().unwrap();
        if cfg.id.is_empty() {
            cfg.id = uuid::Uuid::new_v4().to_string();
            list.push(cfg.clone());
        } else if let Some(slot) = list.iter_mut().find(|c| c.id == cfg.id) {
            *slot = cfg.clone();
        } else {
            list.push(cfg.clone());
        }
        self.write_atomic("connections.json", &serde_json::to_vec_pretty(&*list)?)?;
        Ok(cfg)
    }

    pub fn delete_connection(&self, id: &str) -> AppResult<()> {
        let mut list = self.connections.lock().unwrap();
        list.retain(|c| c.id != id);
        self.write_atomic("connections.json", &serde_json::to_vec_pretty(&*list)?)?;
        drop(list);
        self.delete_secret(id);
        Ok(())
    }

    // ---- key/value UI state -------------------------------------------------

    fn kv_path(&self, key: &str) -> AppResult<PathBuf> {
        if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            return Err(AppError::msg("invalid state key"));
        }
        Ok(self.dir.join("kv").join(format!("{key}.json")))
    }

    pub fn kv_get(&self, key: &str) -> AppResult<Value> {
        match std::fs::read(self.kv_path(key)?) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes).unwrap_or(Value::Null)),
            Err(_) => Ok(Value::Null),
        }
    }

    pub fn kv_set(&self, key: &str, value: &Value) -> AppResult<()> {
        let path = self.kv_path(key)?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec(value)?)?;
        std::fs::rename(&tmp, &path)?;
        Ok(())
    }

    // ---- secrets ------------------------------------------------------------

    fn secrets_file(&self) -> PathBuf {
        self.dir.join("secrets.dev.json")
    }

    fn read_file_secrets(&self) -> HashMap<String, String> {
        std::fs::read(self.secrets_file())
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    pub fn set_secret(&self, id: &str, password: &str) -> AppResult<()> {
        self.secret_cache.lock().unwrap().insert(id.to_string(), password.to_string());
        if self.file_secrets {
            let mut m = self.read_file_secrets();
            m.insert(id.to_string(), password.to_string());
            std::fs::write(self.secrets_file(), serde_json::to_vec(&m)?)?;
            return Ok(());
        }
        keychain::set(KEYCHAIN_SERVICE, id, password)
    }

    pub fn get_secret(&self, id: &str) -> AppResult<String> {
        if let Some(p) = self.secret_cache.lock().unwrap().get(id) {
            return Ok(p.clone());
        }
        let value = if self.file_secrets {
            self.read_file_secrets().get(id).cloned().unwrap_or_default()
        } else {
            keychain::get(KEYCHAIN_SERVICE, id)?.unwrap_or_default()
        };
        self.secret_cache.lock().unwrap().insert(id.to_string(), value.clone());
        Ok(value)
    }

    pub fn has_secret(&self, id: &str) -> bool {
        self.get_secret(id).map(|p| !p.is_empty()).unwrap_or(false)
    }

    fn delete_secret(&self, id: &str) {
        self.secret_cache.lock().unwrap().remove(id);
        if self.file_secrets {
            let mut m = self.read_file_secrets();
            m.remove(id);
            let _ = std::fs::write(self.secrets_file(), serde_json::to_vec(&m).unwrap_or_default());
        } else {
            keychain::delete(KEYCHAIN_SERVICE, id);
        }
    }
}

#[cfg(target_os = "macos")]
mod keychain {
    use crate::model::{AppError, AppResult};
    use security_framework::passwords::{delete_generic_password, get_generic_password, set_generic_password};

    const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;

    pub fn set(service: &str, account: &str, password: &str) -> AppResult<()> {
        set_generic_password(service, account, password.as_bytes())
            .map_err(|e| AppError::msg(format!("키체인 저장 실패: {e}")))
    }

    pub fn get(service: &str, account: &str) -> AppResult<Option<String>> {
        match get_generic_password(service, account) {
            Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
            Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(None),
            Err(e) => Err(AppError::msg(format!("키체인 조회 실패: {e}"))),
        }
    }

    pub fn delete(service: &str, account: &str) {
        let _ = delete_generic_password(service, account);
    }
}

#[cfg(not(target_os = "macos"))]
mod keychain {
    use crate::model::{AppError, AppResult};

    pub fn set(_: &str, _: &str, _: &str) -> AppResult<()> {
        Err(AppError::msg("secret storage is only implemented for macOS; set TABLESCOPE_SECRETS=file"))
    }
    pub fn get(_: &str, _: &str) -> AppResult<Option<String>> {
        Ok(None)
    }
    pub fn delete(_: &str, _: &str) {}
}
