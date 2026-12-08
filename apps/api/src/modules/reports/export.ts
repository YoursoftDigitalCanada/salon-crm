// The one report exporter (PLAN.md §6 "Reports … ?format=csv|xlsx", §2K "exports"). Every report (and the dashboard's,
// calls' and WhatsApp's) hands its tables here as sheets: CSV as the client and inventory exports write it (UTF-8 BOM so
// Excel reads accents and Hindi, CRLF, a cell that starts like a formula gets a leading ' so a spreadsheet shows it
// instead of running it), or XLSX with exceljs (the library the client and inventory exports already use), one
// worksheet per sheet, values as plain values (exceljs writes strings as text, never formulas).
import ExcelJS from "exceljs";
import { REPORT_FORMATS } from "@salon/shared";
import type { FastifyReply } from "fastify";

export { REPORT_FORMATS };
export type ReportFormat = (typeof REPORT_FORMATS)[number];
export type ExportCell = string | number | boolean | null | undefined;
/** money: a decimal string ("12.34") or number; percent: a fraction 0..1; date: "YYYY-MM-DD" or an ISO time (text). */
export type ExportColumnType = "text" | "number" | "money" | "percent" | "date";

export interface ExportColumn<R> {
  header: string;
  get: (row: R) => ExportCell;
  type?: ExportColumnType;
  /** A column whose rows hold different kinds of value (a label / value sheet): each row's own type, else `type`. */
  typeOf?: (row: R) => ExportColumnType | undefined;
  width?: number;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a sheet's rows are whatever its columns read
export interface ExportSheet<R = any> {
  title: string;
  columns: ExportColumn<R>[];
  rows: R[];
}

export interface ExportFile {
  name: string;
  type: string;
  body: Buffer;
}

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** A plain number written as text ("12", "-5.00"): not a formula, so it stays as it is (strict: digits only). */
const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;
/**
 * A cell a spreadsheet could run as a formula: its first non-blank character is = + - @ (or their full-width forms
 * ＝ ＋ － ＠, which some spreadsheets fold to the ASCII ones), or it starts with a tab / CR.
 */
const FORMULA_LIKE = /^(?:[\t\r]|\s*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20])/;

/** A CSV cell: text that could run as a formula gets a leading ' so a spreadsheet shows it as text (Phase 9). */
export function csvCell(v: ExportCell): string {
  if (v === null || v === undefined) return "";
  if (typeof v !== "string") return String(v);
  if (PLAIN_NUMBER.test(v)) return v;
  const safe = FORMULA_LIKE.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** An Excel sheet name: at most 31 characters, none of \\ / ? * [ ] :, unique in the book ("X", "X (2)", "X (3)"). */
export function sheetName(title: string, used: Set<string>): string {
  const base =
    title
      .replace(/[\\/?*[\]:]/g, " ")
      .slice(0, 31)
      .trim() || "Sheet";
  let name = base;
  for (let i = 2; used.has(name.toLowerCase()); i++) {
    const tail = ` (${i})`;
    name = `${base.slice(0, 31 - tail.length).trimEnd()}${tail}`;
  }
  used.add(name.toLowerCase());
  return name;
}

/** A file name part: lower case letters, digits and dashes only. */
export function safeName(base: string): string {
  return (
    base
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "report"
  );
}

const asNumber = (v: ExportCell): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

/** What a CSV shows for a cell of a column. */
function csvValue(type: ExportColumnType | undefined, v: ExportCell): string {
  if (type === "percent") {
    const n = asNumber(v);
    return n === null ? "" : `${(Math.round(n * 1000) / 10).toFixed(1)}%`;
  }
  // Numbers are written as numbers (a refund's "-5.00" is not a formula).
  if (type === "money") {
    const n = asNumber(v);
    return n === null ? "" : n.toFixed(2);
  }
  if (type === "number") {
    const n = asNumber(v);
    return n === null ? "" : String(n);
  }
  return csvCell(v);
}

/** What an XLSX cell holds for a column (numbers stay numbers, everything else text). */
function xlsxValue(
  type: ExportColumnType | undefined,
  v: ExportCell,
): string | number | boolean | null {
  if (v === null || v === undefined) return null;
  if (type === "money" || type === "number" || type === "percent") return asNumber(v);
  return typeof v === "boolean" || typeof v === "number" ? v : String(v);
}

const FORMAT: Partial<Record<ExportColumnType, string>> = { money: "#,##0.00", percent: "0.0%" };
/** A cell's type: the row's own (typeOf) or the column's. */
const typeAt = <R>(c: ExportColumn<R>, r: R): ExportColumnType | undefined =>
  c.typeOf?.(r) ?? c.type;

/** One or more tables as a CSV (blocks with their title, separated by an empty line) or an XLSX (one sheet each). */
export async function renderExport(
  format: "csv" | "xlsx",
  base: string,
  sheets: ExportSheet[],
): Promise<ExportFile> {
  const name = safeName(base);
  if (format === "csv") {
    const blocks = sheets.map((s) => {
      const lines = [
        s.columns.map((c) => csvCell(c.header)).join(","),
        ...s.rows.map((r) => s.columns.map((c) => csvValue(typeAt(c, r), c.get(r))).join(",")),
      ];
      return sheets.length > 1 ? [csvCell(s.title), ...lines] : lines;
    });
    const body = blocks.map((b) => b.join("\r\n")).join("\r\n\r\n");
    return {
      name: `${name}.csv`,
      type: "text/csv; charset=utf-8",
      body: Buffer.from(`\ufeff${body}\r\n`, "utf8"),
    };
  }
  const wb = new ExcelJS.Workbook();
  const used = new Set<string>();
  for (const s of sheets) {
    const title = sheetName(s.title, used);
    const ws = wb.addWorksheet(title, { views: [{ state: "frozen", ySplit: 1 }] });
    ws.columns = s.columns.map((c) => ({
      header: c.header,
      width: c.width ?? Math.max(12, c.header.length + 2),
      style: FORMAT[c.type ?? "text"] ? { numFmt: FORMAT[c.type ?? "text"] } : {},
    }));
    ws.getRow(1).font = { bold: true };
    for (const r of s.rows) {
      const row = ws.addRow(s.columns.map((c) => xlsxValue(typeAt(c, r), c.get(r))));
      // A row-typed cell gets its own number format (money 2 decimals, percent), as a typed column's cells do.
      s.columns.forEach((c, i) => {
        const fmt = c.typeOf ? FORMAT[typeAt(c, r) ?? "text"] : undefined;
        if (fmt) row.getCell(i + 1).numFmt = fmt;
      });
    }
  }
  return { name: `${name}.xlsx`, type: XLSX_TYPE, body: Buffer.from(await wb.xlsx.writeBuffer()) };
}

/**
 * A report's answer: the JSON as it is, or (csv/xlsx) the download. Use in a handler declared with
 * `@Res({ passthrough: true }) reply: FastifyReply`; `toSheets` runs only for a file.
 */
export async function respond<T>(
  reply: FastifyReply,
  format: ReportFormat,
  data: T,
  base: string,
  toSheets: (data: T) => ExportSheet[],
): Promise<T | Buffer> {
  if (format === "json") return data;
  const f = await renderExport(format, base, toSheets(data));
  reply
    .header("content-type", f.type)
    .header("content-disposition", `attachment; filename="${f.name}"`)
    .header("cache-control", "private, no-store")
    .header("x-content-type-options", "nosniff");
  return f.body;
}
