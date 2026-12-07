// Receipts (PLAN.md §2G "Receipts: print (80 mm thermal), PDF, email, WhatsApp"; acceptance #6). Pronto has no printed
// receipt (its POS only shows the receipt number), so this is our layout: what a salon receipt carries in Canada (the
// GST/HST number, and the QST number in Quebec, with each tax on its own line) and in India (a "Tax invoice" with the
// GSTIN, SAC/HSN per line, CGST + SGST or IGST and the place of supply). This file turns a sale into the printed rows,
// in the salon's language; receipt-pdf.worker.mjs only lays them out on an 80 mm roll.
import { createHmac } from "node:crypto";
import type { SaleView } from "./sales.service";

export interface ReceiptRow {
  label: string;
  value: string;
  bold?: boolean;
}
export interface ReceiptLine {
  name: string;
  amount: string;
  details: string[];
}
/** Everything printed, as text: the worker draws it, nothing is worked out there. */
export interface ReceiptDoc {
  title: string;
  /** VOID / REFUNDED across the top, or nothing. */
  stamp: string | null;
  salon: string;
  /** When it was paid (or rung up), in the branch's time zone. */
  date: string;
  header: string[];
  meta: ReceiptRow[];
  lines: ReceiptLine[];
  totals: ReceiptRow[];
  payments: ReceiptRow[];
  footer: string[];
  /** Page height in points: a roll is cut where the receipt ends. */
  height: number;
}

export interface ReceiptInput {
  sale: SaleView;
  tenant: { name: string; locale: string; country: string; currency: string };
  settings: {
    legalName: string | null;
    gstin: string | null;
    gstHstNumber: string | null;
    qstNumber: string | null;
    receiptHeader: string | null;
    receiptFooter: string | null;
  } | null;
  branch: { address: string | null; city: string | null; phone: string | null; timezone: string } | null;
  staff: Map<string, string>;
}

type Method = SaleView["payments"][number]["method"];
interface Labels {
  receipt: string;
  taxInvoice: string;
  invoiceNo: string;
  date: string;
  client: string;
  clientGstin: string;
  placeOfSupply: string;
  by: string;
  subtotal: string;
  discount: string;
  tip: string;
  total: string;
  paid: string;
  balanceDue: string;
  refunded: string;
  refundedQty: (n: number) => string;
  void: string;
  refundedStamp: string;
  included: string;
  gstin: string;
  gstHst: string;
  qst: string;
  method: Record<Method, string>;
  thanks: string;
}

