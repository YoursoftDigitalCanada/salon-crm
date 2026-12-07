import { birthdaySchema, clientCreateSchema, type ClientImport, type DATE_ORDERS, IMPORT_MAX_COLUMNS, IMPORT_MAX_ROWS, type ImportField } from "@salon/shared";
import { parse } from "csv-parse/sync";
import ExcelJS from "exceljs";
import { type CountryCode, parsePhoneNumberFromString } from "libphonenumber-js";

/**
 * Reading a client list exported from another system (PLAN.md §6 "CSV/Excel import with column auto-detect").
 * Pure: no database, so the parsing and mapping rules are unit tested on their own.
 *
 * Pronto's importer guesses columns from header keywords (name / phone / email / notes) and skips rows without a name;
 * the agent repo's lead import parses with csv-parse and normalises phones with libphonenumber. This follows both, with
 * more fields, and the guess is only a suggestion: the person checks and changes the mapping before anything is saved.
 */

export type DateOrder = (typeof DATE_ORDERS)[number];
export interface Table {
  format: "csv" | "xlsx";
  headers: string[];
  rows: string[][];
}

export class ImportFileError extends Error {}

const XLSX_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0]);

/** What a file holds, for the messages ("clients", "products"), and how many rows it may have. */
export interface TableLimits {
  noun: string;
  maxRows: number;
}
const CLIENT_LIMITS: TableLimits = { noun: "clients", maxRows: IMPORT_MAX_ROWS };
const tooMany = (l: TableLimits) => new ImportFileError(`A file can have at most ${l.maxRows.toLocaleString("en")} ${l.noun}; split it and import each part`);

/** Reads the first sheet of an .xlsx, or a CSV/TSV/semicolon file (UTF-8, or Windows-1252 as older Excel saves). */
export async function readTable(file: Buffer, limits: TableLimits = CLIENT_LIMITS): Promise<Table> {
  if (file.length === 0) throw new ImportFileError("The file is empty");
  if (file.subarray(0, 4).equals(OLE_MAGIC)) throw new ImportFileError("This is an old Excel file (.xls). Save it as .xlsx or .csv and try again");
  const raw = file.subarray(0, 4).equals(XLSX_MAGIC) ? await readXlsx(file, limits) : readCsv(file);
  const format = file.subarray(0, 4).equals(XLSX_MAGIC) ? "xlsx" : "csv";
  // Leading blank lines and fully blank rows are dropped; the first row left holds the headers.
  const rows = raw.map((r) => r.map((c) => c.trim())).filter((r) => r.some(Boolean));
  if (rows.length === 0) throw new ImportFileError("The file has no rows");
  const width = Math.max(...rows.map((r) => r.length));
  if (width > IMPORT_MAX_COLUMNS) throw new ImportFileError(`The file has more than ${IMPORT_MAX_COLUMNS} columns`);
  const headers = Array.from({ length: width }, (_, i) => rows[0]?.[i] || `Column ${i + 1}`);
  const body = rows.slice(1).map((r) => Array.from({ length: width }, (_, i) => r[i] ?? ""));
  if (body.length === 0) throw new ImportFileError(`The file has headers but no ${limits.noun}`);
  if (body.length > limits.maxRows) throw tooMany(limits);
  return { format, headers, rows: body };
}

function decodeText(file: Buffer): string {
  if (file.subarray(0, 2).equals(Buffer.from([0xff, 0xfe])) || file.subarray(0, 2).equals(Buffer.from([0xfe, 0xff]))) {
    return new TextDecoder(file[0] === 0xff ? "utf-16le" : "utf-16be").decode(file);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(file);
  } catch {
    return new TextDecoder("windows-1252").decode(file);
  }
}

/** The separator that splits the header line into the most columns, counting only outside quotes. */
export function detectDelimiter(firstLine: string): string {
  const counts: Record<string, number> = { ",": 0, ";": 0, "\t": 0, "|": 0 };
  let quoted = false;
  for (const ch of firstLine) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch in counts) counts[ch] = (counts[ch] ?? 0) + 1;
  }
  const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return best && best[1] > 0 ? best[0] : ",";
}

