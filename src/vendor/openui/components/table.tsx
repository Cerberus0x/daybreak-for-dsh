"use client";

import { defineComponent } from "@openuidev/react-lang";
import { ChevronDown, ChevronsUpDown, ChevronUp } from "lucide-react";
import { useMemo, useState } from "react";
import { z } from "zod/v4";
import { inline } from "./markdown";
import { cx } from "./style";

const NUMERIC = /^[-+−]?[$€£¥￥₹]?\s?\d[\d,]*(\.\d+)?\s?(%|[kKmMbB]|bn)?$/;
const SORT_NUMBER = /^([+−-])?\s*[$€£¥￥₹]?\s*([+−-])?\s*(\d[\d,]*(?:\.\d+)?)\s*(%|k|m|b|bn)?$/i;
const EMPTY_TEXT = /^(n\/a|\u2014|\u2013|-)$/i;
const isElement = (value: unknown) => !!value && typeof value === "object" && (value as { type?: unknown }).type === "element";

function isEmptyCell(value: unknown): boolean {
  if (value == null) return true;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" || EMPTY_TEXT.test(trimmed);
  }
  return false;
}

/** Parses numbers including commas, currency prefixes ($/€/£/¥/₹), %, and k/m/b/bn suffixes. */
export function parseSortableNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const match = SORT_NUMBER.exec(value.trim());
  if (!match) return null;
  if (match[1] && match[2]) return null;
  const sign = match[1] === "-" || match[1] === "−" || match[2] === "-" || match[2] === "−" ? -1 : 1;
  const base = Number(match[3].replace(/,/g, ""));
  if (!Number.isFinite(base)) return null;
  const suffix = (match[4] ?? "").toLowerCase();
  const mult = suffix === "k" ? 1e3 : suffix === "m" ? 1e6 : suffix === "b" || suffix === "bn" ? 1e9 : 1;
  return sign * base * mult;
}

function cellText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(cellText).join(" ").trim();
  if (isElement(value)) {
    const props = (value as { props?: Record<string, unknown> }).props;
    if (props) {
      for (const key of ["text", "label", "title", "value", "children"]) {
        if (props[key] != null) return cellText(props[key]);
      }
    }
    return "";
  }
  return String(value);
}

/** Returns a new sorted array without mutating `rows`, keeping empty/nullish cells last. */
export function sortTableRows(rows: unknown[][], col: number, dir: "asc" | "desc"): unknown[][] {
  const factor = dir === "asc" ? 1 : -1;
  return rows
    .map((row, idx) => ({ row, idx }))
    .sort((a, b) => {
      const av = a.row[col];
      const bv = b.row[col];
      const ae = isEmptyCell(av);
      const be = isEmptyCell(bv);
      if (ae && be) return a.idx - b.idx;
      if (ae) return 1;
      if (be) return -1;
      const an = parseSortableNumber(av);
      const bn = parseSortableNumber(bv);
      const cmp =
        an !== null && bn !== null
          ? an - bn
          : cellText(av).localeCompare(cellText(bv), undefined, { numeric: true, sensitivity: "base" });
      return cmp !== 0 ? cmp * factor : a.idx - b.idx;
    })
    .map((entry) => entry.row);
}

function SortIcon({ dir }: { dir: "asc" | "desc" | null }) {
  if (dir === "asc") return <ChevronUp className="iui-table-sort-icon" size={13} aria-hidden="true" />;
  if (dir === "desc") return <ChevronDown className="iui-table-sort-icon" size={13} aria-hidden="true" />;
  return <ChevronsUpDown className="iui-table-sort-icon" size={13} aria-hidden="true" />;
}

export const Table = defineComponent({
  name: "Table",
  props: z.object({
    columns: z.array(z.string()),
    rows: z.array(z.array(z.any())),
  }),
  description: "Each row lists its cells in column order; a cell may be a component. Number columns align right. Clicking a header sorts client-side.",
  component: function TableView({ props, renderNode }) {
    const columns = useMemo(
      () => (Array.isArray(props.columns) ? props.columns.map((c) => String(c ?? "")) : []),
      [props.columns],
    );
    const rows = useMemo(
      () => (Array.isArray(props.rows) ? props.rows : []).filter(Array.isArray) as unknown[][],
      [props.rows],
    );
    const [sort, setSort] = useState<{ col: number; dir: "asc" | "desc" } | null>(null);
    const activeSort = sort && sort.col >= 0 && sort.col < columns.length ? sort : null;

    const toggleSort = (col: number) => {
      setSort((prev) => {
        if (!prev || prev.col !== col) return { col, dir: "asc" };
        if (prev.dir === "asc") return { col, dir: "desc" };
        return null;
      });
    };

    // A column of numbers (or amounts like "$1.2k" and "45%") aligns right.
    const numeric = useMemo(
      () =>
        columns.map((_, c) => {
          const cells = rows.map((r) => r[c]).filter((v) => !isEmptyCell(v));
          return cells.length > 0 && cells.every((v) => typeof v === "number" || (typeof v === "string" && NUMERIC.test(v.trim())));
        }),
      [columns, rows],
    );

    const indexedRows = useMemo(() => {
      const entries = rows.map((row, idx) => ({ row, idx }));
      if (!activeSort) return entries;
      const factor = activeSort.dir === "asc" ? 1 : -1;
      const col = activeSort.col;
      return entries.sort((a, b) => {
        const av = a.row[col];
        const bv = b.row[col];
        const ae = isEmptyCell(av);
        const be = isEmptyCell(bv);
        if (ae && be) return a.idx - b.idx;
        if (ae) return 1;
        if (be) return -1;
        const an = parseSortableNumber(av);
        const bn = parseSortableNumber(bv);
        const cmp =
          an !== null && bn !== null
            ? an - bn
            : cellText(av).localeCompare(cellText(bv), undefined, { numeric: true, sensitivity: "base" });
        return cmp !== 0 ? cmp * factor : a.idx - b.idx;
      });
    }, [rows, activeSort]);

    const cell = (value: unknown) =>
      isElement(value)
        ? renderNode(value)
        : typeof value === "number"
          ? value.toLocaleString("en-US", { maximumFractionDigits: 2 })
          : inline(String(value ?? ""));

    return (
      <div className="iui-table-scroll">
        <table className="iui-table">
          <thead>
            <tr>
              {columns.map((c, i) => {
                const isSorted = activeSort?.col === i;
                return (
                  <th
                    key={i}
                    className={cx(numeric[i] && "is-numeric", isSorted && "is-sorted")}
                    aria-sort={isSorted ? (activeSort.dir === "asc" ? "ascending" : "descending") : "none"}
                  >
                    <button type="button" className="iui-table-sort" onClick={() => toggleSort(i)}>
                      <span>{c}</span>
                      <SortIcon dir={isSorted ? activeSort.dir : null} />
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {indexedRows.map(({ row, idx }) => (
              <tr key={idx}>
                {columns.map((_, c) => (
                  <td key={c} className={cx(numeric[c] && "is-numeric")}>
                    {cell(row[c])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  },
});