/** The till's own words where it has them (pos.* in the web app's locales). */
export const LABELS: Record<string, Labels> = {
  en: {
    receipt: "Receipt",
    taxInvoice: "Tax invoice",
    invoiceNo: "Invoice no.",
    date: "Date",
    client: "Client",
    clientGstin: "Client GSTIN",
    placeOfSupply: "Place of supply",
    by: "By",
    subtotal: "Subtotal",
    discount: "Discount",
    tip: "Tip",
    total: "Total",
    paid: "Paid",
    balanceDue: "Balance due",
    refunded: "Refunded",
    refundedQty: (n) => `${n} refunded`,
    void: "VOID",
    refundedStamp: "REFUNDED",
    included: "(included)",
    gstin: "GSTIN",
    gstHst: "GST/HST no.",
    qst: "QST no.",
    method: { cash: "Cash", card: "Card", upi: "UPI", bank: "Bank transfer", gift_card: "Gift card", wallet: "Wallet", online: "Paid online", loyalty: "Loyalty points" },
    thanks: "Thank you for your visit!",
  },
  fr: {
    receipt: "Reçu",
    taxInvoice: "Facture fiscale",
    invoiceNo: "Facture no",
    date: "Date",
    client: "Client",
    clientGstin: "GSTIN du client",
    placeOfSupply: "Lieu de fourniture",
    by: "Par",
    subtotal: "Sous-total",
    discount: "Rabais",
    tip: "Pourboire",
    total: "Total",
    paid: "Payé",
    balanceDue: "Solde à payer",
    refunded: "Remboursé",
    refundedQty: (n) => `${n} remboursé${n > 1 ? "s" : ""}`,
    void: "ANNULÉE",
    refundedStamp: "REMBOURSÉE",
    included: "(inclus)",
    gstin: "GSTIN",
    gstHst: "No TPS/TVH",
    qst: "No TVQ",
    method: { cash: "Comptant", card: "Carte", upi: "UPI", bank: "Virement", gift_card: "Carte-cadeau", wallet: "Portefeuille", online: "Payé en ligne", loyalty: "Points fidélité" },
    thanks: "Merci de votre visite!",
  },
  es: {
    receipt: "Recibo",
    taxInvoice: "Factura fiscal",
    invoiceNo: "N.º de factura",
    date: "Fecha",
    client: "Cliente",
    clientGstin: "GSTIN del cliente",
    placeOfSupply: "Lugar de suministro",
    by: "Por",
    subtotal: "Subtotal",
    discount: "Descuento",
    tip: "Propina",
    total: "Total",
    paid: "Pagado",
    balanceDue: "Saldo pendiente",
    refunded: "Reembolsado",
    refundedQty: (n) => `${n} reembolsado${n > 1 ? "s" : ""}`,
    void: "ANULADA",
    refundedStamp: "REEMBOLSADA",
    included: "(incluido)",
    gstin: "GSTIN",
    gstHst: "N.º GST/HST",
    qst: "N.º QST",
    method: { cash: "Efectivo", card: "Tarjeta", upi: "UPI", bank: "Transferencia", gift_card: "Tarjeta regalo", wallet: "Monedero", online: "Pagado en línea", loyalty: "Puntos" },
    thanks: "¡Gracias por su visita!",
  },
  pt: {
    receipt: "Recibo",
    taxInvoice: "Fatura fiscal",
    invoiceNo: "N.º da fatura",
    date: "Data",
    client: "Cliente",
    clientGstin: "GSTIN do cliente",
    placeOfSupply: "Local de fornecimento",
    by: "Por",
    subtotal: "Subtotal",
    discount: "Desconto",
    tip: "Gorjeta",
    total: "Total",
    paid: "Pago",
    balanceDue: "Saldo em dívida",
    refunded: "Reembolsado",
    refundedQty: (n) => `${n} reembolsado${n > 1 ? "s" : ""}`,
    void: "ANULADA",
    refundedStamp: "REEMBOLSADA",
    included: "(incluído)",
    gstin: "GSTIN",
    gstHst: "N.º GST/HST",
    qst: "N.º QST",
    method: { cash: "Dinheiro", card: "Cartão", upi: "UPI", bank: "Transferência", gift_card: "Cartão-presente", wallet: "Carteira", online: "Pago online", loyalty: "Pontos" },
    thanks: "Obrigado pela sua visita!",
  },
  it: {
    receipt: "Ricevuta",
    taxInvoice: "Fattura fiscale",
    invoiceNo: "N. fattura",
    date: "Data",
    client: "Cliente",
    clientGstin: "GSTIN del cliente",
    placeOfSupply: "Luogo di fornitura",
    by: "Da",
    subtotal: "Subtotale",
    discount: "Sconto",
    tip: "Mancia",
    total: "Totale",
    paid: "Pagato",
    balanceDue: "Saldo da pagare",
    refunded: "Rimborsato",
    refundedQty: (n) => `${n} rimborsat${n > 1 ? "i" : "o"}`,
    void: "ANNULLATA",
    refundedStamp: "RIMBORSATA",
    included: "(inclusa)",
    gstin: "GSTIN",
    gstHst: "N. GST/HST",
    qst: "N. QST",
    method: { cash: "Contanti", card: "Carta", upi: "UPI", bank: "Bonifico", gift_card: "Carta regalo", wallet: "Portafoglio", online: "Pagato online", loyalty: "Punti" },
    thanks: "Grazie per la visita!",
  },
  hi: {
    receipt: "रसीद",
    taxInvoice: "टैक्स इनवॉइस",
    invoiceNo: "इनवॉइस नंबर",
    date: "तारीख",
    client: "क्लाइंट",
    clientGstin: "क्लाइंट GSTIN",
    placeOfSupply: "आपूर्ति का स्थान",
    by: "द्वारा",
    subtotal: "सबटोटल",
    discount: "छूट",
    tip: "टिप",
    total: "कुल",
    paid: "दिया गया",
    balanceDue: "बाकी राशि",
    refunded: "रिफ़ंड हुआ",
    refundedQty: (n) => `${n} रिफ़ंड`,
    void: "रद्द",
    refundedStamp: "रिफ़ंड हुआ",
    included: "(शामिल)",
    gstin: "GSTIN",
    gstHst: "GST/HST नंबर",
    qst: "QST नंबर",
    method: { cash: "नकद", card: "कार्ड", upi: "UPI", bank: "बैंक ट्रांसफ़र", gift_card: "गिफ़्ट कार्ड", wallet: "वॉलेट", online: "ऑनलाइन भुगतान", loyalty: "लॉयल्टी पॉइंट" },
    thanks: "आने के लिए धन्यवाद!",
  },
};