function readCsv(file: Buffer): string[][] {
  const text = decodeText(file).replace(/^\uFEFF/, "");
  if (text.includes("\u0000")) throw new ImportFileError("Use a CSV or Excel (.xlsx) file");
  const firstLine = text.split(/\r?\n/).find((l) => l.trim()) ?? "";
  try {
    return parse(text, { delimiter: detectDelimiter(firstLine), relax_column_count: true, relax_quotes: true, skip_empty_lines: true, bom: true }) as string[][];
  } catch (err) {
    throw new ImportFileError(`The file could not be read as CSV (${(err as Error).message.split(":")[0]})`);
  }
}

/** Excel stores dates as dates and long phone numbers as numbers; both come back as text here. */
function cellText(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? "" : v.toISOString().slice(0, 10);
  if (typeof v === "number") return Number.isInteger(v) ? v.toFixed(0) : String(v);
  if (typeof v === "string" || typeof v === "boolean") return String(v);
  if ("richText" in v) return v.richText.map((t) => t.text).join("");
  if ("formula" in v || "sharedFormula" in v) return cellText((v as { result?: ExcelJS.CellValue }).result ?? null);
  if ("text" in v) return String(v.text);
  if ("error" in v) return "";
  return "";
}

async function readXlsx(file: Buffer, limits: TableLimits): Promise<string[][]> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(file as unknown as ArrayBuffer);
  } catch {
    throw new ImportFileError("The Excel file could not be opened");
  }
  const sheet = wb.worksheets.find((s) => s.actualRowCount > 0);
  if (!sheet) throw new ImportFileError("The file has no rows");
  if (sheet.actualRowCount > limits.maxRows + 1) throw tooMany(limits);
  const out: string[][] = [];
  sheet.eachRow({ includeEmpty: false }, (row) => {
    const cells: string[] = [];
    row.eachCell({ includeEmpty: true }, (cell, col) => {
      cells[col - 1] = cellText(cell.value);
    });
    out.push(Array.from(cells, (c) => c ?? ""));
  });
  return out;
}

/* ---------------- guessing the columns ---------------- */

const norm = (h: string) =>
  h
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** Whole-header matches, checked first. */
const EXACT: Record<ImportField, string[]> = {
  firstName: ["first name", "firstname", "first", "given name", "forename", "fname"],
  lastName: ["last name", "lastname", "last", "surname", "family name", "lname"],
  fullName: ["name", "full name", "fullname", "client name", "customer name", "contact name", "client", "customer", "contact"],
  phone: ["phone", "mobile", "mobile number", "mobile phone", "cell", "cell phone", "cellphone", "telephone", "tel", "phone number", "contact number", "whatsapp", "whatsapp number", "number"],
  email: ["email", "e mail", "email address", "e mail address", "mail"],
  gender: ["gender", "sex"],
  birthday: ["birthday", "birth date", "birthdate", "date of birth", "dob", "birth day"],
  address: ["address", "street", "street address", "address line 1", "address 1", "address line 2", "address 2", "city", "suburb", "town", "state", "province", "region", "postcode", "post code", "postal code", "zip", "zip code", "country"],
  notes: ["notes", "note", "comments", "comment", "memo", "client notes", "customer notes", "remarks", "additional info", "alerts", "client alert"],
  tags: ["tags", "tag", "labels", "label"],
  source: ["source", "referral source", "client source", "lead source", "how did you hear about us", "acquisition"],
  optInMarketing: ["accepts marketing", "marketing", "marketing consent", "marketing opt in", "opt in marketing", "newsletter", "subscribed", "email marketing", "sms marketing"],
};

