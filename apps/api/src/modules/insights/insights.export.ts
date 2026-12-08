// The dashboard's, calls' and WhatsApp's ?format=csv|xlsx: their JSON as sheets for the reports' exporter (Dev A's
// reports/export.ts). Money is already the API's decimal strings ("12.34"); rates are fractions.
// Headers are English, as the other reports' files.
import type { ExportSheet } from "../reports/export";
import type { CallReport } from "./call-report.service";
import type { DashboardAppointment, DashboardView } from "./dashboard.service";
import type { WhatsAppReport } from "./wa-report.service";

type KV = { label: string; value: string | number | null; type?: "money" | "percent" | "number" | "text" };
/**
 * A "what / how much" sheet. The exporter types a whole column, so each kind of value has its own typed column and
 * a row fills the one its type names: Count (number), Amount (money, 2 decimals), Rate (percent) or Text. A
 * spreadsheet then reads every count, amount and rate as a number. A row without a type is a count.
 */
const summary = (title: string, rows: KV[]): ExportSheet<KV> => {
  const at = (type: NonNullable<KV["type"]>) => (r: KV) => ((r.type ?? "number") === type ? r.value : null);
  return {
    title,
    columns: [
      { header: "Measure", get: (r) => r.label, width: 44 },
      { header: "Count", get: at("number"), type: "number" },
      { header: "Amount", get: at("money"), type: "money", width: 14 },
      { header: "Rate", get: at("percent"), type: "percent" },
      { header: "Text", get: at("text"), width: 26 },
    ],
    rows,
  };
};
/** Cost per message Meta charged for, as the Analytics page shows it (null when none was charged). */
const costPerCharged = (c: WhatsAppReport["cost"]) => {
  const charged = c.categories.reduce((s, x) => s + x.charged, 0);
  return charged ? Math.round((c.totalCost / charged) * 10_000) / 10_000 : null;
};

export function dashboardSheets(d: DashboardView): ExportSheet[] {
  const sheets: ExportSheet[] = [];
  const head: KV[] = [{ label: "Date", value: d.today, type: "text" }, { label: "Time zone", value: d.timezone, type: "text" }];
  if (d.appointments)
    head.push(
      { label: d.can.appointments === "own" ? "My appointments today" : "Appointments today", value: d.appointments.booked },
      { label: "Upcoming", value: d.appointments.upcoming },
      { label: "In the salon", value: d.appointments.inSalon },
      { label: "Completed", value: d.appointments.completed },
      { label: "No-shows", value: d.appointments.noShow },
      { label: "Cancelled", value: d.appointments.cancelled },
    );
  if (d.revenue) head.push({ label: `Revenue today (${d.currency})`, value: d.revenue.today, type: "money" }, { label: "Sales today", value: d.revenue.salesToday });
  if (d.newClients) head.push({ label: "New clients, last 7 days", value: d.newClients.last7 });
  if (d.noShowRate) head.push({ label: "No-show rate, last 30 days", value: d.noShowRate.last30, type: "percent" });
  if (d.reviews) head.push({ label: "Reviews, last 30 days", value: d.reviews.count }, { label: "Average rating", value: d.reviews.average });
  sheets.push(summary("Today", head));
  if (d.appointments)
    sheets.push({
      title: "Today's appointments",
      columns: [
        { header: "Starts", get: (r) => r.startsAt, type: "date", width: 26 },
        { header: "Ends", get: (r) => r.endsAt, type: "date", width: 26 },
        { header: "Reference", get: (r) => r.refCode },
        { header: "Status", get: (r) => r.status },
        { header: "Client", get: (r) => r.client, width: 24 },
        { header: "Services", get: (r) => r.services.join(", "), width: 30 },
        { header: "Staff", get: (r) => r.staff.join(", "), width: 20 },
      ],
      rows: d.appointments.items,
    } satisfies ExportSheet<DashboardAppointment>);
  if (d.revenue)
    sheets.push({
      title: "Revenue by day",
      columns: [
        { header: "Date", get: (r) => r.date, type: "date" },
        { header: `Revenue (${d.currency})`, get: (r) => r.amount, type: "money" },
      ],
      rows: d.revenue.month,
    } satisfies ExportSheet<{ date: string; amount: string }>);
  if (d.week)
    sheets.push({
      title: "Week",
      columns: [
        { header: "Date", get: (r) => r.date, type: "date" },
        { header: "Appointments", get: (r) => r.count, type: "number" },
      ],
      rows: d.week.days,
    } satisfies ExportSheet<{ date: string; count: number }>);
  if (d.goals)
    sheets.push({
      title: "Goals",
      columns: [
        { header: "Stylist", get: (r) => r.name, width: 24 },
        { header: `Target for ${d.goals.month} (${d.currency})`, get: (r) => r.target, type: "money" },
        { header: `Sales before tax (${d.currency})`, get: (r) => r.sales, type: "money" },
        { header: "Attainment", get: (r) => r.attainment, type: "percent" },
      ],
      rows: d.goals.staff,
    } satisfies ExportSheet<NonNullable<DashboardView["goals"]>["staff"][number]>);
  if (d.leadSources)
    sheets.push({
      title: "Lead sources",
      columns: [
        { header: "Source", get: (r) => r.source },
        { header: `Leads in ${d.leadSources.month}`, get: (r) => r.count, type: "number" },
      ],
      rows: d.leadSources.sources,
    } satisfies ExportSheet<{ source: string; count: number }>);
  return sheets;
}

