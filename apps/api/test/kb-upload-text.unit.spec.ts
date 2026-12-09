// Phase 18D: what an uploaded knowledge document is (from its bytes) and its text (upload-text.ts and its worker
// thread). No database: each file type, an empty or scanned PDF, a password-protected PDF, a damaged file, wrong types
// and names, and the text limit.
import {
  extractUploadText,
  sniffUpload,
  UPLOAD_MAX_CHARS,
  UploadTextError,
} from "../src/modules/knowledge/upload-text";
import { makeDocx, makePdf, makeZip, PNG } from "./kb-files";

const code = async (p: Promise<unknown> | (() => unknown)) => {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    return e instanceof UploadTextError ? e.code : `other: ${String(e)}`;
  }
  return "no error";
};

describe("sniffUpload", () => {
  it("knows each kind by its bytes, and checks the name agrees", async () => {
    expect(sniffUpload(makePdf(["Hello"]), "Menu.PDF")).toBe("pdf");
    expect(sniffUpload(await makeDocx(["Hello"]), "about.docx")).toBe("docx");
    expect(sniffUpload(Buffer.from("Opening hours: 9 to 5"), "hours.txt")).toBe("txt");
    expect(sniffUpload(Buffer.from("# About us\nWe cut hair."), "about.md")).toBe("md");
    expect(sniffUpload(Buffer.from("﻿Bonjour, ça va très bien"), "fr.txt")).toBe("txt");
  });

  it("refuses wrong types whatever their name says", async () => {
    expect(await code(() => sniffUpload(PNG, "photo.pdf"))).toBe("WRONG_TYPE");
    expect(await code(() => sniffUpload(PNG, "photo.txt"))).toBe("WRONG_TYPE");
    expect(
      await code(() =>
        sniffUpload(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]), "old.doc"),
      ),
    ).toBe("OLD_WORD");
    expect(
      await code(() =>
        sniffUpload(Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]), "setup.txt"),
      ),
    ).toBe("WRONG_TYPE");
    expect(await code(async () => sniffUpload(await makeZip(), "archive.zip"))).toBe("WRONG_TYPE");
    // A PDF named .txt, a text named .pdf: one of the two is wrong.
    expect(await code(() => sniffUpload(makePdf(["Hello"]), "notes.txt"))).toBe("TYPE_MISMATCH");
    expect(await code(() => sniffUpload(Buffer.from("plain words here"), "menu.pdf"))).toBe(
      "TYPE_MISMATCH",
    );
    expect(await code(() => sniffUpload(Buffer.alloc(0), "empty.txt"))).toBe("EMPTY");
  });
});

describe("extractUploadText", () => {
  it("reads a PDF, a Word file, text and Markdown", async () => {
    expect(
      await extractUploadText(
        "pdf",
        makePdf(["Parking is free behind the salon.", "We open at 9 on Sundays."]),
      ),
    ).toBe("Parking is free behind the salon.\nWe open at 9 on Sundays.");
    const docx = await extractUploadText(
      "docx",
      await makeDocx(["About us", "Family run since 1998 & proud of it."]),
    );
    expect(docx).toBe("About us\nFamily run since 1998 & proud of it.");
    expect(docx).not.toContain("DELETED");
    expect(
      await extractUploadText(
        "txt",
        Buffer.from("Gift cards\r\n\r\n\r\n\r\nare sold at the desk.  "),
      ),
    ).toBe("Gift cards\n\nare sold at the desk.");
    expect(
      await extractUploadText("md", Buffer.from("# Policies\n\n- Arrive 5 minutes early please")),
    ).toBe("# Policies\n\n- Arrive 5 minutes early please");
  });

  it("says when a PDF has no text (scanned), is protected by a password, or is damaged", async () => {
    const scanned = await code(extractUploadText("pdf", makePdf([])));
    expect(scanned).toBe("NO_TEXT");
    await expect(extractUploadText("pdf", makePdf([]))).rejects.toThrow(
      /No text found in this PDF/,
    );
    expect(
      await code(
        extractUploadText("pdf", makePdf(["Secret prices for members only"], { encrypt: true })),
      ),
    ).toBe("ENCRYPTED");
    expect(
      await code(
        extractUploadText(
          "pdf",
          Buffer.from("%PDF-1.7\nthis is not really a pdf at all, just junk bytes"),
        ),
      ),
    ).toMatch(/CORRUPT|NO_TEXT/);
    expect(
      await code(
        extractUploadText("pdf", Buffer.concat([makePdf(["Cut in half"]).subarray(0, 120)])),
      ),
    ).toMatch(/CORRUPT|NO_TEXT/);
    expect(
      await code(extractUploadText("docx", Buffer.from("PK\u0003\u0004 not a real zip"))),
    ).toBe("CORRUPT");
    expect(await code(extractUploadText("docx", await makeZip()))).toBe("WRONG_TYPE");
    expect(await code(extractUploadText("txt", Buffer.from("   \n\n  ")))).toBe("NO_TEXT");
  });

  it("refuses a document with more text than one document may hold", async () => {
    const long = Buffer.from(
      "Our salon offers many services. ".repeat(Math.ceil(UPLOAD_MAX_CHARS / 30) + 10),
    );
    expect(await code(extractUploadText("txt", long))).toBe("TOO_MUCH_TEXT");
    const words = Array.from(
      { length: 400 },
      (_, i) => `Paragraph ${i} ${"lorem ipsum dolor sit amet ".repeat(20)}`,
    );
    expect(await code(extractUploadText("docx", await makeDocx(words), 10_000))).toBe(
      "TOO_MUCH_TEXT",
    );
  });
});
