// Text out of an uploaded PDF or Word (.docx) file, for the knowledge base (Phase 18D). Runs in its own worker thread,
// one per file (upload-text.ts `extractInWorker`), as the receipt PDF does (sales/receipt-pdf.worker.mjs): parsing an
// owner's file is CPU work that must not hold up other requests, the PDF reader (unpdf, PDF.js's serverless build)
// ships only as an ES module, and a file built to hang or to fill memory only kills this thread (a time limit and a
// heap limit are set by the caller), never the API.
//
// In: workerData { kind: "pdf" | "docx", bytes: Uint8Array, maxChars }. Out: one message, { ok: true, text, pages } or
// { ok: false, code } with code "encrypted" (a password-protected PDF), "corrupt" (not a readable PDF or .docx),
// "not_docx" (a zip that isn't a Word document) or "too_big" (a .docx whose text unpacks to more than DOCX_MAX_XML).
// Text stops at maxChars (the caller refuses a file with more; `truncated` says so).
import { parentPort, workerData } from "node:worker_threads";
import JSZip from "jszip";
import { getDocumentProxy } from "unpdf";

/** Pages read at most (a 10 MB PDF can't hold useful text past this). */
const PDF_MAX_PAGES = 2000;
/** The unpacked word/document.xml at most (a zip bomb is refused before it is unpacked). */
const DOCX_MAX_XML = 50 * 1024 * 1024;

const { kind, bytes, maxChars } = workerData;

function done(m) {
  parentPort.postMessage(m);
}

async function pdf() {
  let doc;
  try {
    // isEvalSupported: false: PDF.js never compiles code from a font in the file (CVE-2024-4367's path).
    doc = await getDocumentProxy(new Uint8Array(bytes), {
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
      verbosity: 0,
      stopAtErrors: false,
    });
  } catch (err) {
    return done({
      ok: false,
      code: err?.name === "PasswordException" ? "encrypted" : "corrupt",
      detail: String(err?.message ?? err).slice(0, 200),
    });
  }
  const pages = Math.min(doc.numPages, PDF_MAX_PAGES);
  let text = "";
  let truncated = doc.numPages > PDF_MAX_PAGES;
  for (let i = 1; i <= pages; i++) {
    let content;
    try {
      content = await (await doc.getPage(i)).getTextContent();
    } catch {
      continue; // one broken page: the rest still count
    }
    let page = "";
    for (const item of content.items) {
      if (typeof item.str !== "string") continue;
      page += item.str + (item.hasEOL ? "\n" : "");
    }
    text += `${page.trim()}\n\n`;
    if (text.length > maxChars) {
      truncated = true;
      break;
    }
  }
  // The thread ends right after this answer, which frees the document either way.
  await Promise.resolve(doc.loadingTask?.destroy?.()).catch(() => undefined);
  done({ ok: true, text: text.slice(0, maxChars + 1), pages: doc.numPages, truncated });
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescapeXml = (s) =>
  s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });

async function docx() {
  let zip;
  try {
    zip = await JSZip.loadAsync(bytes, { checkCRC32: false });
  } catch {
    return done({ ok: false, code: "corrupt" });
  }
  const main = zip.file("word/document.xml");
  if (!main || !zip.file("[Content_Types].xml")) return done({ ok: false, code: "not_docx" });
  // The size the zip says it unpacks to; checked before unpacking (the heap limit stops a zip that lies).
  const size = main._data?.uncompressedSize;
  if (typeof size !== "number" || size > DOCX_MAX_XML) return done({ ok: false, code: "too_big" });
  let xml;
  try {
    xml = await main.async("string");
  } catch {
    return done({ ok: false, code: "corrupt" });
  }
  // The words of the document (w:t), with its tabs, line breaks and paragraphs; deleted tracked changes (w:delText)
  // and field codes (w:instrText) are left out.
  let text = "";
  const re = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\s*\/>|<w:(?:br|cr)(?:\s[^>]*)?\/>|<\/w:p>/g;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    if (m[1] !== undefined) text += unescapeXml(m[1]);
    else if (m[0].startsWith("<w:tab")) text += "\t";
    else text += "\n";
    if (text.length > maxChars) break;
  }
  done({
    ok: true,
    text: text.slice(0, maxChars + 1),
    pages: null,
    truncated: text.length > maxChars,
  });
}

(kind === "pdf" ? pdf() : docx()).catch((err) =>
  done({ ok: false, code: "corrupt", detail: String(err?.message ?? err).slice(0, 200) }),
);
