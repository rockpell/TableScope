//! Finds IntelliJ/DataGrip data source definitions (`.idea/dataSources.xml`) on disk.

use crate::model::{AppResult, Driver};
use serde_json::{Value as J, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

const MAX_DEPTH: usize = 5;
const SKIP_DIRS: &[&str] = &[
    "node_modules", "target", "build", "dist", "vendor", "Library", "Applications", "Pictures", "Music",
    "Movies", "Public", "tmp", "log", "logs",
];

fn find_files(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    let candidate = dir.join(".idea").join("dataSources.xml");
    if candidate.is_file() {
        out.push(candidate);
    }
    if depth >= MAX_DEPTH {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('.') || SKIP_DIRS.contains(&name.as_ref()) {
            continue;
        }
        if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            find_files(&entry.path(), depth + 1, out);
        }
    }
}

/// Parses `jdbc:mysql://host:port/db?params` and `jdbc:postgresql://host:port/db`.
fn parse_jdbc(url: &str) -> Option<(Driver, String, u16, String)> {
    let (driver, rest, default_port) = if let Some(r) = url.strip_prefix("jdbc:mysql://") {
        (Driver::Mysql, r, 3306)
    } else if let Some(r) = url.strip_prefix("jdbc:mariadb://") {
        (Driver::Mysql, r, 3306)
    } else if let Some(r) = url.strip_prefix("jdbc:postgresql://") {
        (Driver::Postgres, r, 5432)
    } else {
        return None;
    };
    let rest = rest.split(['?', ';']).next().unwrap_or("");
    let (authority, database) = match rest.split_once('/') {
        Some((a, d)) => (a, d.to_string()),
        None => (rest, String::new()),
    };
    let authority = authority.split(',').next().unwrap_or("");
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) => (h.to_string(), p.parse().unwrap_or(default_port)),
        None => (authority.to_string(), default_port),
    };
    if host.is_empty() {
        return None;
    }
    Some((driver, host, port, database))
}

fn users_by_uuid(local_file: &Path) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Ok(text) = std::fs::read_to_string(local_file) else { return map };
    let Ok(doc) = roxmltree::Document::parse(&text) else { return map };
    for ds in doc.descendants().filter(|n| n.has_tag_name("data-source")) {
        let Some(uuid) = ds.attribute("uuid") else { continue };
        if let Some(user) = ds.children().find(|n| n.has_tag_name("user-name")).and_then(|n| n.text()) {
            map.insert(uuid.to_string(), user.to_string());
        }
    }
    map
}

pub fn scan(root: Option<&str>) -> AppResult<J> {
    let root = match root.filter(|r| !r.trim().is_empty()) {
        Some(r) => {
            let r = r.trim();
            match r.strip_prefix("~") {
                Some(rest) => dirs::home_dir().unwrap_or_default().join(rest.trim_start_matches('/')),
                None => PathBuf::from(r),
            }
        }
        None => dirs::home_dir().unwrap_or_default(),
    };
    let mut files = Vec::new();
    find_files(&root, 0, &mut files);
    let mut seen = std::collections::HashSet::new();
    let mut found = Vec::new();
    for file in files {
        let Ok(text) = std::fs::read_to_string(&file) else { continue };
        let Ok(doc) = roxmltree::Document::parse(&text) else { continue };
        let users = users_by_uuid(&file.with_file_name("dataSources.local.xml"));
        let project = file
            .parent()
            .and_then(|p| p.parent())
            .and_then(|p| p.file_name())
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        for ds in doc.descendants().filter(|n| n.has_tag_name("data-source")) {
            let name = ds.attribute("name").unwrap_or("").to_string();
            let uuid = ds.attribute("uuid").unwrap_or("");
            let url = ds.children().find(|n| n.has_tag_name("jdbc-url")).and_then(|n| n.text()).unwrap_or("");
            let Some((driver, host, port, database)) = parse_jdbc(url) else { continue };
            let user = users.get(uuid).cloned().unwrap_or_default();
            if !seen.insert((name.clone(), host.clone(), port, user.clone(), database.clone())) {
                continue;
            }
            found.push(json!({
                "name": name, "driver": driver, "host": host, "port": port,
                "user": user, "database": database, "project": project,
            }));
        }
    }
    Ok(J::Array(found))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_jdbc_urls() {
        let (d, h, p, db) = parse_jdbc("jdbc:mysql://db.example.com:3307/shop?useSSL=false").unwrap();
        assert_eq!((d, h.as_str(), p, db.as_str()), (Driver::Mysql, "db.example.com", 3307, "shop"));
        let (d, h, p, db) = parse_jdbc("jdbc:postgresql://localhost/app").unwrap();
        assert_eq!((d, h.as_str(), p, db.as_str()), (Driver::Postgres, "localhost", 5432, "app"));
        let (_, h, p, db) = parse_jdbc("jdbc:mysql://10.0.0.1:3306").unwrap();
        assert_eq!((h.as_str(), p, db.as_str()), ("10.0.0.1", 3306, ""));
        assert!(parse_jdbc("jdbc:sqlite:/tmp/x.db").is_none());
    }
}
