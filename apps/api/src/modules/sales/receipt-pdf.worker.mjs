// Receipt PDF on an 80 mm thermal roll (PLAN.md §2G, §3 "PDFs: @react-pdf/renderer"). Runs in a worker thread: laying
// out a PDF is CPU work that would hold up other requests, and @react-pdf/renderer ships only as an ES module, which
// plain Node loads here (the API's CommonJS test runner can't). It receives a ReceiptDoc (receipt.ts: every word
// already in the salon's language) and answers with the PDF bytes. Fonts: Noto Sans (SIL OFL 1.1, via @fontsource),
// Latin, Latin Extended (₹ and accents) and Devanagari, so names in any of our six languages print.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { parentPort } from "node:worker_threads";
import { Document, Font, Page, renderToBuffer, StyleSheet, Text, View } from "@react-pdf/renderer";
import { createElement as h } from "react";

const require = createRequire(import.meta.url);
const files = (pkg) => join(dirname(require.resolve(`${pkg}/package.json`)), "files");
const noto = files("@fontsource/noto-sans");
const deva = files("@fontsource/noto-sans-devanagari");
const family = (name, dir, file) =>
  Font.register({
    family: name,
    fonts: [
      { src: join(dir, `${file}-400-normal.woff`), fontWeight: 400 },
      { src: join(dir, `${file}-700-normal.woff`), fontWeight: 700 },
    ],
  });
family("NotoLatin", noto, "noto-sans-latin");
family("NotoLatinExt", noto, "noto-sans-latin-ext");
family("NotoDevanagari", deva, "noto-sans-devanagari-devanagari");
// Receipts are short lines: never break a word with a hyphen.
Font.registerHyphenationCallback((word) => [word]);

/** 80 mm in points; the printable band of an 80 mm printer is about 72 mm, so 4 mm each side. */
const WIDTH = 226.77;
const s = StyleSheet.create({
  page: { fontFamily: ["NotoLatin", "NotoLatinExt", "NotoDevanagari"], fontSize: 8.5, lineHeight: 1.35, paddingVertical: 14, paddingHorizontal: 11.3, color: "#000" },
  center: { textAlign: "center" },
  salon: { fontSize: 12, fontWeight: 700, textAlign: "center", marginBottom: 2 },
  title: { fontSize: 10, fontWeight: 700, textAlign: "center", marginTop: 6, textTransform: "uppercase" },
  stamp: { fontSize: 14, fontWeight: 700, textAlign: "center", marginTop: 4, borderWidth: 1.5, borderColor: "#000", paddingVertical: 2 },
  rule: { borderBottomWidth: 0.8, borderBottomColor: "#000", borderBottomStyle: "dashed", marginVertical: 5 },
  row: { flexDirection: "row", justifyContent: "space-between" },
  label: { flex: 1, paddingRight: 6 },
  value: { flexShrink: 0, textAlign: "right" },
  bold: { fontWeight: 700 },
  total: { fontSize: 10.5, fontWeight: 700 },
  detail: { fontSize: 7.5, color: "#333", paddingLeft: 6 },
  line: { marginBottom: 3 },
});

const row = (prefix) => (r, i) =>
  h(View, { key: `${prefix}${i}`, style: s.row, wrap: false }, h(Text, { style: [s.label, r.bold ? s.bold : {}] }, r.label), h(Text, { style: [s.value, r.bold ? s.bold : {}] }, r.value));

function receipt(d) {
  const totals = d.totals.map((r, i) => (r.bold ? h(View, { key: `t${i}`, style: [s.row, { marginTop: 2 }] }, h(Text, { style: s.total }, r.label), h(Text, { style: s.total }, r.value)) : row("t")(r, i)));
  return h(
    Document,
    { title: `${d.title} ${d.meta[0]?.value ?? ""}`.trim(), author: d.salon, creator: d.salon, producer: d.salon },
    h(
      Page,
      { size: [WIDTH, d.height], style: s.page },
      h(Text, { style: s.salon }, d.salon),
      ...d.header.map((t, i) => h(Text, { key: `h${i}`, style: s.center }, t)),
      h(Text, { style: s.title }, d.title),
      d.stamp ? h(Text, { style: s.stamp }, d.stamp) : null,
      h(View, { style: s.rule }),
      ...d.meta.map(row("m")),
      h(View, { style: s.rule }),
      ...d.lines.map((l, i) =>
        h(
          View,
          { key: `l${i}`, style: s.line, wrap: false },
          h(View, { style: s.row }, h(Text, { style: s.label }, l.name), h(Text, { style: s.value }, l.amount)),
          ...l.details.map((t, j) => h(Text, { key: j, style: s.detail }, t)),
        ),
      ),
      h(View, { style: s.rule }),
      ...totals,
      d.payments.length ? h(View, { style: s.rule }) : null,
      ...d.payments.map(row("p")),
      h(View, { style: s.rule }),
      ...d.footer.map((t, i) => h(Text, { key: `f${i}`, style: s.center }, t)),
    ),
  );
}

parentPort.on("message", async ({ id, doc }) => {
  try {
    const pdf = await renderToBuffer(receipt(doc));
    const bytes = new Uint8Array(pdf.buffer, pdf.byteOffset, pdf.byteLength);
    parentPort.postMessage({ id, pdf: bytes });
  } catch (err) {
    parentPort.postMessage({ id, error: String(err?.stack ?? err) });
  }
});
