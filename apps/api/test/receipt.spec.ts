// Receipt layout (PLAN.md §2G "Receipts"): what a sale prints as, in the salon's language and money. Pure: no database.
import { buildReceipt, LABELS, type ReceiptInput } from "../src/modules/sales/receipt";
import type { SaleView } from "../src/modules/sales/sales.service";

type Item = SaleView["items"][number];
const item = (over: Partial<Item>): Item => ({
  id: "i1",
  type: "service",
  refId: null,
  name: "Cut",
  qty: 1,
  unitPrice: "50.00",
  discount: "0.00",
  taxRate: "13",
  taxInclusive: false,
  tax: "0.00",
  taxes: {},
  total: "50.00",
  staffId: null,
  clientPackageId: null,
  sacOrHsn: null,
  refundedQty: 0,
  ...over,
});
const sale = (over: Partial<SaleView>): SaleView => ({
  id: "s1",
  invoiceNo: "INV-000007",
  status: "paid",
  branchId: "b1",
  client: null,
  appointmentId: null,
  registerSessionId: null,
  coupon: null,
  subtotal: "0.00",
  discountTotal: "0.00",
  taxTotal: "0.00",
  tipTotal: "0.00",
  total: "0.00",
  paidTotal: "0.00",
  balance: "0.00",
  refundedTotal: "0.00",
  taxes: [],
  items: [],
  payments: [],
  refunds: [],
  placeOfSupply: null,
  clientGstin: null,
  note: null,
  createdAt: "2026-03-08T06:30:00.000Z",
  closedAt: "2026-03-08T07:15:00.000Z",
  ...over,
});
const pay = (method: SaleView["payments"][number]["method"], amount: string, status = "succeeded"): SaleView["payments"][number] => ({
  id: method,
  method,
  amount,
  reference: null,
  provider: null,
  status: status as SaleView["payments"][number]["status"],
  refunded: "0.00",
  createdAt: "2026-03-08T07:15:00.000Z",
});
const settings = (over: Partial<NonNullable<ReceiptInput["settings"]>> = {}): NonNullable<ReceiptInput["settings"]> => ({
  legalName: null,
  gstin: null,
  gstHstNumber: null,
  qstNumber: null,
  receiptHeader: null,
  receiptFooter: null,
  ...over,
});
const toronto = { address: "12 King St W", city: "Toronto", phone: "+14165550100", timezone: "America/Toronto" };