/** Words that give a header away when no whole-header match was found ("Mobile Number (primary)"), checked in this order. */
const CONTAINS: [ImportField, RegExp][] = [
  ["optInMarketing", /\bmarketing\b|\bnewsletter\b|\bopt ?in\b/],
  ["firstName", /\bfirst\b.*\bname\b|\bgiven name\b/],
  ["lastName", /\blast\b.*\bname\b|\bsurname\b|\bfamily name\b/],
  ["email", /\be ?mail\b/],
  ["phone", /\bphone\b|\bmobile\b|\bcell\b|\btel\b|\btelephone\b|\bwhatsapp\b/],
  ["birthday", /\bbirth|\bdob\b|\bbirthday\b/],
  ["gender", /\bgender\b|\bsex\b/],
  ["notes", /\bnotes?\b|\bcomments?\b|\bremarks?\b/],
  ["address", /\baddress\b|\bstreet\b|\bpost ?code\b|\bzip\b/],
  ["tags", /\btags?\b|\blabels?\b/],
  ["fullName", /\bname\b/],
];

const MULTI = new Set<ImportField>(["address", "notes", "tags"]);

/** One suggested field per column (null = ignore). A single-value field goes to the first column that fits. */
export function suggestColumns(headers: string[]): (ImportField | null)[] {
  const out: (ImportField | null)[] = headers.map(() => null);
  const taken = new Set<ImportField>();
  const keys = headers.map(norm);
  const claim = (i: number, f: ImportField) => {
    if (out[i] || (taken.has(f) && !MULTI.has(f))) return;
    out[i] = f;
    taken.add(f);
  };
  keys.forEach((k, i) => {
    for (const [f, words] of Object.entries(EXACT) as [ImportField, string[]][]) if (words.includes(k)) return claim(i, f);
  });
  keys.forEach((k, i) => {
    if (out[i]) return;
    for (const [f, re] of CONTAINS) {
      if (re.test(k) && !(taken.has(f) && !MULTI.has(f))) return claim(i, f);
    }
  });
  // A file with first and last name columns doesn't also need a full name ("Name" may then be a salutation or a duplicate).
  if (taken.has("firstName")) out.forEach((f, i) => f === "fullName" && (out[i] = null));
  return out;
}

/* ---------------- dates ---------------- */

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const NUMERIC_DATE = /^(\d{1,4})[/.\- ](\d{1,2})[/.\- ](\d{1,4})/;

/** Countries that write the month first; everyone else here gets day first. */
const MONTH_FIRST = new Set(["US", "PH", "FM", "MH", "PW"]);

/**
 * How the file writes its dates. A part above 12 settles it (31/01 can only be day first); a file where every date is
 * ambiguous gets the salon's country convention, and the person can change it before importing.
 */
export function guessDateOrder(values: string[], country: string): DateOrder {
  let dmy = false;
  let mdy = false;
  for (const v of values) {
    const m = NUMERIC_DATE.exec(v.trim());
    if (!m) continue;
    const [, p1 = "", p2 = ""] = m;
    if (p1.length === 4) return "ymd";
    if (Number(p1) > 12) dmy = true;
    if (Number(p2) > 12) mdy = true;
  }
  if (dmy !== mdy) return dmy ? "dmy" : "mdy";
  return MONTH_FIRST.has(country.toUpperCase()) ? "mdy" : "dmy";
}

const pad = (n: number) => String(n).padStart(2, "0");
const real = (y: number, m: number, d: number) => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? `${y}-${pad(m)}-${pad(d)}` : null;
};
const fullYear = (y: number) => (y >= 100 ? y : y + (y > (new Date().getUTCFullYear() % 100) ? 1900 : 2000));

