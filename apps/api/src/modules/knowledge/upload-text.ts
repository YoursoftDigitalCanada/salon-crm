// Uploaded documents for the knowledge base (Phase 18D): what a file really is, from its bytes (the browser's type and
// the file name's extension are only claims, as for client files: clients/files.ts), and its text. PDF and Word
// (.docx) are read in a worker thread (upload-text.worker.mjs) with a time and memory limit; plain text and Markdown
// here. Old Word (.doc), images, spreadsheets and anything else are refused with a plain message.
import { join } from "node:path";
import { Worker } from "node:worker_threads";

/** What one salon may upload (Phase 18D; SECURITY.md "Uploads" row). */
export const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
/** Uploaded documents a salon may keep. */
export const MAX_UPLOADS = 20;
/** The text of one document at most (characters). */
export const UPLOAD_MAX_CHARS = 150_000;
/** The text of all of a salon's uploaded documents together at most (characters). */
export const UPLOADS_TOTAL_MAX_CHARS = 400_000;
/** Fewer letters or digits than this and a file has "no text" (a scanned PDF, an empty file). */
export const MIN_TEXT_CHARS = 20;
/** How long reading one PDF or .docx may take; and the worker thread's heap. */
const EXTRACT_TIMEOUT_MS = 30_000;
const EXTRACT_HEAP_MB = 256;

export const UPLOAD_KINDS = ["pdf", "docx", "txt", "md"] as const;
export type UploadKind = (typeof UPLOAD_KINDS)[number];
export const UPLOAD_TYPES: Record<UploadKind, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
};

/** Why a file was refused or couldn't be read: a code for the page and words for the owner. */
export class UploadTextError extends Error {
  constructor(
    readonly code:
      | "WRONG_TYPE"
      | "OLD_WORD"
      | "TYPE_MISMATCH"
      | "EMPTY"
      | "NO_TEXT"
      | "ENCRYPTED"
      | "CORRUPT"
      | "TOO_MUCH_TEXT",
    message: string,
  ) {
    super(message);
  }
}

const ext = (name: string) => {
  const m = /\.([a-z0-9]{1,10})$/i.exec(name.trim());
  return m ? m[1]!.toLowerCase() : "";
};

/** A file of text: UTF-8 (or UTF-16 with its byte-order mark), no NUL and hardly any other control characters. */
export function decodeText(b: Buffer): string | null {
  let s: string;
  try {
    if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe)
      s = new TextDecoder("utf-16le", { fatal: true }).decode(b.subarray(2));
    else if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff)
      s = new TextDecoder("utf-16be", { fatal: true }).decode(b.subarray(2));
    else s = new TextDecoder("utf-8", { fatal: true }).decode(b);
  } catch {
    return null;
  }
  if (s.includes("\u0000")) return null;
  // eslint-disable-next-line no-control-regex -- counting control characters is the point
  const controls = (s.match(/[\u0001-\u0008\u000e-\u001f\u007f]/g) ?? []).length;
  if (controls > Math.max(8, s.length / 1000)) return null;
  return s.replace(/^\ufeff/, "");
}

/**
 * The kind of an uploaded file, from its bytes, checked against its name's extension (a PDF called .txt, or a text
 * called .pdf, is refused: one of the two is wrong and the owner should know).
 */
export function sniffUpload(b: Buffer, fileName: string): UploadKind {
  if (!b.length) throw new UploadTextError("EMPTY", "The file is empty");
  const e = ext(fileName);
  let kind: UploadKind;
  if (b.subarray(0, 5).toString("latin1") === "%PDF-") kind = "pdf";
  else if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04)
    kind = "docx";
  else if (
    b.length >= 8 &&
    b.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))
  )
    throw new UploadTextError(
      "OLD_WORD",
      "This is an old Word (.doc) file: save it as .docx or PDF and upload that",
    );
  else if (decodeText(b) !== null) kind = e === "md" || e === "markdown" ? "md" : "txt";
  else
    throw new UploadTextError(
      "WRONG_TYPE",
      "Use a PDF, Word (.docx), text (.txt) or Markdown (.md) file",
    );
  const allowed: Record<UploadKind, string[]> = {
    pdf: ["pdf"],
    docx: ["docx"],
    txt: ["txt", "text"],
    md: ["md", "markdown"],
  };
  if (!allowed[kind].includes(e)) {
    if (kind === "docx")
      throw new UploadTextError(
        "WRONG_TYPE",
        "Use a PDF, Word (.docx), text (.txt) or Markdown (.md) file",
      );
    throw new UploadTextError(
      "TYPE_MISMATCH",
      `This file's name ends in .${e || "(nothing)"} but it is a ${kind === "pdf" ? "PDF" : "text"} file: rename it or upload the right file`,
    );
  }
  return kind;
}

