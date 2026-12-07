import ExcelJS from "exceljs";
import { clientImportSchema } from "@salon/shared";
import { detectDelimiter, guessDateOrder, ImportFileError, mapRow, normalisePhone, parseDate, readTable, suggestColumns } from "../src/modules/clients/import-format";

const opts = (columns: Parameters<typeof mapRow>[2]["columns"], over: Partial<Parameters<typeof mapRow>[2]> = {}) => ({ columns, dateOrder: "dmy" as const, country: "IN", defaultSource: "Fresha import", ...over });

describe("reading the file", () => {
  it("reads a CSV with quotes, commas inside quotes, a BOM, CRLF and blank lines", async () => {
    const t = await readTable(Buffer.from('﻿\r\nFirst Name,Last Name,Notes\r\n"Neha","Sharma","likes ""balayage"", short"\r\n\r\nRiya,,\r\n'));
    expect(t.format).toBe("csv");
    expect(t.headers).toEqual(["First Name", "Last Name", "Notes"]);
    expect(t.rows).toEqual([
      ["Neha", "Sharma", 'likes "balayage", short'],
      ["Riya", "", ""],
    ]);
  });

  it("detects semicolon and tab separated files, ignoring separators inside quotes", async () => {
    expect(detectDelimiter('"a,b";c;d')).toBe(";");
    expect(detectDelimiter("a\tb\tc")).toBe("\t");
    expect(detectDelimiter("name")).toBe(",");
    expect((await readTable(Buffer.from("Name;Phone\nAsha;98765 43210\n"))).rows).toEqual([["Asha", "98765 43210"]]);
  });

  it("reads Windows-1252 text that isn't valid UTF-8", async () => {
    const t = await readTable(Buffer.concat([Buffer.from("Name\nJos"), Buffer.from([0xe9]), Buffer.from("\n")]));
    expect(t.rows).toEqual([["José"]]);
  });

  it("names blank headers and pads short rows", async () => {
    const t = await readTable(Buffer.from("Name,,Phone\nAsha\n"));
    expect(t.headers).toEqual(["Name", "Column 2", "Phone"]);
    expect(t.rows).toEqual([["Asha", "", ""]]);
  });

  it("reads the first sheet of an xlsx, with dates and long numbers as text", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Clients");
    ws.addRow(["Name", "Mobile", "Birthday", "Link"]);
    ws.addRow(["Asha Rao", 919876543210, new Date(Date.UTC(1990, 3, 3)), { text: "profile", hyperlink: "https://x.test" }]);
    const t = await readTable(Buffer.from(await wb.xlsx.writeBuffer()));
    expect(t.format).toBe("xlsx");
    expect(t.rows).toEqual([["Asha Rao", "919876543210", "1990-04-03", "profile"]]);
  });

  it("rejects empty files, headers without rows, old .xls files and binary junk", async () => {
    await expect(readTable(Buffer.alloc(0))).rejects.toThrow(ImportFileError);
    await expect(readTable(Buffer.from("Name,Phone\n"))).rejects.toThrow("headers but no clients");
    await expect(readTable(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2]))).rejects.toThrow(".xls");
    await expect(readTable(Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]))).rejects.toThrow("could not be opened");
    await expect(readTable(Buffer.from("a\u0000b"))).rejects.toThrow("CSV or Excel");
  });
});

describe("guessing columns", () => {
  it("maps common export headers", () => {
    expect(suggestColumns(["First Name", "Last Name", "Mobile Number", "Email", "Gender", "Date of Birth", "Address", "City", "Notes", "Client Tags", "Accepts Marketing", "Client ID"])).toEqual([
      "firstName", "lastName", "phone", "email", "gender", "birthday", "address", "address", "notes", "tags", "optInMarketing", null,
    ]);
  });

  it("uses a full name column only when there's no first name, and gives each single field to one column", () => {
    expect(suggestColumns(["Client Name", "Phone", "Mobile"])).toEqual(["fullName", "phone", null]);
    expect(suggestColumns(["Name", "First Name", "Surname"])).toEqual([null, "firstName", "lastName"]);
    expect(suggestColumns(["E-mail", "Email Marketing"])).toEqual(["email", "optInMarketing"]);
  });

  it("the options schema needs a name column and one column per single field", () => {
    expect(clientImportSchema.safeParse({ columns: ["phone"] }).success).toBe(false);
    expect(clientImportSchema.safeParse({ columns: ["fullName", "phone", "phone"] }).success).toBe(false);
    expect(clientImportSchema.safeParse({ columns: ["fullName", "notes", "notes", null] }).success).toBe(true);
  });
});

