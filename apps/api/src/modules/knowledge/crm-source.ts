// What the salon's knowledge base is built from (PLAN.md review log #74 step 5, "auto-sync services/prices/hours into
// the KB"): the salon's CRM data, written out as short documents, one per thing that changes on its own: the salon
// (name, kind, booking page, branches), each open branch (address, phone, opening hours with breaks and closed days,
// closures to come), each service (duration, price in the salon's currency, category, description, a stylist's own
// price or duration, a deposit of its own), the booking policies (cancel and change windows, notice, how far ahead,
// deposits, choosing anyone, waitlist, terms) and each active FAQ. ai-agent-platform has no CRM, so the documents
// themselves are new here; the reads follow the booking page's (public.service.ts `page`: open branches, their hours,
// active services bookable online that a bookable person does, the booking settings' defaults, deposits only once a payment
// account is connected) and the facts are the ones salon_info and list_services already give the AI (salon-port.ts).
// An FAQ is one chunk "Question: …\nAnswer: …", as the agent embeds an FAQ (faq/faq.service.ts `embedFaq`).
import { type PrismaClient, withTenant } from "@salon/db";
import { PAYMENT_PROVIDERS } from "@salon/shared";
import type { Env } from "../../env";
import { emailMoney } from "../mail/templates";

export interface SourceDoc {
  /** Stable key, kept in knowledge_documents.source_url: "crm:service:<id>", "faq:<id>", "upload:<id>", "web:<id>", "note:<id>" */
  key: string;
  /** crm and faq from here; upload, website and note from the owner's own sources (owner-source.ts, Phase 18D). */
  sourceType: "crm" | "faq" | "upload" | "website" | "note";
  title: string;
  content: string;
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** Monday first, as a week is read out. */
const WEEK = [1, 2, 3, 4, 5, 6, 0];

const lines = (...xs: Array<string | null | false | undefined>) => xs.filter(Boolean).join("\n");
const minutes = (m: number) => (m % 60 === 0 && m >= 60 ? `${m / 60} hour${m === 60 ? "" : "s"}` : `${m} minutes`);
const day = (d: Date) => d.toISOString().slice(0, 10);
/** Today's date ("YYYY-MM-DD") where the branch is. */
const localToday = (now: Date, tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
// The salon statuses whose booking page is open (public.service.ts OPEN).
const OPEN = ["trial", "active", "past_due", "read_only"];

function depositWords(mode: string, value: string, currency: string, locale: string | null) {
  if (mode === "percent") return `a deposit of ${Number(value)}% of the price`;
  if (mode === "fixed") return `a deposit of ${emailMoney(value, currency, locale)}`;
  if (mode === "full") return "the full price in advance";
  return null;
}

export async function crmDocuments(prisma: PrismaClient, env: Pick<Env, "BOOKING_URL">, tenantId: string, now = new Date()): Promise<SourceDoc[]> {
  return withTenant(prisma, tenantId, async (tx) => {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, slug: true, businessType: true, currency: true, locale: true, status: true, enabledModules: true, deletedAt: true } });
    // As PublicService.tenantOf: the booking page exists only for an open salon with the bookings module on.
    const bookingPage = !t.deletedAt && OPEN.includes(t.status) && t.enabledModules.includes("bookings");
    const settings = await tx.bookingSettings.findFirst({ where: { tenantId } });
    const paid = await tx.integration.count({ where: { tenantId, provider: { in: [...PAYMENT_PROVIDERS] }, status: "connected", deletedAt: null, configEnc: { not: null } } });
    const branches = await tx.branch.findMany({
      where: { tenantId, deletedAt: null, isActive: true },
      orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
      select: { id: true, name: true, address: true, city: true, phone: true, timezone: true },
    });
    const hours = await tx.businessHour.findMany({ where: { tenantId, branchId: { in: branches.map((b) => b.id) } }, orderBy: { weekday: "asc" } });
    const closures = await tx.closure.findMany({ where: { tenantId, deletedAt: null, endsOn: { gte: new Date(`${day(new Date(now.getTime() - 86_400_000))}T00:00:00Z`) } }, orderBy: { startsOn: "asc" }, take: 50 });
    const services = await tx.service.findMany({
      where: { tenantId, deletedAt: null, isActive: true, onlineBookable: true },
      orderBy: [{ sort: "asc" }, { name: "asc" }],
      select: { id: true, name: true, description: true, durationMin: true, price: true, priceType: true, depositOverride: true, category: { select: { name: true, deletedAt: true } } },
    });
    const offered = await tx.staffService.findMany({
      where: { tenantId, serviceId: { in: services.map((s) => s.id) }, staff: { deletedAt: null, isActive: true, isBookable: true } },
      select: { serviceId: true, priceOverride: true, durationOverride: true, staff: { select: { name: true, sort: true } } },
    });
    const faqs = await tx.faqEntry.findMany({ where: { tenantId, isActive: true, deletedAt: null }, orderBy: { createdAt: "asc" }, select: { id: true, question: true, answer: true } });

    const cur = t.currency;
    // Amounts as the salon's clients read them (review item 14): a French salon in Canada says "45,00 $", and the
    // receptionist and the WhatsApp AI quote them so.
    const lang = t.locale;
    const docs: SourceDoc[] = [];
    const where = (b: (typeof branches)[number]) => [b.address, b.city].filter(Boolean).join(", ");
    docs.push({
      key: "crm:salon",
      sourceType: "crm",
      title: t.name,
      content: lines(
        `${t.name} is a ${t.businessType}.`,
        bookingPage && `Online booking page: ${env.BOOKING_URL.replace(/\/$/, "")}/${t.slug}`,
        `Prices are in ${cur}.`,
        branches.length > 1 && `Branches: ${branches.map((b) => (where(b) ? `${b.name} (${where(b)})` : b.name)).join("; ")}.`,
      ),
    });

    for (const b of branches) {
      const own = hours.filter((h) => h.branchId === b.id);
      const week = WEEK.flatMap((wd) => {
        const h = own.find((x) => x.weekday === wd);
        if (!h) return [];
        if (h.isClosed || !h.openTime || !h.closeTime) return [`${DAYS[wd]}: closed`];
        return [`${DAYS[wd]}: open ${h.openTime} to ${h.closeTime}${h.breakStart && h.breakEnd ? `, closed for a break ${h.breakStart} to ${h.breakEnd}` : ""}`];
      });
      const off = closures
        .filter((c) => (c.branchId === null || c.branchId === b.id) && day(c.endsOn) >= localToday(now, b.timezone))
        .map((c) => `Closed ${day(c.startsOn) === day(c.endsOn) ? `on ${day(c.startsOn)}` : `from ${day(c.startsOn)} to ${day(c.endsOn)}`}${c.reason ? ` (${c.reason})` : ""}`);
      docs.push({
        key: `crm:branch:${b.id}`,
        sourceType: "crm",
        title: branches.length > 1 ? `${t.name}, ${b.name}` : t.name,
        content: lines(
          branches.length > 1 ? `${t.name}, ${b.name} branch.` : `${t.name} (${b.name}).`,
          where(b) && `Address: ${where(b)}.`,
          b.phone && `Phone: ${b.phone}.`,
          week.length > 0 && `Opening hours (time zone ${b.timezone}):`,
          ...week,
          ...off,
        ),
      });
    }

    // As the booking page: a service nobody bookable does can't be booked, so the AI isn't told about it either.
    for (const s of services.filter((x) => offered.some((o) => o.serviceId === x.id))) {
      const price = s.priceType === "free" ? "Free" : `${s.priceType === "from" ? "From " : ""}${emailMoney(s.price.toString(), cur, lang)}`;
      const people = offered
        .filter((o) => o.serviceId === s.id && (o.priceOverride != null || o.durationOverride != null))
        .sort((a, b) => a.staff.sort - b.staff.sort || a.staff.name.localeCompare(b.staff.name))
        .map((o) => `With ${o.staff.name}: ${[o.durationOverride != null && minutes(o.durationOverride), o.priceOverride != null && emailMoney(o.priceOverride.toString(), cur, lang)].filter(Boolean).join(", ")}.`);
      const dep = s.depositOverride as { mode?: string; value?: string } | null;
      const depWords = paid && dep?.mode ? (dep.mode === "none" ? "No deposit is taken for this service." : `Booking it takes ${depositWords(dep.mode, String(dep.value ?? "0"), cur, lang)}.`) : null;
      docs.push({
        key: `crm:service:${s.id}`,
        sourceType: "crm",
        title: s.name,
        content: lines(
          `Service: ${s.name}.`,
          s.category && !s.category.deletedAt && `Category: ${s.category.name}.`,
          `Duration: ${minutes(s.durationMin)}.`,
          `Price: ${price}.`,
          ...people,
          depWords,
          s.description?.trim(),
        ),
      });
    }

    const b = {
      cancelWindowH: settings?.cancelWindowH ?? 4,
      rescheduleWindowH: settings?.rescheduleWindowH ?? 4,
      minNoticeMin: settings?.minNoticeMin ?? 60,
      maxAdvanceDays: settings?.maxAdvanceDays ?? 60,
      allowAnyStaff: settings?.allowAnyStaff ?? true,
      waitlistEnabled: settings?.waitlistEnabled ?? true,
      depositMode: settings?.depositMode ?? "none",
      depositValue: (settings?.depositValue ?? 0).toString(),
      termsText: settings?.termsText ?? null,
    };
    const deposit = paid ? depositWords(b.depositMode, b.depositValue, cur, lang) : null;
    docs.push({
      key: "crm:policies",
      sourceType: "crm",
      title: "Booking policies",
      content: lines(
        `Booking policies of ${t.name}.`,
        `Cancelling: a booking can be cancelled up to ${b.cancelWindowH} hours before it starts.`,
        `Changing: a booking can be moved to another time up to ${b.rescheduleWindowH} hours before it starts.`,
        `Notice: bookings must be made at least ${minutes(b.minNoticeMin)} ahead, and at most ${b.maxAdvanceDays} days ahead.`,
        deposit ? `Deposit: booking takes ${deposit} (some services have their own rule).` : "Deposit: no deposit is taken when booking.",
        b.allowAnyStaff ? "Clients can choose a stylist or anyone available." : "Clients choose who they want to see.",
        b.waitlistEnabled ? "Waitlist: when a time is full, clients can join the waitlist and are offered a time that frees up." : null,
        b.termsText?.trim() && `Terms: ${b.termsText.trim()}`,
      ),
    });

    for (const f of faqs) docs.push({ key: `faq:${f.id}`, sourceType: "faq", title: f.question, content: `Question: ${f.question}\nAnswer: ${f.answer}` });
    return docs;
  });
}
