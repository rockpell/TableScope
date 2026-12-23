//! Small SQL lexing helpers used for read-only enforcement and transaction tracking.

/// Returns the top-level keywords (lowercased) of a statement, skipping comments,
/// string literals, quoted identifiers and anything inside parentheses.
pub fn top_level_words(sql: &str) -> Vec<String> {
    let b = sql.as_bytes();
    let n = b.len();
    let mut i = 0;
    let mut depth = 0i32;
    let mut out = Vec::new();
    while i < n {
        let c = b[i];
        match c {
            b'-' if i + 1 < n && b[i + 1] == b'-' => {
                while i < n && b[i] != b'\n' {
                    i += 1;
                }
            }
            b'#' => {
                while i < n && b[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if i + 1 < n && b[i + 1] == b'*' => {
                i += 2;
                while i + 1 < n && !(b[i] == b'*' && b[i + 1] == b'/') {
                    i += 1;
                }
                i = (i + 2).min(n);
            }
            b'\'' | b'"' | b'`' => {
                let q = c;
                i += 1;
                while i < n {
                    if b[i] == b'\\' && q != b'`' {
                        i += 2;
                        continue;
                    }
                    if b[i] == q {
                        if i + 1 < n && b[i + 1] == q {
                            i += 2;
                            continue;
                        }
                        break;
                    }
                    i += 1;
                }
                i += 1;
            }
            b'$' => {
                // PostgreSQL dollar quoting: $tag$ ... $tag$
                let mut j = i + 1;
                while j < n && (b[j].is_ascii_alphanumeric() || b[j] == b'_') {
                    j += 1;
                }
                if j < n && b[j] == b'$' {
                    let tag = &sql[i..=j];
                    match sql[j + 1..].find(tag) {
                        Some(p) => i = j + 1 + p + tag.len(),
                        None => i = n,
                    }
                } else {
                    i += 1;
                }
            }
            b'(' => {
                depth += 1;
                i += 1;
            }
            b')' => {
                depth -= 1;
                i += 1;
            }
            _ if c.is_ascii_alphabetic() || c == b'_' => {
                let s = i;
                while i < n && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
                    i += 1;
                }
                if depth <= 0 {
                    out.push(sql[s..i].to_ascii_lowercase());
                }
            }
            _ => i += 1,
        }
    }
    out
}

const READ_ONLY_FIRST: &[&str] = &[
    "select", "show", "desc", "describe", "explain", "use", "with", "set", "table", "values",
    "help", "begin", "start", "commit", "rollback", "end", "abort",
];
/// Keywords that turn a SELECT/WITH/EXPLAIN ANALYZE statement into a write. Kept short on
/// purpose: function names such as REPLACE() also show up as top-level words.
const WRITE_WORDS: &[&str] = &["insert", "update", "delete", "merge", "into"];

/// Decides whether a statement may run on a connection marked read-only.
/// The server-side read-only transaction mode is the second line of defence.
pub fn read_only_violation(sql: &str) -> Option<String> {
    let words = top_level_words(sql);
    let Some(first) = words.first() else { return None };
    if !READ_ONLY_FIRST.contains(&first.as_str()) {
        return Some(format!("읽기 전용 연결에서는 {} 문을 실행할 수 없습니다", first.to_uppercase()));
    }
    if first == "set" {
        let joined = words.join(" ");
        if joined.contains("read_only") || joined.contains("transaction") || joined.contains("session_authorization") || joined.contains("role") {
            return Some("읽기 전용 연결에서는 트랜잭션 접근 모드를 바꿀 수 없습니다".into());
        }
        return None;
    }
    if first == "explain" || first == "desc" || first == "describe" {
        // EXPLAIN ANALYZE executes the statement.
        if words.iter().any(|w| w == "analyze") && words.iter().any(|w| WRITE_WORDS.contains(&w.as_str())) {
            return Some("읽기 전용 연결에서는 쓰기 문에 EXPLAIN ANALYZE 를 실행할 수 없습니다".into());
        }
        return None;
    }
    if matches!(first.as_str(), "select" | "with" | "table" | "values") {
        if let Some(w) = words.iter().skip(1).find(|w| WRITE_WORDS.contains(&w.as_str())) {
            return Some(format!("읽기 전용 연결에서는 {} 가 포함된 문을 실행할 수 없습니다", w.to_uppercase()));
        }
        // SELECT ... FOR UPDATE takes row locks.
        if words.windows(2).any(|p| p[0] == "for" && (p[1] == "update" || p[1] == "share")) {
            return Some("읽기 전용 연결에서는 잠금 읽기(FOR UPDATE/SHARE)를 실행할 수 없습니다".into());
        }
    }
    None
}

pub fn first_word(sql: &str) -> String {
    top_level_words(sql).into_iter().next().unwrap_or_default()
}

pub fn quote_mysql_ident(s: &str) -> String {
    format!("`{}`", s.replace('`', "``"))
}

pub fn quote_pg_ident(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}

/// PostgreSQL string literal; requires standard_conforming_strings = on.
pub fn quote_pg_literal(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn words_skip_strings_and_parens() {
        let w = top_level_words("SELECT 'update x', (select delete) /* drop */ FROM `insert` -- alter\n WHERE a = $$ truncate $$");
        assert_eq!(w, vec!["select", "from", "where", "a"]);
    }

    #[test]
    fn read_only_rules() {
        assert!(read_only_violation("select * from t").is_none());
        assert!(read_only_violation("  -- c\n SHOW TABLES").is_none());
        assert!(read_only_violation("update t set a=1").is_some());
        assert!(read_only_violation("with x as (select 1) delete from t").is_some());
        assert!(read_only_violation("select * from t for update").is_some());
        assert!(read_only_violation("select * into outfile '/tmp/x' from t").is_some());
        assert!(read_only_violation("set session transaction read write").is_some());
        assert!(read_only_violation("set names utf8mb4").is_none());
        assert!(read_only_violation("explain analyze delete from t").is_some());
        assert!(read_only_violation("explain select * from t where note = 'update'").is_none());
        assert!(read_only_violation("select updated_at, deleted from t").is_none());
    }
}
