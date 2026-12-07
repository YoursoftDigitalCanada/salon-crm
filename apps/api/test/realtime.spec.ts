// Socket.IO: who may connect, which rooms they land in, and that sign-out / removal cut them off live.
import { io, type Socket } from "socket.io-client";
import { call, type Harness, joinAs, listen, openHarness, register } from "./support";

let h: Harness;
let base = "";
const open: Socket[] = [];

beforeAll(async () => {
  h = await openHarness();
  base = await listen(h);
});
afterAll(async () => {
  for (const s of open) s.disconnect();
  await h.close();
});

function connect(token?: string): Socket {
  const s = io(base, { path: "/socket.io", transports: ["websocket"], auth: token ? { token } : {}, reconnection: false, forceNew: true });
  open.push(s);
  return s;
}

function once<T = Record<string, unknown>>(s: Socket, event: string, ms = 3000): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no ${event} within ${ms} ms`)), ms);
    s.once(event, (payload: T) => {
      clearTimeout(t);
      resolve(payload);
    });
  });
}

/** Resolves true if the event arrives within the window, false otherwise. */
function arrives(s: Socket, event: string, ms = 400): Promise<boolean> {
  return once(s, event, ms).then(
    () => true,
    () => false,
  );
}

const ready = (s: Socket) => once<{ tenantId: string | null }>(s, "ready");
const refused = (s: Socket) => once<Error & { data?: { code: string } }>(s, "connect_error");

describe("realtime connections", () => {
  it("refuses a missing, forged or garbage token", async () => {
    expect((await refused(connect())).data?.code).toBe("UNAUTHENTICATED");
    expect((await refused(connect("not-a-jwt"))).data?.code).toBe("SESSION_EXPIRED");
    const o = await register(h);
    const [head, body] = o.token.split(".");
    expect((await refused(connect(`${head}.${body}.AAAA`))).data?.code).toBe("SESSION_EXPIRED");
  });

  it("a signed-in member joins their salon and gets its events; another salon does not", async () => {
    const a = await register(h);
    const b = await register(h);
    const sa = connect(a.token);
    const sb = connect(b.token);
    expect((await ready(sa)).tenantId).toBe(a.body.tenant.id);
    expect((await ready(sb)).tenantId).toBe(b.body.tenant.id);
    const got = once(sa, "tenant.updated");
    const leaked = arrives(sb, "tenant.updated");
    expect((await call(h, "PATCH", "/onboarding", { token: a.token, body: { step: "team" } })).status).toBe(200);
    expect(await got).toEqual({ step: "team" });
    expect(await leaked).toBe(false);
  });

  it("signing out ends that device's live connection", async () => {
    const o = await register(h);
    const s = connect(o.token);
    await ready(s);
    const ended = once(s, "session.ended");
    const gone = once(s, "disconnect");
    expect((await call(h, "POST", "/auth/logout", { cookie: o.cookie })).status).toBe(204);
    await ended;
    await gone;
    // The same token can't reconnect.
    expect((await refused(connect(o.token))).data?.code).toBe("SESSION_EXPIRED");
  });

  it("a removed member is told, leaves the salon's room, and can't rejoin it", async () => {
    const o = await register(h);
    const staff = await joinAs(h, o.token, "staff");
    const s = connect(staff.token);
    await ready(s);
    const members = (await call(h, "GET", "/members", { token: o.token })).body.data as { id: string; email: string }[];
    const told = once<{ tenantId: string }>(s, "membership.changed");
    expect((await call(h, "DELETE", `/members/${members.find((m) => m.email === staff.email)!.id}`, { token: o.token })).status).toBe(204);
    expect((await told).tenantId).toBe(o.body.tenant.id);
    const leaked = arrives(s, "tenant.updated");
    await call(h, "PATCH", "/onboarding", { token: o.token, body: { step: "team" } });
    expect(await leaked).toBe(false);
    expect((await refused(connect(staff.token))).data?.code).toBe("NO_ACCESS");
  });

  it("a user with no salon may connect (for their own events) but joins no salon room", async () => {
    const o = await register(h);
    await h.owner.query(`DELETE FROM memberships WHERE user_id = $1`, [o.body.user.id]);
    const fresh = await call(h, "POST", "/auth/refresh", { cookie: o.cookie });
    const s = connect(fresh.body.accessToken);
    expect((await ready(s)).tenantId).toBeNull();
  });
});
