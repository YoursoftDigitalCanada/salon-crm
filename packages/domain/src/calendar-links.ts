// Portions adapted from Pronto (MIT), see THIRD_PARTY_NOTICES.md
//
// Calendar links (PLAN.md §C "an 'Add to Google Calendar' link for clients, plus an ICS feed"; PLAN.md source map:
// Pronto `lib/gcal.ts` → here). `googleCalendarUrl` is Pronto's buildGCalUrlFromISO; the ICS writer is ours (RFC 5545).

/** Local wall time in a zone as "YYYYMMDDTHHMMSS" (what Google's `dates` wants together with `ctz`). */
function wallStamp(ms: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  // Some engines still write midnight as 24 with hour12 off (Pronto guards against it the same way).
  const h = get("hour").replace("24", "00");
  return `${get("year")}${get("month")}${get("day")}T${h}${get("minute")}${get("second")}`;
}

export interface CalendarEvent {
  /** Stable id, so a calendar updates the event instead of adding a second one. */
  uid: string;
  startsAt: number; // epoch ms
  endsAt: number; // epoch ms
  title: string;
  description?: string | null;
  location?: string | null;
  /** Cancelled events are kept in a feed with STATUS:CANCELLED, so subscribed calendars remove them. */
  cancelled?: boolean;
  /** Last change (epoch ms): calendars use it with SEQUENCE to tell a newer copy. */
  updatedAt?: number;
}

/** "Add to Google Calendar": opens Google's new-event page filled in, in the salon's time zone. */
export function googleCalendarUrl(opts: {
  businessName: string;
  serviceName: string;
  staffName?: string | null;
  startsAt: number;
  endsAt: number;
  timezone: string;
  address?: string | null;
  reference?: string | null;
}): string {
  const details = [
    `Service: ${opts.serviceName}`,
    ...(opts.staffName ? [`With: ${opts.staffName}`] : []),
    ...(opts.reference ? [`Booking: ${opts.reference}`] : []),
  ].join("\n");
  const parts = [
    `action=TEMPLATE`,
    `text=${encodeURIComponent(`Appointment at ${opts.businessName}`)}`,
    `dates=${wallStamp(opts.startsAt, opts.timezone)}/${wallStamp(opts.endsAt, opts.timezone)}`,
    `details=${encodeURIComponent(details)}`,
    `ctz=${encodeURIComponent(opts.timezone)}`,
    ...(opts.address ? [`location=${encodeURIComponent(opts.address)}`] : []),
  ];
  return `https://calendar.google.com/calendar/render?${parts.join("&")}`;
}

/** UTC "YYYYMMDDTHHMMSSZ". */
export function icsStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/** RFC 5545 §3.3.11: backslash, semicolon and comma are escaped; new lines (CRLF, LF or a lone CR) become \n. */
export function icsText(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r\n|\r|\n/g, "\\n");
}

const utf8 = new TextEncoder();

/** RFC 5545 §3.1: lines longer than 75 octets are folded (CRLF + space), never inside a UTF-8 character. */
export function icsFold(line: string): string {
  const out: string[] = [];
  let cur = "";
  let bytes = 0;
  for (const ch of line) {
    const n = utf8.encode(ch).length;
    const limit = out.length ? 74 : 75; // continuation lines start with a space
    if (bytes + n > limit) {
      out.push(cur);
      cur = "";
      bytes = 0;
    }
    cur += ch;
    bytes += n;
  }
  out.push(cur);
  return out.join("\r\n ");
}

/** A whole VCALENDAR: one event (a download) or many (a feed). */
export function buildIcs(opts: {
  name: string;
  events: CalendarEvent[];
  /** How often subscribers should look again, in minutes (a hint; Google decides for itself). */
  refreshMin?: number;
  now?: number;
}): string {
  const now = opts.now ?? Date.now();
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Salon CRM//Calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${icsText(opts.name)}`,
    ...(opts.refreshMin
      ? [`REFRESH-INTERVAL;VALUE=DURATION:PT${opts.refreshMin}M`, `X-PUBLISHED-TTL:PT${opts.refreshMin}M`]
      : []),
  ];
  for (const e of opts.events) {
    const changed = e.updatedAt ?? now;
    lines.push(
      "BEGIN:VEVENT",
      `UID:${e.uid}`,
      `DTSTAMP:${icsStamp(now)}`,
      `LAST-MODIFIED:${icsStamp(changed)}`,
      // Seconds since 2020: grows with every change, as SEQUENCE must.
      `SEQUENCE:${Math.max(0, Math.floor((changed - Date.UTC(2020, 0, 1)) / 1000))}`,
      `DTSTART:${icsStamp(e.startsAt)}`,
      `DTEND:${icsStamp(e.endsAt)}`,
      `SUMMARY:${icsText(e.title)}`,
      ...(e.description ? [`DESCRIPTION:${icsText(e.description)}`] : []),
      ...(e.location ? [`LOCATION:${icsText(e.location)}`] : []),
      `STATUS:${e.cancelled ? "CANCELLED" : "CONFIRMED"}`,
      "TRANSP:OPAQUE",
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return lines.map(icsFold).join("\r\n") + "\r\n";
}
