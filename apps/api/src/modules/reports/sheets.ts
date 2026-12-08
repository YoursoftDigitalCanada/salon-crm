// What each report's CSV / XLSX holds: its tables, as sheets for the shared exporter (export.ts). Headers are English,
// as the client and inventory exports' are.
import type { ExportColumn, ExportColumnType, ExportSheet } from "./export";
import type { ReportLinksService } from "./links.service";
import type { ReportsService } from "./reports.service";

type Data<K extends keyof ReportsService> = ReportsService[K] extends (
  ...args: never[]
) => Promise<infer R>
  ? R
  : never;
type Links<K extends keyof ReportLinksService> = ReportLinksService[K] extends (
  ...args: never[]
) => Promise<infer R>
  ? R
  : never;

const text = <R>(
  header: string,
  get: (r: R) => string | null | undefined,
  width?: number,
): ExportColumn<R> => ({ header, get, type: "text", width });
const num = <R>(header: string, get: (r: R) => number | null | undefined): ExportColumn<R> => ({
  header,
  get,
  type: "number",
});
const cash = <R>(
  header: string,
  get: (r: R) => string | number | null | undefined,
): ExportColumn<R> => ({ header, get, type: "money" });
const pct = <R>(header: string, get: (r: R) => number | null | undefined): ExportColumn<R> => ({
  header,
  get,
  type: "percent",
});
const date = <R>(header: string, get: (r: R) => string | null | undefined): ExportColumn<R> => ({
  header,
  get,
  type: "date",
  width: 14,
});

/**
 * A sheet of label / value lines (a report's totals). Each line says what its value is (money, number, percent, date;
 * text when left out), so the XLSX holds money and counts as numbers a spreadsheet can add up, and the CSV writes them
 * plain ("-565.00", not text). Item / Value stay two columns (the value is typed per row, not per column).
 */
type Line = [label: string, value: string | number | null, type?: ExportColumnType];
const summary = (title: string, lines: Line[]): ExportSheet<Line> => ({
  title,
  columns: [
    text("Item", (r) => r[0], 28),
    { header: "Value", get: (r) => r[1], typeOf: (r) => r[2] ?? "text", width: 18 },
  ],
  rows: lines,
});

type MethodRow = { method: string; payments: number; taken: string; refunded: string; net: string };
const methodColumns: ExportColumn<MethodRow>[] = [
  text("Method", (r) => r.method),
  num("Payments", (r) => r.payments),
  cash("Taken", (r) => r.taken),
  cash("Refunded", (r) => r.refunded),
  cash("Net", (r) => r.net),
];

