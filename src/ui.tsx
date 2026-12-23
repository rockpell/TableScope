import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { useStore } from "./store";

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    // Falls through to the legacy path (webviews without clipboard permission).
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  const prev = document.activeElement as HTMLElement | null;
  ta.select();
  document.execCommand("copy");
  ta.remove();
  prev?.focus?.();
}

export interface MenuItem {
  label?: string;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  separator?: boolean;
  onClick?: () => void;
}

interface MenuState {
  x: number;
  y: number;
  items: MenuItem[];
}

let openMenuImpl: ((m: MenuState) => void) | null = null;

export function openMenu(e: { clientX: number; clientY: number; preventDefault(): void }, items: MenuItem[]) {
  e.preventDefault();
  openMenuImpl?.({ x: e.clientX, y: e.clientY, items: items.filter(Boolean) });
}

export function openMenuAt(el: HTMLElement, items: MenuItem[]) {
  const r = el.getBoundingClientRect();
  openMenuImpl?.({ x: r.left, y: r.bottom + 2, items });
}

export function MenuHost() {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x: 0, y: 0 });

  useEffect(() => {
    openMenuImpl = setMenu;
    return () => {
      openMenuImpl = null;
    };
  }, []);

  useLayoutEffect(() => {
    if (!menu || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    setPos({
      x: Math.max(4, Math.min(menu.x, window.innerWidth - r.width - 4)),
      y: Math.max(4, Math.min(menu.y, window.innerHeight - r.height - 4)),
    });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [menu]);

  if (!menu) return null;
  return createPortal(
    <div className="menu-backdrop" onMouseDown={() => setMenu(null)} onContextMenu={(e) => { e.preventDefault(); setMenu(null); }}>
      <div ref={ref} className="menu" style={{ left: pos.x, top: pos.y }} onMouseDown={(e) => e.stopPropagation()}>
        {menu.items.map((it, i) =>
          it.separator ? (
            <div key={i} className="menu-sep" />
          ) : (
            <button
              key={i}
              className={"menu-item" + (it.danger ? " danger" : "")}
              disabled={it.disabled}
              onClick={() => {
                setMenu(null);
                it.onClick?.();
              }}
            >
              <span>{it.label}</span>
              {it.hint && <span className="menu-hint">{it.hint}</span>}
            </button>
          ),
        )}
      </div>
    </div>,
    document.body,
  );
}

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  const dismiss = useStore((s) => s.dismissToast);
  return (
    <div className="toasts">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`} onClick={() => dismiss(t.id)}>
          {t.text}
        </div>
      ))}
    </div>
  );
}

/** Drag handle logic for resizable panes. `onDelta` receives the pointer movement since the last event. */
export function useDrag(onDelta: (dx: number, dy: number) => void, onEnd?: () => void) {
  const cb = useRef(onDelta);
  cb.current = onDelta;
  const end = useRef(onEnd);
  end.current = onEnd;
  return useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    let x = e.clientX;
    let y = e.clientY;
    const move = (ev: MouseEvent) => {
      cb.current(ev.clientX - x, ev.clientY - y);
      x = ev.clientX;
      y = ev.clientY;
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.classList.remove("dragging");
      end.current?.();
    };
    document.body.classList.add("dragging");
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }, []);
}

export function Modal(props: { title: string; onClose: () => void; children: ReactNode; width?: number; footer?: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
  return createPortal(
    <div className="modal-backdrop" onMouseDown={props.onClose}>
      <div className="modal" style={{ width: props.width ?? 520 }} onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-title">{props.title}</div>
        <div className="modal-body">{props.children}</div>
        {props.footer && <div className="modal-footer">{props.footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

export function Icon({ name }: { name: string }) {
  const paths: Record<string, ReactNode> = {
    play: <path d="M4 2.5v11l9-5.5z" fill="currentColor" stroke="none" />,
    stop: <rect x="3.5" y="3.5" width="9" height="9" rx="1" fill="currentColor" stroke="none" />,
    refresh: <path d="M13 8a5 5 0 1 1-1.6-3.7M13 2.5v3h-3" />,
    plus: <path d="M8 3v10M3 8h10" />,
    minus: <path d="M3 8h10" />,
    close: <path d="M4 4l8 8M12 4l-8 8" />,
    chevron: <path d="M6 3.5l4.5 4.5L6 12.5" />,
    table: <path d="M2.5 3.5h11v9h-11zM2.5 6.5h11M6.5 6.5v6" />,
    view: <path d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM8 6.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6z" />,
    db: <path d="M3 4c0-1 2.2-1.8 5-1.8S13 3 13 4v8c0 1-2.2 1.8-5 1.8S3 13 3 12zM3 4c0 1 2.2 1.8 5 1.8S13 5 13 4M3 8c0 1 2.2 1.8 5 1.8S13 9 13 8" />,
    schema: <path d="M2.5 4.5h4l1.2 1.5h5.8v6.500h-11z" />,
    console: <path d="M2.500 3.500h11v9h-11zM5 6.500l2 1.500-2 1.500M8.500 10h2.500" />,
    column: <path d="M5.500 2.500h5v11h-5z" />,
    key: <path d="M9.500 6.500a3 3 0 1 0-2.800 3L8 11h1.500v1.500H11V14h2v-2z" />,
    upload: <path d="M8 10.500v-7M5 6l3-3 3 3M3 12.500h10" />,
    download: <path d="M8 3v7M5 7.500l3 3 3-3M3 12.500h10" />,
    undo: <path d="M5.500 3L3 5.500 5.500 8M3 5.500h6a3.500 3.500 0 0 1 0 7H6" />,
    check: <path d="M3 8.500l3.200 3L13 4.500" />,
    history: <path d="M8 4.500V8l2.200 1.500M2.800 8a5.200 5.200 0 1 0 1.600-3.800M2.500 2.500v2.500h2.500" />,
    format: <path d="M2.500 4h11M2.500 8h7M2.500 12h9" />,
    panel: <path d="M2.500 3.500h11v9h-11zM10 3.500v9" />,
    search: <path d="M7 2.800a4.200 4.200 0 1 0 0 8.400 4.200 4.200 0 0 0 0-8.400zM10.200 10.200l3.300 3.300" />,
    import: <path d="M8 2.500v7M5.200 7l2.800 2.800L10.800 7M2.500 10.500v3h11v-3" />,
    lock: <path d="M4.500 7.500h7v5.500h-7zM6 7.500V5.500a2 2 0 0 1 4 0v2" />,
  };
  return (
    <svg className="icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      {paths[name]}
    </svg>
  );
}