/** The receipt fonts have no narrow no-break space (fr-CA puts one in "1 234,50 $"): a plain no-break space looks the same. */
const printable = (s: string) => s.replace(/\u202f/g, "\u00a0");

export function buildReceipt(r: ReceiptInput): ReceiptDoc {
  const { sale: s, tenant, settings, branch } = r;
  // A language the receipt has no words for prints in English, money and dates included.
  const asked = tenant.locale.slice(0, 2).toLowerCase();
  const lang = LABELS[asked] ? asked : "en";
  const L = LABELS[lang]!;
  const locale = `${lang}-${tenant.country}`;
  const fmt = new Intl.NumberFormat(locale, { style: "currency", currency: tenant.currency });
  const money = (v: string | number) => printable(fmt.format(Number(v)));
  const minus = (v: string | number) => `-${money(v)}`;
  const when = printable(
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: branch?.timezone ?? "UTC" }).format(new Date(s.closedAt ?? s.createdAt)),
  );
  const india = tenant.country === "IN";

  const header: string[] = [];
  if (settings?.legalName && settings.legalName !== tenant.name) header.push(settings.legalName);
  if (branch?.address) header.push(branch.address);
  if (branch?.city) header.push(branch.city);
  if (branch?.phone) header.push(branch.phone);
  if (india && settings?.gstin) header.push(`${L.gstin}: ${settings.gstin}`);
  if (!india && settings?.gstHstNumber) header.push(`${L.gstHst} ${settings.gstHstNumber}`);
  if (!india && settings?.qstNumber) header.push(`${L.qst} ${settings.qstNumber}`);
  if (settings?.receiptHeader) header.push(...settings.receiptHeader.split(/\r?\n/).filter(Boolean));

  const meta: ReceiptRow[] = [];
  if (s.invoiceNo) meta.push({ label: L.invoiceNo, value: s.invoiceNo });
  meta.push({ label: L.date, value: when });
  if (s.client?.name) meta.push({ label: L.client, value: s.client.name });
  if (india && s.clientGstin) meta.push({ label: L.clientGstin, value: s.clientGstin });
  if (india && s.placeOfSupply) meta.push({ label: L.placeOfSupply, value: s.placeOfSupply });

  const lines: ReceiptLine[] = s.items.map((i) => {
    const gross = Number(i.unitPrice) * i.qty;
    const details: string[] = [];
    if (i.qty !== 1) details.push(`${i.qty} × ${money(i.unitPrice)}`);
    if (Number(i.discount) > 0) details.push(`${L.discount} ${minus(i.discount)}`);
    const who = i.staffId ? r.staff.get(i.staffId) : undefined;
    if (who) details.push(`${L.by} ${who}`);
    if (india && i.sacOrHsn) details.push(`${i.type === "product" ? "HSN" : "SAC"} ${i.sacOrHsn}`);
    if (i.refundedQty) details.push(L.refundedQty(i.refundedQty));
    return { name: i.name, amount: money((Math.round(gross * 100) - Math.round(Number(i.discount) * 100)) / 100), details };
  });

  const inclusive = s.items.some((i) => i.taxInclusive);
  const totals: ReceiptRow[] = [{ label: L.subtotal, value: money(s.subtotal) }];
  if (Number(s.discountTotal) > 0) totals.push({ label: s.coupon ? `${L.discount} (${s.coupon.code})` : L.discount, value: minus(s.discountTotal) });
  for (const x of s.taxes) totals.push({ label: `${x.name} ${x.rate} %${inclusive ? ` ${L.included}` : ""}`, value: money(x.amount) });
  if (Number(s.tipTotal) > 0) totals.push({ label: L.tip, value: money(s.tipTotal) });
  totals.push({ label: L.total, value: money(s.total), bold: true });

  const payments: ReceiptRow[] = s.payments.filter((p) => p.status === "succeeded" || p.status === "refunded").map((p) => ({ label: L.method[p.method] ?? p.method, value: money(p.amount) }));
  if (Number(s.balance) > 0 && s.status !== "void") payments.push({ label: L.balanceDue, value: money(s.balance), bold: true });
  if (Number(s.refundedTotal) > 0) payments.push({ label: L.refunded, value: minus(s.refundedTotal) });

  const footer = settings?.receiptFooter ? settings.receiptFooter.split(/\r?\n/).filter(Boolean) : [L.thanks];
  const stamp = s.status === "void" ? L.void : s.status === "refunded" ? L.refundedStamp : null;
  const title = india && settings?.gstin ? L.taxInvoice : L.receipt;

  // About 34 characters fit on a line of the 80 mm roll at this size; each printed line is about 12 points.
  const rows = (t: string) => Math.max(1, Math.ceil(t.length / 34));
  const count =
    rows(tenant.name) * 1.4 +
    header.reduce((a, t) => a + rows(t), 0) +
    2 +
    (stamp ? 2 : 0) +
    meta.length +
    lines.reduce((a, l) => a + rows(l.name) + l.details.length, 0) +
    totals.length +
    1 +
    payments.length +
    footer.reduce((a, t) => a + rows(t), 0);
  const height = Math.ceil(80 + count * 12.5);

  return { title, stamp, salon: tenant.name, date: when, header, meta, lines, totals, payments, footer, height };
}