describe("dates", () => {
  it("reads ISO, numeric and written dates in the chosen order", () => {
    expect(parseDate("1990-04-03", "dmy")).toBe("1990-04-03");
    expect(parseDate("03/04/1990", "dmy")).toBe("1990-04-03");
    expect(parseDate("03/04/1990", "mdy")).toBe("1990-03-04");
    expect(parseDate("3.4.90", "dmy")).toBe("1990-04-03");
    expect(parseDate("3 Apr 1990", "mdy")).toBe("1990-04-03");
    expect(parseDate("April 3rd, 1990", "dmy")).toBe("1990-04-03");
    expect(parseDate("1990/04/03", "dmy")).toBe("1990-04-03");
  });

  it("refuses impossible or partial dates", () => {
    expect(parseDate("31/02/1990", "dmy")).toBeNull();
    expect(parseDate("13/13/1990", "dmy")).toBeNull();
    expect(parseDate("3 April", "dmy")).toBeNull();
    expect(parseDate("soon", "dmy")).toBeNull();
  });

  it("guesses the order from a part above 12, else from the salon's country", () => {
    expect(guessDateOrder(["01/02/1990", "25/12/1985"], "US")).toBe("dmy");
    expect(guessDateOrder(["12/25/1985"], "IN")).toBe("mdy");
    expect(guessDateOrder(["01/02/1990"], "US")).toBe("mdy");
    expect(guessDateOrder(["01/02/1990"], "IN")).toBe("dmy");
    expect(guessDateOrder(["1990-01-02"], "US")).toBe("ymd");
  });
});

describe("phones", () => {
  it("normalises local, trunk-prefixed, 00 and plus-less international numbers", () => {
    expect(normalisePhone("98765 43210", "IN")).toBe("+919876543210");
    expect(normalisePhone("098765-43210", "IN")).toBe("+919876543210");
    expect(normalisePhone("919876543210", "IN")).toBe("+919876543210");
    expect(normalisePhone("0044 20 7946 0958", "IN")).toBe("+442079460958");
    expect(normalisePhone("(415) 555-2671", "US")).toBe("+14155552671");
    expect(normalisePhone("447911123456", "US")).toBe("+447911123456");
  });

  it("refuses numbers that can't be real", () => {
    expect(normalisePhone("12345", "IN")).toBeNull();
    expect(normalisePhone("n/a", "IN")).toBeNull();
  });
});

describe("one row", () => {
  const cols = ["fullName", "phone", "email", "gender", "birthday", "notes", "notes", "tags", "optInMarketing"] as const;

  it("builds a client from a full row", () => {
    const r = mapRow(["Asha  Rao Iyer", "98765 43210", "ASHA@Example.com", "F", "03/04/1990", "allergic to PPD", "prefers mornings", "VIP; colour,vip", "yes"], 2, opts([...cols]));
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.client).toEqual({
      firstName: "Asha",
      lastName: "Rao Iyer",
      phone: "+919876543210",
      email: "asha@example.com",
      gender: "female",
      birthday: "1990-04-03",
      address: null,
      notes: "allergic to PPD\nprefers mornings",
      source: "Fresha import",
      optInMarketing: true,
      tags: ["VIP", "colour"],
    });
  });

  it("skips a row without a name (Pronto's rule)", () => {
    expect(mapRow(["", "9876543210", "", "", "", "", "", "", ""], 7, opts([...cols]))).toMatchObject({ row: 7, client: null, errors: ["No name"] });
  });

  it("fails a row with a bad phone or email, naming the value", () => {
    const r = mapRow(["Asha", "12345", "not-an-email", "", "", "", "", "", ""], 3, opts([...cols]));
    expect(r.client).toBeNull();
    expect(r.errors).toEqual(['Phone "12345" isn\'t a valid number', 'Email "not-an-email" isn\'t valid']);
  });

  it("keeps the client but drops an unreadable birthday, gender or consent with warnings", () => {
    const r = mapRow(["Asha", "", "", "sometimes", "31/02/1990", "", "", "", "maybe"], 4, opts([...cols]));
    expect(r.client).toMatchObject({ firstName: "Asha", gender: "unspecified", birthday: null, optInMarketing: false });
    expect(r.warnings).toHaveLength(3);
    const future = mapRow(["Asha", "", "", "", "01/01/2999", "", "", "", ""], 5, opts([...cols]));
    expect(future.client?.birthday).toBeNull();
    expect(future.warnings[0]).toContain("isn't a real birthday");
  });

  it("cuts long notes with a warning, and uses a lone last name as the first name", () => {
    const long = mapRow(["Asha", "", "", "", "", "x".repeat(1500), "y".repeat(1500), "", ""], 2, opts([...cols]));
    expect(long.client?.notes).toHaveLength(2000);
    expect(long.warnings).toEqual(["Notes cut to 2000 characters"]);
    expect(mapRow(["", "Rao"], 2, opts(["firstName", "lastName"])).client).toMatchObject({ firstName: "Rao", lastName: null });
  });

  it("fails a name longer than a client record allows", () => {
    expect(mapRow(["x".repeat(81)], 2, opts(["firstName"])).errors[0]).toMatch(/^First name:/);
  });
});