export function callSheets(r: CallReport): ExportSheet[] {
  const x = r.totals;
  return [
    summary("Summary", [
      { label: "From", value: r.from, type: "text" },
      { label: "To", value: r.to, type: "text" },
      { label: "Calls", value: x.calls },
      { label: "Inbound", value: x.inbound },
      { label: "Inbound answered", value: x.inboundAnswered },
      { label: "Answered by the AI", value: x.inboundAnsweredByAi },
      { label: "Answered by the salon", value: x.inboundAnsweredBySalon },
      { label: "Missed", value: x.inboundMissed },
      { label: "Still ringing", value: x.inboundRinging },
      { label: "Answer rate", value: x.answerRate, type: "percent" },
      { label: "Outbound (AI calls)", value: x.outbound },
      { label: "Reached a person", value: x.outboundReached },
      { label: "Voicemail", value: x.outboundVoicemail },
      { label: "Not reached", value: x.outboundNotReached },
      { label: "Reach rate", value: x.reachRate, type: "percent" },
      { label: "Talk time (seconds)", value: x.talkSeconds },
      { label: "Average call (seconds)", value: x.avgDurationS },
      { label: "Booked by the AI", value: x.aiBookings },
      { label: "Of those, completed", value: x.aiBookingsCompleted },
      { label: `AI-booked revenue (${r.currency})`, value: x.aiBookedRevenue, type: "money" },
    ]),
    {
      title: "By day",
      columns: [
        { header: "Date", get: (d) => d.date, type: "date" },
        { header: "Inbound", get: (d) => d.inbound, type: "number" },
        { header: "Outbound", get: (d) => d.outbound, type: "number" },
        { header: "Inbound answered", get: (d) => d.answered, type: "number" },
        { header: "Outbound reached", get: (d) => d.reached, type: "number" },
        { header: "Missed", get: (d) => d.missed, type: "number" },
        { header: "Booked by the AI", get: (d) => d.aiBookings, type: "number" },
      ],
      rows: r.days,
    } satisfies ExportSheet<CallReport["days"][number]>,
    {
      title: "Outcomes",
      columns: [
        { header: "Outcome", get: (o) => o.outcome },
        { header: "Calls", get: (o) => o.count, type: "number" },
      ],
      rows: r.outcomes,
    } satisfies ExportSheet<CallReport["outcomes"][number]>,
    {
      title: "Sentiment",
      columns: [
        { header: "Sentiment", get: (o) => o.sentiment },
        { header: "Calls", get: (o) => o.count, type: "number" },
      ],
      rows: r.sentiment,
    } satisfies ExportSheet<CallReport["sentiment"][number]>,
  ];
}

