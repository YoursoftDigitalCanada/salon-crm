// Whose Twilio account a call is on (Phase 18A). A salon may connect its own Twilio account for calls (the API's
// Settings → Channels → Phone calls: channel_accounts, channel `voice`, its keys encrypted with ENCRYPTION_KEY) and add
// its own numbers from it (phone_numbers.own_account). A number of the salon's own account has its webhooks signed with
// the salon's Auth Token, and its calls are put through (transfers) with the salon's keys; every other number is on
// the platform's account (TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN), as before. The salon's keys are read here, inside
// the salon (RLS), and kept for a short while (as the numbers' routing is): the API runs elsewhere, so a change of keys
// is seen when the entry expires, or at once when a signature fails with the kept token (read again, at most once
// every few seconds per salon).
import { type PrismaClient, withTenant } from "@salon/db";
import { decrypt } from "@salon/server-kit";

export interface TwilioCreds {
  accountSid: string;
  authToken: string;
}

export interface TwilioAccountsDeps {
  prisma: PrismaClient;
  /** ENCRYPTION_KEY (the API's). Without it a salon's own account can't be read: its numbers' webhooks are refused. */
  encryptionKey?: string;
  /** The platform's account (env). The token alone checks signatures; transfers need the SID too. */
  platform: { accountSid: string; authToken: string };
  /** How long a salon's keys are kept (default 30 s, as the routing cache). */
  ttlMs?: number;
  /** A failed signature reads the salon's keys again at most this often (default 5 s). */
  refreshEveryMs?: number;
  log?: (msg: string) => void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class TwilioAccounts {
  private readonly cache = new Map<string, { creds: TwilioCreds | null; at: number }>();

  constructor(private readonly d: TwilioAccountsDeps) {}

  /** The platform's Auth Token ("" when not set). */
  get platformToken(): string {
    return this.d.platform.authToken;
  }

  /** The platform's account, when both its SID and token are set. */
  get platform(): TwilioCreds | null {
    return this.d.platform.accountSid && this.d.platform.authToken ? { ...this.d.platform } : null;
  }

  /**
   * The salon's own account for calls, or null (none connected, or its keys can't be read). `refresh`: read again
   * unless it was read in the last few seconds (a signature failed with the kept token).
   */
  async salon(tenantId: string, opts: { refresh?: boolean } = {}): Promise<TwilioCreds | null> {
    if (!UUID.test(tenantId)) return null;
    const now = Date.now();
    const hit = this.cache.get(tenantId);
    if (hit && (opts.refresh ? now - hit.at < (this.d.refreshEveryMs ?? 5_000) : now - hit.at < (this.d.ttlMs ?? 30_000))) return hit.creds;
    const creds = await this.read(tenantId);
    this.cache.set(tenantId, { creds, at: now });
    if (this.cache.size > 10_000) this.cache.delete(this.cache.keys().next().value!);
    return creds;
  }

  /** Forget a salon's kept keys. */
  invalidate(tenantId?: string): void {
    if (tenantId) this.cache.delete(tenantId);
    else this.cache.clear();
  }

  /** The account a number is on: the salon's own (ownAccount) or the platform's. Null when that account isn't there. */
  async forNumber(tenantId: string, ownAccount: boolean): Promise<TwilioCreds | null> {
    return ownAccount ? this.salon(tenantId) : this.platform;
  }

  private async read(tenantId: string): Promise<TwilioCreds | null> {
    const row = await withTenant(this.d.prisma, tenantId, (tx) =>
      tx.channelAccount.findFirst({ where: { tenantId, channel: "voice", status: "connected", deletedAt: null }, select: { configEnc: true } }),
    );
    if (!row?.configEnc) return null;
    if (!this.d.encryptionKey) {
      this.d.log?.(`twilio account of ${tenantId} can't be read: ENCRYPTION_KEY is not set`);
      return null;
    }
    try {
      const cfg = JSON.parse(decrypt(this.d.encryptionKey, row.configEnc)) as { accountSid?: unknown; authToken?: unknown };
      return typeof cfg.accountSid === "string" && typeof cfg.authToken === "string" && cfg.accountSid && cfg.authToken ? { accountSid: cfg.accountSid, authToken: cfg.authToken } : null;
    } catch {
      // Never the value: only that it couldn't be opened (another ENCRYPTION_KEY?).
      this.d.log?.(`twilio account of ${tenantId} can't be read (ENCRYPTION_KEY changed?)`);
      return null;
    }
  }
}
