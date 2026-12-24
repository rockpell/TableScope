//! SSH local port forwarding through the system `ssh` client, so `~/.ssh/config`, the agent and
//! ProxyJump behave exactly as they do in a terminal.

use crate::model::*;
use std::collections::{HashMap, VecDeque};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::Mutex as AsyncMutex;

const READY_MARK: &str = "tablescope-tunnel-ready";
const START_TIMEOUT: Duration = Duration::from_secs(25);
const STDERR_KEEP: usize = 20;

/// Runs ssh and stops it when fd 0 reaches end of file. This process holds the other end of that
/// pipe, so the tunnel goes away even when the application exits without any cleanup.
const WRAPPER: &str = r#"exec 3<&0
ssh "$@" 3<&- &
c=$!
(read _ <&3; kill "$c") >/dev/null 2>&1 &
r=$!
wait "$c"
s=$?
kill "$r" 2>/dev/null
exit $s"#;

#[derive(Clone, PartialEq)]
struct Spec {
    ssh: SshConfig,
    host: String,
    port: u16,
}

struct Tunnel {
    /// Owns the stdin pipe that keeps the wrapper alive; dropping it stops ssh.
    child: Child,
    local_port: u16,
    spec: Spec,
    stderr: Arc<Mutex<VecDeque<String>>>,
}

#[derive(Default)]
pub struct Tunnels {
    locks: Mutex<HashMap<String, Arc<AsyncMutex<()>>>>,
    live: Mutex<HashMap<String, Tunnel>>,
}

impl Tunnels {
    /// Returns the address to dial for `cfg`. Without an SSH tunnel that is `cfg` itself; with
    /// one, the tunnel registered under `key` is started or reused and its local end is returned.
    pub async fn resolve(&self, key: &str, cfg: &ConnectionConfig) -> AppResult<ConnectionConfig> {
        if !cfg.ssh.enabled {
            return Ok(cfg.clone());
        }
        let spec = Spec { ssh: cfg.ssh.clone(), host: cfg.host.clone(), port: cfg.port };
        let lock = self.locks.lock().unwrap().entry(key.to_string()).or_default().clone();
        let _starting = lock.lock().await;
        let reusable = {
            let mut live = self.live.lock().unwrap();
            let alive = match live.get_mut(key) {
                Some(t) => t.spec == spec && matches!(t.child.try_wait(), Ok(None)),
                None => false,
            };
            if alive {
                live.get(key).map(|t| t.local_port)
            } else {
                if live.remove(key).is_some() {
                    eprintln!("SSH tunnel dropped: connection={} reason=exited_or_reconfigured", cfg.name);
                }
                None
            }
        };
        let local_port = match reusable {
            Some(p) => p,
            None => {
                let tunnel = start(&spec).await?;
                let port = tunnel.local_port;
                eprintln!(
                    "SSH tunnel started: connection={} via={} target={}:{} local_port={}",
                    cfg.name, spec.ssh.host, spec.host, spec.port, port
                );
                self.live.lock().unwrap().insert(key.to_string(), tunnel);
                port
            }
        };
        let mut route = cfg.clone();
        route.host = "127.0.0.1".into();
        route.port = local_port;
        Ok(route)
    }

    pub fn is_running(&self, key: &str) -> bool {
        match self.live.lock().unwrap().get_mut(key) {
            Some(t) => matches!(t.child.try_wait(), Ok(None)),
            None => false,
        }
    }

    pub fn close(&self, key: &str) {
        self.live.lock().unwrap().remove(key);
    }