export function waSheets(r: WhatsAppReport): ExportSheet[] {
  const x = r.totals;
  return [
    summary("Summary", [
      { label: "From", value: r.from, type: "text" },
      { label: "To", value: r.to, type: "text" },
      { label: "Messages sent (Meta took them)", value: x.sent },
      { label: "Delivered", value: x.delivered },
      { label: "Read", value: x.read },
      { label: "Failed at Meta", value: x.failed },
      { label: "Not sent (failed before Meta)", value: x.notSent },
      { label: "Still queued", value: x.queued },
      { label: "Delivery rate", value: x.deliveryRate, type: "percent" },
      { label: "Read rate", value: x.readRate, type: "percent" },
      { label: "Bot replies", value: x.botReplies },
      { label: "Messages received", value: x.received },
      { label: "Bookings on WhatsApp", value: r.bookings.total },
      { label: "Booked by the AI", value: r.bookings.byAi },
      { label: "Booked in the WhatsApp booking form", value: r.bookings.byFlow },
      { label: "Other (added by the team, source WhatsApp)", value: r.bookings.other },
      { label: "Completed", value: r.bookings.completed },
      { label: "Cancelled", value: r.bookings.cancelled },
      { label: `Bookings revenue (${r.currency})`, value: r.bookings.revenue, type: "money" },
      // Meta's numbers in the WhatsApp account's currency, up to 4 decimals: a count-typed (plain number) cell.
      { label: `Meta's charges${r.cost.currency ? ` (${r.cost.currency})` : ""}`, value: r.cost.totalCost },
      {
        label: `Cost per charged message, approximate (Meta reports cost by UTC day)${r.cost.currency ? ` (${r.cost.currency})` : ""}`,
        value: costPerCharged(r.cost),
      },
    ]),
    {
      title: "By day",
      columns: [
        { header: "Date", get: (d) => d.date, type: "date" },
        { header: "Sent", get: (d) => d.sent, type: "number" },
        { header: "Delivered", get: (d) => d.delivered, type: "number" },
        { header: "Read", get: (d) => d.read, type: "number" },
        { header: "Failed at Meta", get: (d) => d.failed, type: "number" },
        { header: "Not sent", get: (d) => d.notSent, type: "number" },
        { header: "Received", get: (d) => d.received, type: "number" },
      ],
      rows: r.days,
    } satisfies ExportSheet<WhatsAppReport["days"][number]>,
    {
      title: "By message",
      columns: [
        { header: "Message", get: (e) => e.event, width: 24 },
        { header: "Sent", get: (e) => e.sent, type: "number" },
        { header: "Delivered", get: (e) => e.delivered, type: "number" },
        { header: "Read", get: (e) => e.read, type: "number" },
        { header: "Failed at Meta", get: (e) => e.failed, type: "number" },
        { header: "Not sent", get: (e) => e.notSent, type: "number" },
      ],
      rows: r.events,
    } satisfies ExportSheet<WhatsAppReport["events"][number]>,
    {
      title: "Cost",
      columns: [
        { header: "Category", get: (c) => c.category },
        { header: "Messages priced", get: (c) => c.sent, type: "number" },
        { header: "Charged", get: (c) => c.charged, type: "number" },
        { header: "Free", get: (c) => c.free, type: "number" },
        // Meta's numbers in the WhatsApp account's currency, up to 4 decimals (not the salon's minor units).
        { header: `Meta's charges${r.cost.currency ? ` (${r.cost.currency})` : ""}`, get: (c) => c.cost, type: "number" },
      ],
      rows: r.cost.categories,
    } satisfies ExportSheet<WhatsAppReport["cost"]["categories"][number]>,
  ];
}
