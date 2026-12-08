// Phase 14 review: two pieces of code are copied into the worker because their dependencies aren't in a shared
// package (libphonenumber-js is only in apps/api and apps/worker; NotifyUserService is a Nest service, Dev B's). This
// runs each pair on the same inputs so the copies can't drift: the lead phone normaliser (API tryLeadPhone vs worker
// leadPhoneE164) and the in-app notice writer (API NotifyUserService.notify vs worker notifyUsers): the same rows and
// the same pg_notify payload (apart from its random id).
import type { Tx } from "@salon/db";
import { leadPhoneE164 } from "../../worker/src/leads/phone";
import { notifyUsers } from "../../worker/src/leads/notify";
import { tryLeadPhone } from "../src/modules/leads/lead-normalization";
import { NotifyUserService } from "../src/modules/notify-user/notify-user.service";
import { pushPayload } from "@salon/shared";

const PHONES: Array<[string | null, string | null]> = [
  ["416-555-0100", "CA"],
  ["(416) 555-0199", "CA"],
  ["+1 416 555 0100", "IN"],
  ["098111 22334", "IN"],
  ["98111 22334", "IN"],
  ["9811122334", null],
  ["09811122334", "zz"],
  ["+44 20 7946 0958", "GB"],
  ["020 7946 0958", "GB"],
  ["0412 345 678", "AU"],
  ["12345", "IN"],
  ["call me", "IN"],
  ["+999 1234 5678", "IN"],
  ["", "IN"],
  ["   ", "CA"],
  [null, "IN"],
  ["+91 98111-22334 ext. 2", "IN"],
  ["555-0100", "US"],
  ["2025550123", "us"],
];

describe("lead phone: API and worker normalise alike", () => {
  it.each(PHONES)("%p with country %p", (phone, country) => {
    expect(leadPhoneE164(phone, country)).toBe(tryLeadPhone(phone, country));
  });
});

/** A stand-in transaction that records what each writer does. */
function recorder(activeUserIds: string[]) {
  const rows: unknown[] = [];
  const notices: Array<Record<string, unknown>> = [];
  const tx = {
    membership: { findMany: async ({ where }: { where: { userId: { in: string[] } } }) => where.userId.in.filter((u) => activeUserIds.includes(u)).map((userId) => ({ userId })) },
    inAppNotification: { createMany: async ({ data }: { data: unknown[] }) => void rows.push(...data) },
    $executeRaw: async (_s: TemplateStringsArray, channel: string, payload: string) => {
      const { id, ...rest } = JSON.parse(payload) as Record<string, unknown>;
      expect(typeof id).toBe("string");
      notices.push({ channel, ...rest });
      return 1;
    },
  };
  return { tx: tx as unknown as Tx, rows, notices };
}

describe("in-app notice: API and worker write alike", () => {
  const api = Object.create(NotifyUserService.prototype) as NotifyUserService;
  const users = Array.from({ length: 160 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
  const cases = [
    { tenantId: "t1", userIds: [users[0]!, users[0]!, users[1]!, "not-active"], type: "lead_new", title: "New lead from Facebook: Asha", link: "/deals/1" },
    { tenantId: "t1", userIds: users, type: "x".repeat(60), title: "y".repeat(250), body: "z".repeat(1200), link: "//evil.example" },
    { tenantId: "t1", userIds: [users[2]!], type: "task_due", title: "Task due", body: null, link: "https://example.test/x" },
    { tenantId: "t1", userIds: [users[3]!], type: "lead_new", title: "Backslash", link: "/\\evil.com" },
    { tenantId: "t1", userIds: [users[3]!], type: "lead_new", title: "Control", link: "/deals/1\u0000x" },
    { tenantId: "t1", userIds: ["not-active"], type: "task_due", title: "Nobody", link: "/tasks/1" },
    { tenantId: "t1", userIds: [], type: "task_due", title: "Nobody", link: null },
  ];
  it.each(cases.map((c, i) => [i, c] as const))("case %i", async (_i, n) => {
    const a = recorder(users);
    const w = recorder(users);
    const outA = await api.notify(a.tx, n);
    const outW = await notifyUsers(w.tx, n);
    expect(outW).toEqual(outA);
    expect(w.rows).toEqual(a.rows);
    expect(w.notices).toEqual(a.notices);
  });
});

describe("a lead notice's link (Dev B's shared safeLink)", () => {
  it('"/\\evil.com" is never stored: the bell row keeps no link, as the API\'s, and the push opens "/"', async () => {
    const w = recorder(["u1"]);
    await notifyUsers(w.tx, { tenantId: "t1", userIds: ["u1"], type: "lead_new", title: "x", link: "/\\evil.com" });
    expect(w.rows).toEqual([expect.objectContaining({ link: null })]);
    expect(w.notices[0]).toMatchObject({ link: null });
    expect(pushPayload({ tenantId: "t1", salon: "Glow", type: "lead_new", link: (w.rows[0] as { link: string | null }).link, locale: "en" }).link).toBe("/");
  });
});