/** Text worth keeping: line ends made plain, runs of blank lines and spaces shortened. */
export function tidyText(s: string): string {
  return s
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export const hasText = (s: string) => (s.match(/[\p{L}\p{N}]/gu) ?? []).length >= MIN_TEXT_CHARS;

interface WorkerAnswer {
  ok: boolean;
  code?: "encrypted" | "corrupt" | "not_docx" | "too_big";
  text?: string;
  truncated?: boolean;
}

/** Runs upload-text.worker.mjs on one file; a time-out or a worker that runs out of memory is a file that can't be read. */
export function extractInWorker(
  kind: "pdf" | "docx",
  bytes: Buffer,
  maxChars: number,
  timeoutMs = EXTRACT_TIMEOUT_MS,
): Promise<WorkerAnswer> {
  return new Promise((resolve) => {
    const copy = new Uint8Array(bytes); // its own buffer, handed over to the thread
    const w = new Worker(join(__dirname, "upload-text.worker.mjs"), {
      workerData: { kind, bytes: copy, maxChars },
      transferList: [copy.buffer],
      resourceLimits: { maxOldGenerationSizeMb: EXTRACT_HEAP_MB, maxYoungGenerationSizeMb: 32 },
      stdout: true,
      stderr: true,
    });
    let settled = false;
    const finish = (a: WorkerAnswer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void w.terminate();
      resolve(a);
    };
    const timer = setTimeout(() => finish({ ok: false, code: "corrupt" }), timeoutMs);
    w.on("message", (m: WorkerAnswer) => finish(m));
    w.on("error", () => finish({ ok: false, code: "corrupt" }));
    w.on("exit", () => finish({ ok: false, code: "corrupt" }));
  });
}

/** The text of an uploaded file of this kind, tidied; throws UploadTextError when there is none to be had. */
export async function extractUploadText(
  kind: UploadKind,
  bytes: Buffer,
  maxChars = UPLOAD_MAX_CHARS,
): Promise<string> {
  let raw: string;
  if (kind === "txt" || kind === "md") {
    const s = decodeText(bytes);
    if (s === null)
      throw new UploadTextError(
        "WRONG_TYPE",
        "Use a PDF, Word (.docx), text (.txt) or Markdown (.md) file",
      );
    raw = s;
  } else {
    const r = await extractInWorker(kind, bytes, maxChars);
    if (!r.ok) {
      if (r.code === "encrypted")
        throw new UploadTextError(
          "ENCRYPTED",
          "This PDF is protected by a password: upload a copy without one",
        );
      if (r.code === "not_docx")
        throw new UploadTextError(
          "WRONG_TYPE",
          "Use a PDF, Word (.docx), text (.txt) or Markdown (.md) file",
        );
      if (r.code === "too_big")
        throw new UploadTextError(
          "TOO_MUCH_TEXT",
          `This document has more than ${UPLOAD_MAX_CHARS.toLocaleString("en")} characters of text: split it into smaller files`,
        );
      throw new UploadTextError(
        "CORRUPT",
        `This ${kind === "pdf" ? "PDF" : "Word file"} couldn't be read: it may be damaged. Save it again and upload the new copy`,
      );
    }
    if (r.truncated)
      throw new UploadTextError(
        "TOO_MUCH_TEXT",
        `This document has more than ${maxChars.toLocaleString("en")} characters of text: split it into smaller files`,
      );
    raw = r.text ?? "";
  }
  const text = tidyText(raw);
  if (!hasText(text)) {
    throw new UploadTextError(
      "NO_TEXT",
      kind === "pdf"
        ? "No text found in this PDF: a scanned PDF is a picture of text. Upload a PDF with selectable text, or a Word or text file"
        : "No text found in this file",
    );
  }
  if (text.length > maxChars)
    throw new UploadTextError(
      "TOO_MUCH_TEXT",
      `This document has more than ${maxChars.toLocaleString("en")} characters of text: split it into smaller files`,
    );
  return text;
}