/** "1990-04-03", "03/04/1990", "3 Apr 1990", "April 3, 1990" → "1990-04-03"; anything else → null. */
export function parseDate(value: string, order: DateOrder): string | null {
  const v = value.trim();
  if (!v) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/.exec(v);
  if (iso) return real(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const n = NUMERIC_DATE.exec(v);
  if (n) {
    const [, s1 = "", s2 = "", s3 = ""] = n;
    const [a, b, c] = [Number(s1), Number(s2), Number(s3)];
    if (s1.length === 4) return real(a, b, c);
    if (s3.length !== 4 && s3.length !== 2) return null;
    return order === "mdy" ? real(fullYear(c), a, b) : order === "dmy" ? real(fullYear(c), b, a) : null;
  }
  const words = v.toLowerCase().replace(/,/g, " ").split(/\s+/).filter(Boolean);
  if (words.length === 3) {
    const mi = words.findIndex((w) => MONTHS.includes(w.slice(0, 3)) && /^[a-z]+\.?$/.test(w));
    const [n1 = "", n2 = ""] = words.filter((_, i) => i !== mi).map((w) => w.replace(/(st|nd|rd|th)$/, ""));
    const month = words[mi] ?? "";
    if (mi >= 0 && /^\d+$/.test(n1) && /^\d+$/.test(n2)) {
      const [d, y] = n1.length === 4 ? [Number(n2), Number(n1)] : [Number(n1), Number(n2)];
      return real(fullYear(y), MONTHS.indexOf(month.slice(0, 3)) + 1, d);
    }
  }
  return null;
}

/* ---------------- one row → one client ---------------- */

export interface MappedClient {
  firstName: string;
  lastName: string | null;
  phone: string | null;
  email: string | null;
  gender: "female" | "male" | "other" | "unspecified";
  birthday: string | null;
  address: string | null;
  notes: string | null;
  source: string | null;
  optInMarketing: boolean;
  tags: string[];
}

export interface MappedRow {
  row: number; // as numbered in a spreadsheet: the header is row 1
  client: MappedClient | null;
  errors: string[];
  warnings: string[];
}

const GENDER: Record<string, MappedClient["gender"]> = {
  f: "female", female: "female", woman: "female", w: "female", lady: "female", girl: "female", femme: "female", mujer: "female", donna: "female", feminino: "female", femenino: "female", femminile: "female",
  m: "male", male: "male", man: "male", gentleman: "male", boy: "male", homme: "male", hombre: "male", uomo: "male", masculino: "male", maschile: "male",
  other: "other", "non binary": "other", nonbinary: "other", nb: "other", x: "other",
  unknown: "unspecified", unspecified: "unspecified", "prefer not to say": "unspecified", "not specified": "unspecified", "n a": "unspecified", na: "unspecified",
};
const YES = new Set(["yes", "y", "true", "1", "x", "subscribed", "opted in", "opt in", "on", "si", "sim", "ja", "oui"]);
const NO = new Set(["no", "n", "false", "0", "", "unsubscribed", "opted out", "opt out", "off", "nao"]);

/** A phone in international form, read the way the salon's country writes numbers locally. */
export function normalisePhone(value: string, country: string): string | null {
  const v = value.trim().replace(/^'/, "");
  if (!v) return null;
  // "00" is the international prefix in most of the world; "+" got lost on the way through Excel for numbers like 919876543210.
  const p = parsePhoneNumberFromString(v.startsWith("00") ? `+${v.slice(2)}` : v, country as CountryCode);
  if (p?.isValid()) return p.number;
  const digits = v.replace(/\D/g, "");
  if (!v.startsWith("+") && digits.length > 10) {
    const intl = parsePhoneNumberFromString(`+${digits}`);
    if (intl?.isValid()) return intl.number;
  }
  return null;
}

const join = (parts: string[], sep: string) => {
  const s = parts.map((p) => p.trim()).filter(Boolean).join(sep);
  return s || null;
};

/**
 * Turns one row into a client, or explains why it can't. Pronto's rules: no name, no client. A phone or email that
 * isn't valid fails the row (fix it in the file and import again); a birthday or gender that can't be read is left
 * out with a warning, since the client is still worth having.
 */
export function mapRow(cells: string[], rowNo: number, opts: { columns: ClientImport["columns"]; dateOrder: DateOrder; country: string; defaultSource: string }): MappedRow {
  const by = new Map<ImportField, string[]>();
  opts.columns.forEach((f, i) => {
    if (f) by.set(f, [...(by.get(f) ?? []), cells[i] ?? ""]);
  });
  const one = (f: ImportField) => (by.get(f)?.[0] ?? "").trim();
  const errors: string[] = [];
  const warnings: string[] = [];

  let firstName = one("firstName");
  let lastName = one("lastName");
  if (!firstName && one("fullName")) {
    const parts = one("fullName").split(/\s+/);
    firstName = parts[0] ?? "";
    lastName = lastName || parts.slice(1).join(" ");
  }
  if (!firstName && lastName) [firstName, lastName] = [lastName, ""];
  if (!firstName) return { row: rowNo, client: null, errors: ["No name"], warnings };

  const rawPhone = one("phone");
  const phone = rawPhone ? normalisePhone(rawPhone, opts.country) : null;
  if (rawPhone && !phone && /\d/.test(rawPhone)) errors.push(`Phone "${rawPhone}" isn't a valid number`);

  const rawGender = norm(one("gender"));
  let gender: MappedClient["gender"] = "unspecified";
  if (rawGender) {
    if (GENDER[rawGender]) gender = GENDER[rawGender];
    else warnings.push(`Gender "${one("gender")}" not recognised; left blank`);
  }

  let birthday: string | null = null;
  const rawBirthday = one("birthday");
  if (rawBirthday) {
    birthday = parseDate(rawBirthday, opts.dateOrder);
    if (!birthday) warnings.push(`Birthday "${rawBirthday}" couldn't be read; left blank`);
  }

  const rawOpt = norm(one("optInMarketing"));
  const optInMarketing = YES.has(rawOpt);
  if (!YES.has(rawOpt) && !NO.has(rawOpt)) warnings.push(`Marketing consent "${one("optInMarketing")}" not recognised; treated as no`);

  // One tag per name ignoring case, spelled as it first appears.
  const tagNames = new Map<string, string>();
  for (const t of (by.get("tags") ?? []).flatMap((v) => v.split(/[,;|]/)).map((v) => v.trim().slice(0, 40))) {
    if (t && !tagNames.has(t.toLowerCase())) tagNames.set(t.toLowerCase(), t);
  }
  const tags = [...tagNames.values()].slice(0, 50);

  if (birthday && !birthdaySchema.safeParse(birthday).success) {
    warnings.push(`Birthday "${rawBirthday}" isn't a real birthday; left blank`);
    birthday = null;
  }

  // Long free text is cut to what a client record holds, with a warning, rather than losing the client.
  const clip = (f: "address" | "notes", sep: string, max: number) => {
    const v = join(by.get(f) ?? [], sep);
    if (v && v.length > max) {
      warnings.push(`${f === "address" ? "Address" : "Notes"} cut to ${max} characters`);
      return v.slice(0, max);
    }
    return v;
  };

  // The same rules as adding a client by hand.
  const check = clientCreateSchema.safeParse({
    firstName,
    lastName: lastName || null,
    phone,
    email: one("email"),
    address: clip("address", ", ", 300),
    notes: clip("notes", "\n", 2000),
    source: (one("source") || opts.defaultSource).slice(0, 60),
  });
  if (!check.success) {
    const label: Record<string, string> = { firstName: "First name", lastName: "Last name" };
    for (const issue of check.error.issues) {
      const field = String(issue.path[0] ?? "");
      errors.push(field === "email" ? `Email "${one("email")}" isn't valid` : `${label[field] ?? field}: ${issue.message.toLowerCase()}`);
    }
  }
  if (errors.length) return { row: rowNo, client: null, errors, warnings };
  const d = check.data!;
  return {
    row: rowNo,
    client: {
      firstName: d.firstName,
      lastName: d.lastName ?? null,
      phone: d.phone ?? null,
      email: d.email ?? null,
      gender,
      birthday,
      address: d.address ?? null,
      notes: d.notes ?? null,
      source: d.source ?? null,
      optInMarketing,
      tags,
    },
    errors,
    warnings,
  };
}