export const ReportSheets = {
  revenue(d: Data<"revenue">): ExportSheet[] {
    const t = d.totals;
    return [
      {
        title: "By day",
        columns: [
          date("Date", (r: (typeof d.byDay)[number]) => r.date),
          num("Sales", (r) => r.sales),
          cash("Sold (excl. credit)", (r) => r.gross),
          cash("Refunds (excl. credit)", (r) => r.refunds),
          cash("Revenue (excl. credit)", (r) => r.revenue),
          cash("Revenue before tax (no tips)", (r) => r.revenueBeforeTax),
          cash("Money taken (payments - refunds)", (r) => r.taken),
          cash("Target", (r) => r.target),
          cash("Targeted stylists' revenue before tax", (r) => r.targetAchieved),
        ],
        rows: d.byDay,
      },
      summary("Totals", [
        ["From", d.from, "date"],
        ["To", d.to, "date"],
        ["Currency", d.currency],
        ["Sales", t.sales, "number"],
        ["Sold (excl. credit)", t.gross, "money"],
        ["Refunds (excl. credit)", t.refunds, "money"],
        ["Revenue (excl. credit)", t.revenue, "money"],
        ["Revenue before tax (no tips)", t.revenueBeforeTax, "money"],
        ["Tax", t.tax, "money"],
        ["Tips", t.tips, "money"],
        ["Tips refunded", t.tipRefunds, "money"],
        ["Average sale (revenue / sales)", t.avgSale, "money"],
        ["Wallet top-ups and gift cards sold (not revenue)", t.credit.sold, "money"],
        ["Wallet top-ups and gift cards refunded", t.credit.refunded, "money"],
        ["Money taken: payments", t.taken?.payments ?? null, "money"],
        ["Money taken: refunds", t.taken?.refunded ?? null, "money"],
        ["Money taken (payments - refunds)", t.taken?.net ?? null, "money"],
        ["Receipts: subtotal", t.receipts?.subtotal ?? null, "money"],
        ["Receipts: discounts", t.receipts?.discounts ?? null, "money"],
        ["Receipts: total", t.receipts?.total ?? null, "money"],
        ["Target", d.target?.amount ?? null, "money"],
        ["Targeted stylists' revenue before tax", d.target?.achieved ?? null, "money"],
        ["Target attainment", d.target?.attainment ?? null, "percent"],
        ["Salon revenue before tax", d.target?.salonRevenueBeforeTax ?? null, "money"],
      ]),
      {
        title: "By type",
        columns: [
          text("Type", (r: (typeof d.byType)[number]) => r.type),
          text("Counts as revenue", (r) => (r.inRevenue ? "Yes" : "No")),
          cash("Sold", (r) => r.gross),
          cash("Refunds", (r) => r.refunds),
          cash("Net", (r) => r.net),
        ],
        rows: d.byType,
      },
      {
        title: "By staff",
        columns: [
          text("Staff", (r: (typeof d.byStaff)[number]) => r.name ?? "No stylist", 24),
          cash("Sold", (r) => r.gross),
          cash("Refunds", (r) => r.refunds),
          cash("Revenue (excl. credit)", (r) => r.revenue),
          cash("Revenue before tax", (r) => r.revenueBeforeTax),
        ],
        rows: d.byStaff,
      },
      {
        title: "By branch",
        columns: [
          text("Branch", (r: (typeof d.byBranch)[number]) => r.name, 24),
          num("Sales", (r) => r.sales),
          cash("Sold", (r) => r.gross),
          cash("Refunds", (r) => r.refunds),
          cash("Revenue (excl. credit)", (r) => r.revenue),
        ],
        rows: d.byBranch,
      },
      ...(d.byMethod
        ? [{ title: "How clients paid", columns: methodColumns, rows: d.byMethod }]
        : []),
    ];
  },

  services(d: Data<"services">): ExportSheet[] {
    type R = (typeof d.data)[number];
    return [
      {
        title: "Services",
        columns: [
          text<R>("Service", (r) => r.name, 28),
          text("Category", (r) => r.category, 18),
          num("Appointments done", (r) => r.appointments),
          num("Sold", (r) => r.qty),
          num("Refunded", (r) => r.refundedQty),
          cash("Gross", (r) => r.gross),
          cash("Refunds", (r) => r.refunds),
          cash("Net", (r) => r.net),
          cash("Net before tax", (r) => r.netBeforeTax),
          pct("Share", (r) => r.share),
        ],
        rows: d.data,
      },
    ];
  },

  products(d: Data<"products">): ExportSheet[] {
    type R = (typeof d.data)[number];
    return [
      {
        title: "Products",
        columns: [
          text<R>("Product", (r) => r.name, 28),
          text("SKU", (r) => r.sku),
          text("Brand", (r) => r.brand),
          text("Category", (r) => r.category, 18),
          num("Sold", (r) => r.qty),
          num("Refunded", (r) => r.refundedQty),
          cash("Gross", (r) => r.gross),
          cash("Refunds", (r) => r.refunds),
          cash("Net", (r) => r.net),
          cash("Net before tax", (r) => r.netBeforeTax),
          pct("Share", (r) => r.share),
        ],
        rows: d.data,
      },
    ];
  },

  staff(d: Data<"staff">): ExportSheet[] {
    type R = (typeof d.data)[number];
    return [
      {
        title: "Staff",
        columns: [
          text<R>("Staff", (r) => r.name, 24),
          num("Appointments done", (r) => r.appointments),
          num("No-shows", (r) => r.noShows),
          num("Booked minutes", (r) => r.bookedMinutes),
          num("Working minutes", (r) => r.workingMinutes),
          pct("Utilisation", (r) => r.utilisation),
          cash("Services", (r) => r.services),
          cash("Products", (r) => r.products),
          cash("Net", (r) => r.net),
          cash("Net before tax", (r) => r.netBeforeTax),
          cash("Monthly target", (r) => r.monthlyTarget),
          cash("Target for the range", (r) => r.target),
          pct("Attainment", (r) => r.attainment),
        ],
        rows: d.data,
      },
    ];
  },

  clients(d: Data<"clients">): ExportSheet[] {
    const l = d.lifetime;
    return [
      summary("Clients", [
        ["From", d.from, "date"],
        ["To", d.to, "date"],
        ["New clients", d.range.newClients, "number"],
        ["Clients who bought", d.range.activeClients, "number"],
        ["Returning", d.range.returningClients, "number"],
        ["First time", d.range.firstTimeClients, "number"],
        ["Spent", d.range.spent, "money"],
        ["Spend per client", d.range.spendPerClient, "money"],
        ["Lifetime: as of", l.asOf, "date"],
        ["Lifetime: out of date", l.stale ? "Yes" : "No"],
        ["Lifetime: clients with visits", l.clients, "number"],
        ["Lifetime value (average)", l.avgValue, "money"],
        ["Lifetime value (median)", l.medianValue, "money"],
        ["Visits per client", l.avgVisits, "number"],
        ["Days between visits", l.avgDaysBetweenVisits, "number"],
        ["Came back at least once", l.repeatRate, "percent"],
      ]),
      {
        title: "Visit frequency",
        columns: [
          text("Visits", (r: (typeof l.frequency)[number]) => r.visits),
          num("Clients", (r) => r.clients),
        ],
        rows: l.frequency,
      },
      {
        title: "Top clients",
        columns: [
          text("Client", (r: (typeof l.top)[number]) => r.name, 24),
          num("Visits", (r) => r.visits),
          cash("Spent", (r) => r.spent),
          date("Last visit", (r) => r.lastVisitAt),
        ],
        rows: l.top,
      },
    ];
  },

  retention(d: Data<"retention">): ExportSheet[] {
    return [
      summary("Retention", [
        ["From", d.from, "date"],
        ["To", d.to, "date"],
        ["Visits", d.rebooking.visits, "number"],
        ["Rebooked", d.rebooking.rebooked, "number"],
        ["Rebooking rate", d.rebooking.rate, "percent"],
        ["Clients in the previous period", d.retention.previousClients, "number"],
        ["Came back", d.retention.returned, "number"],
        ["Retention rate", d.retention.rate, "percent"],
        ["New clients", d.newClients.clients, "number"],
        ["New clients who came back", d.newClients.returned, "number"],
      ]),
      {
        title: "By month",
        columns: [
          text("Month", (r: (typeof d.byMonth)[number]) => r.month),
          num("Visits", (r) => r.visits),
          num("Rebooked", (r) => r.rebooked),
          pct("Rebooking rate", (r) => r.rate),
        ],
        rows: d.byMonth,
      },
    ];
  },

  noShows(d: Data<"noShows">): ExportSheet[] {
    return [
      {
        title: "By day",
        columns: [
          date("Date", (r: (typeof d.byDay)[number]) => r.date),
          num("Appointments", (r) => r.appointments),
          num("No-shows", (r) => r.noShows),
          pct("Rate", (r) => r.rate),
        ],
        rows: d.byDay,
      },
      {
        title: "By staff",
        columns: [
          text("Staff", (r: (typeof d.byStaff)[number]) => r.name, 24),
          num("Appointments", (r) => r.appointments),
          num("No-shows", (r) => r.noShows),
          pct("Rate", (r) => r.rate),
        ],
        rows: d.byStaff,
      },
      {
        title: "Clients",
        columns: [
          text("Client", (r: (typeof d.topClients)[number]) => r.name, 24),
          num("Appointments", (r) => r.appointments),
          num("No-shows", (r) => r.noShows),
        ],
        rows: d.topClients,
      },
    ];
  },

  leads(d: Data<"leads">): ExportSheet[] {
    return [
      {
        title: "Funnel",
        columns: [
          text("Stage", (r: (typeof d.funnel)[number]) => r.name, 20),
          num("Reached", (r) => r.reached),
          pct("Of all leads", (r) => r.rate),
          pct("From the stage before", (r) => r.fromPrevious),
        ],
        rows: d.funnel,
      },
      {
        title: "By stage",
        columns: [
          text("Stage", (r: (typeof d.byStage)[number]) => r.name ?? "No stage", 20),
          text("Kind", (r) => r.kind),
          num("Leads", (r) => r.leads),
          cash("Value", (r) => r.value),
        ],
        rows: d.byStage,
      },
      summary("Totals", [
        ["Note", d.note],
        ["Leads", d.totals.leads, "number"],
        ["Open", d.totals.open, "number"],
        ["Won", d.totals.won, "number"],
        ["Lost", d.lost, "number"],
      ]),
      {
        title: "By source",
        columns: [
          text("Source", (r: (typeof d.bySource)[number]) => r.source ?? "Unknown", 20),
          num("Leads", (r) => r.leads),
          num("Won", (r) => r.won),
          pct("Win rate", (r) => r.winRate),
        ],
        rows: d.bySource,
      },
    ];
  },

  campaigns(d: Data<"campaigns">): ExportSheet[] {
    type R = (typeof d.data)[number];
    return [
      {
        title: "Campaigns",
        columns: [
          text<R>("Campaign", (r) => r.name, 28),
          text("Channel", (r) => r.channel),
          date("First sent", (r) => r.sentAt),
          num("Sent", (r) => r.sent),
          num("Opened", (r) => r.opened),
          num("Clicked", (r) => r.clicked),
          num("Bookings", (r) => r.bookings),
          num("Clients who bought", (r) => r.buyers),
          num("Sales", (r) => r.sales),
          cash("Revenue", (r) => r.revenue),
          cash("Revenue per message", (r) => r.revenuePerMessage),
          pct("Conversion", (r) => r.conversion),
        ],
        rows: d.data,
      },
      summary("Notes", [
        ["Branches", "Salon-wide (no branch filter)"],
        ["Note", d.note],
      ]),
    ];
  },

  csat(d: Data<"csat">): ExportSheet[] {
    return [
      {
        title: "By month",
        columns: [
          text("Month", (r: (typeof d.byMonth)[number]) => r.month),
          num("Reviews", (r) => r.reviews),
          num("Average", (r) => r.average),
          pct("CSAT", (r) => r.csat),
        ],
        rows: d.byMonth,
      },
      {
        title: "By staff",
        columns: [
          text("Staff", (r: (typeof d.byStaff)[number]) => r.name, 24),
          num("Reviews", (r) => r.reviews),
          num("Average", (r) => r.average),
          pct("CSAT", (r) => r.csat),
        ],
        rows: d.byStaff,
      },
      {
        title: "Ratings",
        columns: [
          num("Rating", (r: (typeof d.distribution)[number]) => r.rating),
          num("Reviews", (r) => r.reviews),
        ],
        rows: d.distribution,
      },
    ];
  },

  commissions(d: Links<"commissions">): ExportSheet[] {
    type R = (typeof d.data)[number];
    return [
      {
        title: `Commissions ${d.period}`,
        columns: [
          text<R>("Staff", (r) => r.name, 24),
          text("Service %", (r) => r.servicePct),
          text("Product %", (r) => r.productPct),
          num("Sales", (r) => r.sales),
          cash("Services", (r) => r.services),
          cash("Products", (r) => r.products),
          cash("Commission", (r) => r.commission),
          cash("Paid", (r) => r.paid),
          cash("Owed", (r) => r.owed),
        ],
        rows: d.data,
      },
    ];
  },

  zReport(s: Links<"zReport">): ExportSheet[] {
    const z = s.report;
    return [
      summary("Z-report", [
        ["Opened", s.openedAt, "date"],
        ["Opened by", s.openedByName],
        ["Closed", s.closedAt, "date"],
        ["Closed by", s.closedByName],
        ["Status", s.status],
        ["Opening cash", z.openingCash, "money"],
        ["Taken", z.takenTotal, "money"],
        ["Refunded", z.refundedTotal, "money"],
        ["Cash in", z.cashIn, "money"],
        ["Cash out", z.cashOut, "money"],
        ["Expected cash", z.expectedCash, "money"],
        ["Counted cash", z.countedCash ?? null, "money"],
        ["Over (+) / short (-)", z.difference ?? null, "money"],
        ["Sales", z.sales.count, "number"],
        ["Voided", z.sales.voided, "number"],
        ["Subtotal", z.sales.subtotal, "money"],
        ["Discounts", z.sales.discounts, "money"],
        ["Tax", z.sales.tax, "money"],
        ["Tips", z.sales.tips, "money"],
        ["Total", z.sales.total, "money"],
      ]),
      {
        title: "Payments",
        columns: [
          text("Method", (r: (typeof z.methods)[number]) => r.method),
          num("Payments", (r) => r.payments),
          cash("Taken", (r) => r.taken),
          cash("Refunded", (r) => r.refunded),
          cash("Net", (r) => r.net),
        ],
        rows: z.methods,
      },
      {
        title: "Taxes",
        columns: [
          text("Tax", (r: (typeof z.sales.taxes)[number]) => r.name, 20),
          text("Code", (r) => r.code),
          text("Rate %", (r) => r.rate),
          cash("Amount", (r) => r.amount),
        ],
        rows: z.sales.taxes,
      },
    ];
  },

  zReports(d: Links<"zReports">): ExportSheet[] {
    type R = (typeof d.data)[number];
    return [
      {
        title: "Register sessions",
        columns: [
          date<R>("Opened", (r) => r.openedAt),
          date("Closed", (r) => r.closedAt),
          text("Status", (r) => r.status),
          cash("Opening cash", (r) => r.openingCash),
          cash("Taken", (r) => r.report.takenTotal),
          cash("Refunded", (r) => r.report.refundedTotal),
          cash("Expected cash", (r) => r.expectedCash),
          cash("Counted cash", (r) => r.closingCash),
          cash("Over / short", (r) => r.difference),
          num("Sales", (r) => r.report.sales.count),
          cash("Sales total", (r) => r.report.sales.total),
        ],
        rows: d.data,
      },
    ];
  },
};