/* ---------------- the WhatsApp e-bill (PLAN.md review log #58) ---------------- */

/** The key in a receipt link: only this salon's sale opens with it. */
export const receiptKey = (pepper: string, tenantId: string, saleId: string) => createHmac("sha256", pepper).update(`receipt:${tenantId}:${saleId}`).digest("base64url");
/** The PDF's file name: the invoice number, or "bill". */
export const receiptFileName = (invoiceNo: string | null) => `${invoiceNo ?? "bill"}.pdf`.replace(/[^A-Za-z0-9._/-]/g, "").replace(/\//g, "-");
/** The signed link to a sale's PDF that opens without signing in (the one texts carry). */
export const receiptLink = (apiPublicUrl: string, pepper: string, slug: string, tenantId: string, saleId: string) =>
  `${apiPublicUrl.replace(/\/$/, "")}/api/v1/public/${slug}/receipts/${saleId}.pdf?key=${receiptKey(pepper, tenantId, saleId)}`;

/**
 * A made-up receipt in the salon's name and language, stamped as a sample: Meta wants an example PDF when the receipt
 * template is created (its reviewers see it), and no client's real bill should be sent for that.
 */
export function sampleReceipt(tenant: { name: string; locale: string; country: string; currency: string }): ReceiptDoc {
  const asked = tenant.locale.slice(0, 2).toLowerCase();
  const lang = LABELS[asked] ? asked : "en";
  const L = LABELS[lang]!;
  const locale = `${lang}-${tenant.country}`;
  const fmt = new Intl.NumberFormat(locale, { style: "currency", currency: tenant.currency });
  const money = (v: number) => printable(fmt.format(v));
  const lines: ReceiptLine[] = [
    { name: "Haircut", amount: money(45), details: [] },
    { name: "Blow-dry", amount: money(25), details: [] },
  ];
  const meta: ReceiptRow[] = [
    { label: L.invoiceNo, value: "SAMPLE-0001" },
    { label: L.date, value: printable(new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date())) },
  ];
  const totals: ReceiptRow[] = [{ label: L.total, value: money(70), bold: true }];
  const payments: ReceiptRow[] = [{ label: L.method.card, value: money(70) }];
  const footer = [L.thanks];
  const count = 1.4 + 2 + 2 + meta.length + lines.length + totals.length + 1 + payments.length + footer.length;
  return { title: L.receipt, stamp: "SAMPLE", salon: tenant.name, date: meta[1]!.value, header: [], meta, lines, totals, payments, footer, height: Math.ceil(80 + count * 12.5) };
}