describe("receipt", () => {
  it("Ontario: lines with stylist and discount, HST on its own line, tip, split payment, the GST/HST number; the salon's time", () => {
    const doc = buildReceipt({
      sale: sale({
        client: { id: "c1", name: "Mira Shah", phone: null },
        items: [
          item({ name: "Cut", unitPrice: "50.00", discount: "5.00", staffId: "st1", total: "50.85" }),
          item({ id: "i2", type: "product", name: "Argan oil", qty: 2, unitPrice: "35.00", total: "79.10" }),
        ],
        subtotal: "120.00",
        discountTotal: "5.00",
        taxes: [{ code: "HST", name: "HST", rate: "13", base: "115.00", amount: "14.95" }],
        tipTotal: "5.00",
        total: "134.95",
        paidTotal: "134.95",
        payments: [pay("card", "100.00"), pay("cash", "34.95"), pay("online", "10.00", "failed")],
      }),
      tenant: { name: "Glow Studio", locale: "en", country: "CA", currency: "CAD" },
      settings: settings({ legalName: "Glow Studio Inc.", gstHstNumber: "123456789 RT0001", receiptHeader: "Open 7 days\n\nglow.example" }),
      branch: toronto,
      staff: new Map([["st1", "Asha"]]),
    });
    expect(doc).toMatchObject({ title: "Receipt", stamp: null, salon: "Glow Studio" });
    expect(doc.header).toEqual(["Glow Studio Inc.", "12 King St W", "Toronto", "+14165550100", "GST/HST no. 123456789 RT0001", "Open 7 days", "glow.example"]);
    // 07:15 UTC on 8 March 2026 is 03:15 in Toronto: the clocks went forward at 2 a.m. that morning (07:00 UTC).
    expect(doc.meta).toEqual([
      { label: "Invoice no.", value: "INV-000007" },
      { label: "Date", value: doc.date },
      { label: "Client", value: "Mira Shah" },
    ]);
    expect(doc.date).toMatch(/^Mar 8, 2026, 3:15\sa\.m\.$/);
    expect(doc.lines).toEqual([
      { name: "Cut", amount: "$45.00", details: ["Discount -$5.00", "By Asha"] },
      { name: "Argan oil", amount: "$70.00", details: ["2 × $35.00"] },
    ]);
    expect(doc.totals).toEqual([
      { label: "Subtotal", value: "$120.00" },
      { label: "Discount", value: "-$5.00" },
      { label: "HST 13 %", value: "$14.95" },
      { label: "Tip", value: "$5.00" },
      { label: "Total", value: "$134.95", bold: true },
    ]);
    // A failed payment is not on the receipt.
    expect(doc.payments).toEqual([
      { label: "Card", value: "$100.00" },
      { label: "Cash", value: "$34.95" },
    ]);
    expect(doc.footer).toEqual(["Thank you for your visit!"]);
    expect(doc.height).toBeGreaterThan(300);
  });

  it("a coupon's code is on the discount line", () => {
    const doc = buildReceipt({
      sale: sale({ coupon: { id: "cp1", code: "TEN" }, items: [item({ name: "Cut", unitPrice: "50.00", discount: "5.00", total: "45.00" })], subtotal: "50.00", discountTotal: "5.00", total: "45.00", paidTotal: "45.00" }),
      tenant: { name: "Glow Studio", locale: "en", country: "CA", currency: "CAD" },
      settings: settings({}),
      branch: toronto,
      staff: new Map(),
    });
    expect(doc.totals).toContainEqual({ label: "Discount (TEN)", value: "-$5.00" });
  });

  it("India with a GSTIN: a tax invoice, GST inside the price, SAC/HSN per line, the client's GSTIN and place of supply, in Hindi", () => {
    const doc = buildReceipt({
      sale: sale({
        client: { id: "c1", name: "आशा शर्मा", phone: null },
        items: [item({ name: "Cut", unitPrice: "500.00", taxInclusive: true, sacOrHsn: "999721", total: "500.00" }), item({ id: "i2", type: "product", name: "Shampoo", unitPrice: "240.00", taxInclusive: true, sacOrHsn: "3305", total: "240.00" })],
        subtotal: "740.00",
        taxes: [{ code: "IGST", name: "IGST", rate: "18", base: "627.12", amount: "112.88" }],
        total: "740.00",
        paidTotal: "740.00",
        payments: [pay("upi", "740.00")],
        clientGstin: "29ABCDE1234F1Z5",
        placeOfSupply: "KA",
      }),
      tenant: { name: "Glow", locale: "hi", country: "IN", currency: "INR" },
      settings: settings({ gstin: "27ABCDE1234F1Z5", gstHstNumber: "123456789 RT0001" }),
      branch: { address: null, city: "Mumbai", phone: null, timezone: "Asia/Kolkata" },
      staff: new Map(),
    });
    expect(doc.title).toBe("टैक्स इनवॉइस");
    // Canada's number never prints on an Indian invoice.
    expect(doc.header).toEqual(["Mumbai", "GSTIN: 27ABCDE1234F1Z5"]);
    expect(doc.meta.map((m) => m.label)).toEqual(["इनवॉइस नंबर", "तारीख", "क्लाइंट", "क्लाइंट GSTIN", "आपूर्ति का स्थान"]);
    expect(doc.meta.slice(2).map((m) => m.value)).toEqual(["आशा शर्मा", "29ABCDE1234F1Z5", "KA"]);
    expect(doc.lines.map((l) => [l.amount, l.details])).toEqual([
      ["₹500.00", ["SAC 999721"]],
      ["₹240.00", ["HSN 3305"]],
    ]);
    expect(doc.totals).toContainEqual({ label: "IGST 18 % (शामिल)", value: "₹112.88" });
    expect(doc.payments).toEqual([{ label: "UPI", value: "₹740.00" }]);
  });

  it("India without a GSTIN: a plain receipt (only a registered business issues a tax invoice)", () => {
    const doc = buildReceipt({ sale: sale({}), tenant: { name: "Glow", locale: "en", country: "IN", currency: "INR" }, settings: null, branch: null, staff: new Map() });
    expect(doc.title).toBe("Receipt");
    expect(doc.header).toEqual([]);
  });

  it("Quebec in French: QST number, money as in fr-CA with a printable space, a voided sale stamped, refunded lines counted", () => {
    const doc = buildReceipt({
      sale: sale({
        status: "void",
        items: [item({ name: "Coloration", unitPrice: "1234.50", total: "1234.50", refundedQty: 1 })],
        subtotal: "1234.50",
        total: "1234.50",
        paidTotal: "1234.50",
        refundedTotal: "1234.50",
        payments: [pay("cash", "1234.50", "refunded")],
      }),
      tenant: { name: "Salon Belle", locale: "fr-CA", country: "CA", currency: "CAD" },
      settings: settings({ gstHstNumber: "123456789 RT0001", qstNumber: "1234567890 TQ0001", receiptFooter: "Échanges sous 14 jours" }),
      branch: { address: null, city: "Montréal", phone: null, timezone: "America/Toronto" },
      staff: new Map(),
    });
    expect(doc.stamp).toBe("ANNULÉE");
    expect(doc.title).toBe("Reçu");
    expect(doc.header).toEqual(["Montréal", "No TPS/TVH 123456789 RT0001", "No TVQ 1234567890 TQ0001"]);
    expect(doc.lines[0]).toEqual({ name: "Coloration", amount: "1 234,50 $", details: ["1 remboursé"] });
    // A void sale owes nothing, and the money given back is shown.
    expect(doc.payments).toEqual([
      { label: "Comptant", value: "1 234,50 $" },
      { label: "Remboursé", value: "-1 234,50 $" },
    ]);
    expect(doc.footer).toEqual(["Échanges sous 14 jours"]);
    for (const t of [...doc.lines.map((l) => l.amount), ...doc.totals.map((x) => x.value), doc.date]) expect(t).not.toMatch(/\u202f/);
  });

  it("a part-paid sale has no invoice number yet and shows what is still owed; an unknown language prints in English", () => {
    const doc = buildReceipt({
      sale: sale({ invoiceNo: null, status: "partially_paid", total: "56.50", paidTotal: "20.00", balance: "36.50", payments: [pay("cash", "20.00")], closedAt: null }),
      tenant: { name: "Glow", locale: "de", country: "CA", currency: "CAD" },
      settings: null,
      branch: toronto,
      staff: new Map(),
    });
    expect(doc.meta[0]!.label).toBe("Date");
    expect(doc.payments).toEqual([
      { label: "Cash", value: "$20.00" },
      { label: "Balance due", value: "$36.50", bold: true },
    ]);
  });

  it("every language has every word", () => {
    const keys = Object.keys(LABELS.en!).sort();
    for (const [lang, l] of Object.entries(LABELS)) {
      expect([lang, Object.keys(l).sort()]).toEqual([lang, keys]);
      expect([lang, Object.keys(l.method).sort()]).toEqual([lang, Object.keys(LABELS.en!.method).sort()]);
    }
  });
});