    /// Appends what ssh reported to a connection error that did not come from the database server,
    /// for example a target the bastion cannot reach.
    pub async fn annotate(&self, key: &str, mut e: AppError) -> AppError {
        if e.code.is_some() || !self.live.lock().unwrap().contains_key(key) {
            return e;
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
        let last = self.live.lock().unwrap().get(key).and_then(|t| {
            let mut lines = t.stderr.lock().unwrap();
            let last = lines.back().cloned();
            lines.clear();
            last
        });
        if let Some(line) = last {
            e.message = format!("{} (SSH 터널: {line})", e.message);
        }
        e
    }
}

fn check_word(label: &str, value: &str, required: bool) -> AppResult<()> {
    if value.is_empty() && !required {
        return Ok(());
    }
    // A leading dash would be read by ssh as an option.
    if value.is_empty() || value.starts_with('-') || value.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(AppError::msg(format!("{label} 값이 올바르지 않습니다")));
    }
    Ok(())
}

fn expand_home(path: &str) -> String {
    match path.strip_prefix("~/") {
        Some(rest) => dirs::home_dir().map(|h| h.join(rest).to_string_lossy().into_owned()).unwrap_or_else(|| path.to_string()),
        None => path.to_string(),
    }
}

fn ssh_args(spec: &Spec, local_port: u16) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    if let Ok(file) = std::env::var("TABLESCOPE_SSH_CONFIG") {
        if !file.is_empty() {
            args.extend(["-F".to_string(), file]);
        }
    }
    args.extend(["-N", "-T"].map(String::from));
    for opt in [
        "BatchMode=yes",
        "ExitOnForwardFailure=yes",
        "ConnectTimeout=10",
        "ServerAliveInterval=30",
        "ServerAliveCountMax=3",
        // Always a dedicated connection: a shared master would outlive this process.
        "ControlMaster=no",
        "ControlPath=none",
        // ssh runs this after authentication and after the local listener is bound.
        "PermitLocalCommand=yes",
    ] {
        args.extend(["-o".to_string(), opt.to_string()]);
    }
    args.extend(["-o".to_string(), format!("LocalCommand=echo {READY_MARK}")]);
    let target = if spec.host.contains(':') { format!("[{}]", spec.host) } else { spec.host.clone() };
    args.extend(["-L".to_string(), format!("127.0.0.1:{local_port}:{target}:{}", spec.port)]);
    if spec.ssh.port > 0 {
        args.extend(["-p".to_string(), spec.ssh.port.to_string()]);
    }
    if !spec.ssh.user.is_empty() {
        args.extend(["-l".to_string(), spec.ssh.user.clone()]);
    }
    if !spec.ssh.key_path.is_empty() {
        args.extend(["-i".to_string(), expand_home(&spec.ssh.key_path), "-o".to_string(), "IdentitiesOnly=yes".to_string()]);
    }
    args.extend(["--".to_string(), spec.ssh.host.clone()]);
    args
}

fn failure_message(spec: &Spec, lines: &[String]) -> String {
    let detail: Vec<&str> = lines.iter().map(|l| l.as_str()).filter(|l| !l.starts_with("Warning: Permanently added")).collect();
    let text = detail.join(" / ");
    let hint = if text.contains("Host key verification failed") {
        format!(" — 터미널에서 `ssh {}` 로 한 번 접속해 호스트 키를 등록하세요", spec.ssh.host)
    } else if text.contains("Permission denied") {
        " — 키 파일 경로를 확인하거나 `ssh-add` 로 키를 에이전트에 등록하세요 (비밀번호 인증은 지원하지 않습니다)".to_string()
    } else {
        String::new()
    };
    let text = if text.is_empty() { "ssh 가 오류 메시지 없이 종료했습니다" } else { &text };
    format!("SSH 터널 연결 실패 ({}): {text}{hint}", spec.ssh.host)
}

async fn start(spec: &Spec) -> AppResult<Tunnel> {
    check_word("SSH 호스트", &spec.ssh.host, true)?;
    check_word("SSH 사용자", &spec.ssh.user, false)?;
    check_word("DB 호스트", &spec.host, true)?;
    let mut last_error = String::new();
    // The local port is picked first and bound by ssh afterwards; another process can take it in between.
    for _ in 0..2 {
        let local_port = std::net::TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port();
        match start_once(spec, local_port).await {
            Ok(t) => return Ok(t),
            Err(lines) => {
                let port_taken = lines.iter().any(|l| l.contains("Address already in use"));
                last_error = failure_message(spec, &lines);
                if !port_taken {
                    break;
                }
            }
        }
    }
    Err(AppError::msg(last_error))
}

