import { forwardRef, useMemo, useState } from "react";
import type { ReactNode } from "react";
import type { Cell, ColumnMeta, Driver } from "./api";
import { DataGrid } from "./DataGrid";
import type { GridHandle, GridProps } from "./DataGrid";
import { rpc, toApiError } from "./api";
import { toCsv, toInserts, toJson, toTsv } from "./sql";
import { useStore } from "./store";
import { Icon, copyText, openMenuAt, useDrag } from "./ui";
import type { MenuItem } from "./ui";

interface Props extends GridProps {
  driver: Driver;
  /** Name used for INSERT export and file names. */
  exportName: string;
  /** Extra controls rendered at the left of the footer. */
  footer?: ReactNode;
}

function pretty(value: string, col: ColumnMeta | undefined): string {
  const looksJson = col?.kind === "json" || /^\s*[[{]/.test(value);
  if (!looksJson) return value;
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}

export function exportMenu(driver: Driver, name: string, columns: ColumnMeta[], rows: Cell[][]): MenuItem[] {
  const toast = useStore.getState().toast;
  const save = async (ext: string, content: string) => {
    try {
      const { path } = await rpc<{ path: string }>("export_write", { name: `${name || "result"}.${ext}`, content });
      toast(`저장했습니다: ${path}`, "ok");
    } catch (e) {
      toast(toApiError(e).message, "error");
    }
  };
  const copy = async (content: string) => {
    await copyText(content);
    toast(`${rows.length}행을 클립보드에 복사했습니다`, "ok");
  };
  return [
    { label: "CSV 파일로 저장", onClick: () => void save("csv", "\uFEFF" + toCsv(columns, rows)) },
    { label: "JSON 파일로 저장", onClick: () => void save("json", toJson(columns, rows)) },
    { label: "SQL INSERT 파일로 저장", onClick: () => void save("sql", toInserts(driver, name || "table_name", columns, rows)) },
    { separator: true },
    { label: "TSV로 복사 (스프레드시트용)", onClick: () => void copy(toTsv(columns, rows)) },
    { label: "CSV로 복사", onClick: () => void copy(toCsv(columns, rows)) },
    { label: "JSON으로 복사", onClick: () => void copy(toJson(columns, rows)) },
    { label: "SQL INSERT로 복사", onClick: () => void copy(toInserts(driver, name || "table_name", columns, rows)) },
  ];
}

export const ResultView = forwardRef<GridHandle, Props>(function ResultView(props, ref) {
  const { driver, exportName, footer, ...grid } = props;
  const [active, setActive] = useState<{ r: number; c: number } | null>(null);
  const [showValue, setShowValue] = useState(false);
  const [valueW, setValueW] = useState(340);
  const drag = useDrag((dx) => setValueW((w) => Math.max(200, Math.min(900, w - dx))));

  const value = active ? grid.rows[active.r]?.[active.c] : undefined;
  const column = active ? grid.columns[active.c] : undefined;
  const shown = useMemo(() => (typeof value === "string" ? pretty(value, column) : null), [value, column]);

  const menu = (sel: Parameters<NonNullable<GridProps["menu"]>>[0]): MenuItem[] => {
    const picked = grid.rows.slice(sel.r1, sel.r2 + 1);
    const items: MenuItem[] = [
      { label: "행을 JSON으로 복사", onClick: () => void copyText(toJson(grid.columns, picked)) },
      { label: "행을 INSERT로 복사", onClick: () => void copyText(toInserts(driver, exportName || "table_name", grid.columns, picked)) },
      { label: "값 패널 열기", onClick: () => setShowValue(true) },
    ];
    const extra = grid.menu?.(sel) ?? [];
    return extra.length ? [...items, { separator: true }, ...extra] : items;
  };

  return (
    <div className="result">
      <div className="result-main">
        <DataGrid
          ref={ref}
          {...grid}
          menu={menu}
          onActive={(r, c) => {
            setActive({ r, c });
            grid.onActive?.(r, c);
          }}
        />
        {showValue && (
          <>
            <div className="split-v" onMouseDown={drag} />
            <div className="value-panel" style={{ width: valueW }}>
              <div className="value-head">
                <span className="value-title">{column ? `${column.name}  ·  ${column.typeName}` : "값"}</span>
                <button className="tb" title="복사" disabled={shown === null} onClick={() => shown !== null && void copyText(value as string)}>
                  복사
                </button>
                <button className="tb" title="닫기" onClick={() => setShowValue(false)}>
                  <Icon name="close" />
                </button>
              </div>
              <pre className="value-body">{value === null ? <span className="null">NULL</span> : (shown ?? "셀을 선택하세요")}</pre>
            </div>
          </>
        )}
      </div>
      <div className="result-foot">
        {footer}
        <span className="spacer" />
        <button className={"tb" + (showValue ? " on" : "")} title="선택한 셀의 전체 값 보기" onClick={() => setShowValue((v) => !v)}>
          <Icon name="panel" /> 값
        </button>
        <button
          className="tb"
          title="내보내기"
          disabled={!grid.rows.length}
          onClick={(e) => openMenuAt(e.currentTarget, exportMenu(driver, exportName, grid.columns, grid.rows))}
        >
          <Icon name="download" /> 내보내기
        </button>
      </div>
    </div>
  );
});
