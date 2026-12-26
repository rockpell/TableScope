import { useEffect, useMemo, useRef, useState } from "react";
import { noSsh, rpc, toApiError } from "./api";
import type { ConnectionConfig, Driver, SshConfig } from "./api";
import { loadHistory } from "./history";
import type { HistoryEntry } from "./history";
import { formatDuration } from "./sql";
import { COLORS, useStore } from "./store";
import { Modal, copyText } from "./ui";

const blank = (): ConnectionConfig => ({
  id: "",
  name: "",
  driver: "mysql",
  host: "",
  port: 3306,
  user: "",
  database: "",
  ssl: "preferred",
  readOnly: false,
  color: "",
  group: "",
  ssh: noSsh(),
});

export function ConnectionDialog({ initial }: { initial: ConnectionConfig | null }) {
  const st = useStore.getState();
  const [cfg, setCfg] = useState<ConnectionConfig>(() => (initial ? { ...initial, ssh: initial.ssh ?? noSsh() } : blank()));
  const [password, setPassword] = useState("");
  const [passwordTouched, setPasswordTouched] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const isNew = !cfg.id;
  const set = (patch: Partial<ConnectionConfig>) => setCfg((c) => ({ ...c, ...patch }));
  const setSsh = (patch: Partial<SshConfig>) => setCfg((c) => ({ ...c, ssh: { ...c.ssh, ...patch } }));
  const sshIncomplete = cfg.ssh.enabled && !cfg.ssh.host.trim();
  const close = () => st.setDialog(null);
  // A stored password is kept unless the field was edited.
  const passwordArg = isNew || passwordTouched ? password : undefined;

  const runTest = async () => {
    setBusy(true);
    setTest(null);
    try {
      const r = await rpc<{ version: string; tls: boolean | null; ssh: boolean; elapsedMs: number }>("conn_test", { config: cfg, password: passwordArg });
      setTest({ ok: true, text: `${r.version}${r.tls === null ? "" : r.tls ? " · TLS 사용" : " · TLS 미사용"}${r.ssh ? " · SSH 터널" : ""} · ${r.elapsedMs} ms` });
    } catch (e) {
      setTest({ ok: false, text: toApiError(e).message });
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    setBusy(true);
    try {
      const saved = await rpc<ConnectionConfig>("conn_save", { config: cfg, password: passwordArg });
      await st.reloadConnections();
      if (useStore.getState().conn[saved.id]) await st.disconnect(saved.id);
      close();
    } catch (e) {
      setTest({ ok: false, text: toApiError(e).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={isNew ? "연결 추가" : "연결 편집"}
      onClose={close}
      width={540}
      footer={
        <>
          <button className="btn" disabled={busy || !cfg.host || sshIncomplete} onClick={() => void runTest()}>
            연결 테스트
          </button>
          <span className="spacer" />
          <button className="btn" onClick={close}>
            취소
          </button>
          <button className="btn primary" disabled={busy || !cfg.name.trim() || !cfg.host.trim() || sshIncomplete} onClick={() => void save()}>
            저장
          </button>
        </>
      }
    >
      <div className="form">
        <label>종류</label>
        <div className="segment">
          {(["mysql", "postgres"] as Driver[]).map((d) => (
            <button
              key={d}
              className={cfg.driver === d ? "on" : ""}
              onClick={() => set({ driver: d, port: cfg.port === 3306 || cfg.port === 5432 ? (d === "mysql" ? 3306 : 5432) : cfg.port })}
            >
              {d === "mysql" ? "MySQL" : "PostgreSQL"}
            </button>
          ))}
        </div>
        <label>이름</label>
        <input autoFocus value={cfg.name} onChange={(e) => set({ name: e.target.value })} placeholder="예: alpha-main" />
        <label>호스트</label>
        <div className="row">
          <input className="grow" spellCheck={false} value={cfg.host} onChange={(e) => set({ host: e.target.value.trim() })} placeholder="db.example.com" />
          <input className="port" value={cfg.port} onChange={(e) => set({ port: Number(e.target.value.replace(/\D/g, "")) || 0 })} />
        </div>
        <label>사용자</label>
        <input spellCheck={false} autoCapitalize="off" value={cfg.user} onChange={(e) => set({ user: e.target.value })} />
        <label>비밀번호</label>
        <input
          type="password"
          value={password}
          placeholder={isNew ? "" : "변경할 때만 입력 (macOS 키체인에 저장)"}
          onChange={(e) => {
            setPassword(e.target.value);
            setPasswordTouched(true);
          }}
        />
        <label>{cfg.driver === "mysql" ? "기본 스키마" : "데이터베이스"}</label>
        <input spellCheck={false} value={cfg.database} onChange={(e) => set({ database: e.target.value.trim() })} placeholder={cfg.driver === "mysql" ? "선택" : "postgres"} />
        <label>TLS</label>
        <select value={cfg.ssl} onChange={(e) => set({ ssl: e.target.value })}>
          <option value="preferred">가능하면 사용</option>
          <option value="required">필수</option>
          <option value="disabled">사용 안 함</option>
        </select>
        <label>SSH 터널</label>
        <label className="check">
          <input type="checkbox" checked={cfg.ssh.enabled} onChange={(e) => setSsh({ enabled: e.target.checked })} />
          배스천 서버를 거쳐 접속 (호스트는 배스천에서 본 DB 주소)
        </label>
        {cfg.ssh.enabled && (
          <>
            <label>SSH 호스트</label>
            <div className="row">
              <input
                className="grow"
                spellCheck={false}
                autoCapitalize="off"
                value={cfg.ssh.host}
                onChange={(e) => setSsh({ host: e.target.value.trim() })}
                placeholder="bastion.example.com 또는 ~/.ssh/config 의 Host 별칭"
              />
              <input
                className="port"
                value={cfg.ssh.port || ""}
                onChange={(e) => setSsh({ port: Math.min(65535, Number(e.target.value.replace(/\D/g, "")) || 0) })}
                placeholder="22"
              />
            </div>
            <label>SSH 사용자</label>
            <input spellCheck={false} autoCapitalize="off" value={cfg.ssh.user} onChange={(e) => setSsh({ user: e.target.value.trim() })} placeholder="비우면 ~/.ssh/config 또는 현재 사용자" />
            <label>키 파일</label>
            <input spellCheck={false} autoCapitalize="off" value={cfg.ssh.keyPath} onChange={(e) => setSsh({ keyPath: e.target.value })} placeholder="비우면 ssh-agent 와 ~/.ssh/config 사용 (예: ~/.ssh/id_ed25519)" />
          </>
        )}
        <label>색상</label>
        <div className="colors">
          <button className={"color none" + (cfg.color === "" ? " on" : "")} onClick={() => set({ color: "" })} title="없음" />
          {Object.entries(COLORS).map(([name, hex]) => (
            <button key={name} className={"color" + (cfg.color === name ? " on" : "")} style={{ background: hex }} onClick={() => set({ color: name })} title={name} />
          ))}
        </div>
        <label />
        <label className="check">
          <input type="checkbox" checked={cfg.readOnly} onChange={(e) => set({ readOnly: e.target.checked })} />
          읽기 전용 (쓰기 문 차단 + 세션을 읽기 전용 트랜잭션으로 설정)
        </label>
      </div>
      {test && <div className={"test-result " + (test.ok ? "ok" : "error")}>{test.text}</div>}
    </Modal>
  );
}

interface Found {
  name: string;
  driver: Driver;
  host: string;
  port: number;
  user: string;
  database: string;
  project: string;
}

export function ImportDialog() {
  const st = useStore.getState();
  const existing = useStore((s) => s.connections);
  const [root, setRoot] = useState("~");
  const [found, setFound] = useState<Found[] | null>(null);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const close = () => st.setDialog(null);
  const isDup = (f: Found) => existing.some((c) => c.host === f.host && c.port === f.port && c.user === f.user && c.database === f.database);

  const scan = async () => {
    setBusy(true);
    try {
      const list = await rpc<Found[]>("conn_import_scan", { root });
      setFound(list);
      setPicked(new Set(list.map((f, i) => (isDup(f) ? -1 : i)).filter((i) => i >= 0)));
    } catch (e) {
      st.toast(toApiError(e).message, "error");
    } finally {
      setBusy(false);
    }
  };

  const run = async () => {
    if (!found) return;
    setBusy(true);
    try {
      for (const i of picked) {
        const f = found[i];
        const production = /prod|운영|live/i.test(f.name);
        await rpc("conn_save", {
          config: { id: "", name: f.name, driver: f.driver, host: f.host, port: f.port, user: f.user, database: f.database, ssl: "preferred", readOnly: production, color: production ? "red" : "", group: "", ssh: noSsh() },
        });
      }
      await st.reloadConnections();
      st.toast(`연결 ${picked.size}개를 가져왔습니다. 비밀번호는 연결 편집에서 입력하세요`, "ok");
      close();
    } catch (e) {
      st.toast(toApiError(e).message, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="IntelliJ / DataGrip 데이터 소스 가져오기"
      onClose={close}
      width={720}
      footer={
        <>
          <span className="hint">비밀번호는 가져오지 않습니다. 이름에 prod가 들어간 연결은 읽기 전용·빨간색으로 등록합니다.</span>
          <span className="spacer" />
          <button className="btn" onClick={close}>
            취소
          </button>
          <button className="btn primary" disabled={busy || !picked.size} onClick={() => void run()}>
            {picked.size}개 가져오기
          </button>
        </>
      }
    >
      <div className="row">
        <input className="grow" spellCheck={false} value={root} onChange={(e) => setRoot(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void scan()} placeholder="프로젝트들이 있는 폴더" />
        <button className="btn" disabled={busy} onClick={() => void scan()}>
          {busy ? "찾는 중…" : "찾기"}
        </button>
      </div>
      <p className="hint">지정한 폴더 아래 5단계까지 .idea/dataSources.xml 을 찾습니다.</p>
      {found && (
        <div className="list">
          {found.length === 0 && <div className="list-empty">데이터 소스를 찾지 못했습니다.</div>}
          {found.map((f, i) => (
            <label key={i} className="list-row">
              <input
                type="checkbox"
                checked={picked.has(i)}
                onChange={(e) =>
                  setPicked((p) => {
                    const n = new Set(p);
                    if (e.target.checked) n.add(i);
                    else n.delete(i);
                    return n;
                  })
                }
              />
              <span className="list-main">{f.name}</span>
              <span className="list-sub">
                {f.driver === "mysql" ? "MySQL" : "PostgreSQL"} · {f.user || "?"}@{f.host}:{f.port}/{f.database}
              </span>
              <span className="list-tag">{isDup(f) ? "이미 있음" : f.project}</span>
            </label>
          ))}
        </div>
      )}
    </Modal>
  );
}

export function QuickOpen() {
  const st = useStore.getState();
  const connections = useStore((s) => s.connections);
  const conn = useStore((s) => s.conn);
  const [q, setQ] = useState("");
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const close = () => st.setDialog(null);

  const all = useMemo(() => {
    const out: { connId: string; conn: string; schema: string; table: string; comment: string }[] = [];
    for (const c of connections) {
      const cs = conn[c.id];
      if (!cs) continue;
      for (const [schema, objects] of Object.entries(cs.objects)) {
        for (const o of objects) out.push({ connId: c.id, conn: c.name, schema, table: o.name, comment: o.comment === "VIEW" ? "" : o.comment });
      }
    }
    return out;
  }, [connections, conn]);

  const matches = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const scored = all
      .map((x) => {
        const name = x.table.toLowerCase();
        const hay = `${name} ${x.schema.toLowerCase()} ${x.conn.toLowerCase()} ${x.comment.toLowerCase()}`;
        if (!words.every((w) => hay.includes(w))) return null;
        const first = words[0] ?? "";
        const score = name === first ? 0 : name.startsWith(first) ? 1 : name.includes(first) ? 2 : 3;
        return { x, score };
      })
      .filter((v): v is NonNullable<typeof v> => v !== null);
    scored.sort((a, b) => a.score - b.score || a.x.table.length - b.x.table.length || a.x.table.localeCompare(b.x.table));
    return scored.slice(0, 60).map((s) => s.x);
  }, [all, q]);

  useEffect(() => setIndex(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector(".on")?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const open = (i: number) => {
    const m = matches[i];
    if (!m) return;
    close();
    st.openTable(m.connId, m.schema, m.table);
  };

  return (
    <Modal title="테이블 찾기" onClose={close} width={620}>
      <input
        autoFocus
        className="quick-input"
        spellCheck={false}
        placeholder="테이블 이름 (공백으로 여러 조건)"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setIndex((i) => Math.min(matches.length - 1, i + 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setIndex((i) => Math.max(0, i - 1));
          } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            open(index);
          }
        }}
      />
      <div className="list quick" ref={listRef}>
        {all.length === 0 && <div className="list-empty">연결을 펼쳐 스키마를 불러온 뒤에 검색할 수 있습니다.</div>}
        {matches.map((m, i) => (
          <div key={`${m.connId}:${m.schema}:${m.table}`} className={"list-row" + (i === index ? " on" : "")} onMouseEnter={() => setIndex(i)} onClick={() => open(i)}>
            <span className="list-main">{m.table}</span>
            <span className="list-sub">{m.comment}</span>
            <span className="list-tag">
              {m.conn} · {m.schema}
            </span>
          </div>
        ))}
      </div>
    </Modal>
  );
}

export function HistoryDialog({ connId, onPick }: { connId: string; onPick: (sql: string) => void }) {
  const st = useStore.getState();
  const [items, setItems] = useState<HistoryEntry[]>([]);
  const [q, setQ] = useState("");
  const close = () => st.setDialog(null);
  useEffect(() => {
    void loadHistory(connId).then((l) => setItems([...l]));
  }, [connId]);
  const shown = q ? items.filter((i) => i.sql.toLowerCase().includes(q.toLowerCase())) : items;
  return (
    <Modal title="실행 기록" onClose={close} width={760}>
      <input autoFocus className="quick-input" placeholder="검색" spellCheck={false} value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="list history">
        {shown.length === 0 && <div className="list-empty">기록이 없습니다.</div>}
        {shown.map((h, i) => (
          <div
            key={i}
            className="history-row"
            title="클릭하면 에디터에 삽입합니다"
            onClick={() => {
              close();
              onPick(h.sql.endsWith(";") ? h.sql : h.sql + ";");
            }}
          >
            <div className="history-meta">
              <span className={h.ok ? "ok" : "error"}>{h.ok ? "성공" : "실패"}</span>
              {h.source === "edit" && <span className="history-tag">편집 제출</span>}
              <span>{new Date(h.at).toLocaleString("ko-KR")}</span>
              <span>{formatDuration(h.ms)}</span>
            </div>
            <pre>{h.sql.length > 600 ? h.sql.slice(0, 600) + "…" : h.sql}</pre>
          </div>
        ))}
      </div>
    </Modal>
  );
}

export function ConfirmDialog() {
  const req = useStore((s) => s.confirm);
  const settle = useStore((s) => s.settleConfirm);
  if (!req) return null;
  return (
    <Modal
      title={req.title}
      onClose={() => settle(false)}
      width={req.detail ? 640 : 440}
      footer={
        <>
          {req.detail && req.copyDetail && (
            <button className="btn" onClick={() => void copyText(req.detail!).then(() => useStore.getState().toast("SQL을 복사했습니다", "ok"))}>
              SQL 복사
            </button>
          )}
          <span className="spacer" />
          <button className="btn" onClick={() => settle(false)}>
            취소
          </button>
          <button
            className={"btn " + (req.danger ? "danger" : "primary")}
            autoFocus
            onClick={() => settle(true)}
          >
            {req.confirmLabel ?? "확인"}
          </button>
        </>
      }
    >
      <p className="confirm-body">{req.body}</p>
      {req.detail && <pre className="confirm-detail">{req.detail}</pre>}
    </Modal>
  );
}