/// On failure returns the lines ssh wrote to stderr.
async fn start_once(spec: &Spec, local_port: u16) -> Result<Tunnel, Vec<String>> {
    let mut child = Command::new("/bin/sh")
        .arg("-c")
        .arg(WRAPPER)
        .arg("tablescope-ssh")
        .args(ssh_args(spec, local_port))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| vec![format!("ssh 를 실행하지 못했습니다: {e}")])?;
    let stdout = child.stdout.take().expect("stdout is piped");
    let stderr = child.stderr.take().expect("stderr is piped");

    let buffer = Arc::new(Mutex::new(VecDeque::new()));
    let stderr_task = tokio::spawn({
        let buffer = buffer.clone();
        async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                let mut b = buffer.lock().unwrap();
                if b.len() == STDERR_KEEP {
                    b.pop_front();
                }
                b.push_back(line.to_string());
            }
        }
    });

    let mut out = BufReader::new(stdout).lines();
    let ready = tokio::time::timeout(START_TIMEOUT, async {
        while let Ok(Some(line)) = out.next_line().await {
            if line.trim() == READY_MARK {
                return true;
            }
        }
        false
    })
    .await;

    match ready {
        Ok(true) => {
            tokio::spawn(async move { while let Ok(Some(_)) = out.next_line().await {} });
            buffer.lock().unwrap().clear();
            Ok(Tunnel { child, local_port, spec: spec.clone(), stderr: buffer })
        }
        Ok(false) => {
            // stdout closed, so ssh has exited; stderr reaches end of file right after.
            let _ = tokio::time::timeout(Duration::from_secs(2), stderr_task).await;
            Err(buffer.lock().unwrap().iter().cloned().collect())
        }
        Err(_) => {
            drop(child);
            let mut lines: Vec<String> = buffer.lock().unwrap().iter().cloned().collect();
            lines.push(format!("{}초 안에 연결되지 않았습니다", START_TIMEOUT.as_secs()));
            Err(lines)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec() -> Spec {
        Spec {
            ssh: SshConfig { enabled: true, host: "bastion".into(), port: 2222, user: "ec2-user".into(), key_path: "/keys/id".into() },
            host: "db.internal".into(),
            port: 3306,
        }
    }

    #[test]
    fn builds_forwarding_arguments() {
        let args = ssh_args(&spec(), 40001).join(" ");
        assert!(args.contains("-L 127.0.0.1:40001:db.internal:3306"));
        assert!(args.contains("-p 2222 -l ec2-user -i /keys/id -o IdentitiesOnly=yes -- bastion"));
        assert!(args.contains("BatchMode=yes"));

        let mut s = spec();
        s.host = "fd00::1".into();
        s.ssh.port = 0;
        s.ssh.user.clear();
        s.ssh.key_path.clear();
        let args = ssh_args(&s, 40001).join(" ");
        assert!(args.contains("-L 127.0.0.1:40001:[fd00::1]:3306 -- bastion"));
    }

    #[test]
    fn rejects_option_like_values() {
        assert!(check_word("h", "-oProxyCommand=x", true).is_err());
        assert!(check_word("h", "a b", true).is_err());
        assert!(check_word("h", "", true).is_err());
        assert!(check_word("u", "", false).is_ok());
        assert!(check_word("h", "bastion.example.com", true).is_ok());
    }

    #[test]
    fn failure_message_adds_hint() {
        let m = failure_message(&spec(), &["Warning: Permanently added 'x' to the list".into(), "Host key verification failed.".into()]);
        assert!(m.contains("Host key verification failed") && m.contains("ssh bastion") && !m.contains("Permanently"));
    }
}
