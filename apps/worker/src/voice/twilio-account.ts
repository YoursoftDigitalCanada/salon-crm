// Whose Twilio account places a call (Phase 18A). A salon may connect its own Twilio account for calls (the API's
// Settings → Channels → Phone calls: channel_accounts, channel `voice`, encrypted with ENCRYPTION_KEY) and add numbers
// from it (phone_numbers.own_account). A call from one of those numbers is placed, and read back, with the salon's
// keys; a call from any other number with the platform's (TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN), as before.
import { type PrismaClient, withTenant } from "@salon/db";
import { decrypt } from "@salon/server-kit";

export interface TwilioKeys {
  accountSid: string;
  authToken: string;
}

/** Why a call can't be placed: no account for its number. Today's words for the platform's. */
export const NO_PLATFORM_TWILIO = "Twilio isn't set up for calls (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN)";
export const NO_SALON_TWILIO = "The salon's Twilio account for calls isn't connected or can't be read";

/**
 * The keys for a number's calls, read once per run per salon: `ownAccount` the salon's own (null when it isn't
 * connected, or ENCRYPTION_KEY is missing or another one), else the platform's (null when not set).
 */
export function twilioKeysFor(d: { prisma: PrismaClient; env: { TWILIO_ACCOUNT_SID?: string; TWILIO_AUTH_TOKEN?: string; ENCRYPTION_KEY?: string }; log?: (m: string) => void }) {
  const salons = new Map<string, Promise<TwilioKeys | null>>();
  const platform: TwilioKeys | null = d.env.TWILIO_ACCOUNT_SID && d.env.TWILIO_AUTH_TOKEN ? { accountSid: d.env.TWILIO_ACCOUNT_SID, authToken: d.env.TWILIO_AUTH_TOKEN } : null;
  const read = async (tenantId: string): Promise<TwilioKeys | null> => {
    const row = await withTenant(d.prisma, tenantId, (tx) => tx.channelAccount.findFirst({ where: { tenantId, channel: "voice", status: "connected", deletedAt: null }, select: { configEnc: true } }));
    if (!row?.configEnc) return null;
    if (!d.env.ENCRYPTION_KEY) {
      d.log?.(`voice.dial ${tenantId}: the salon's Twilio account can't be read (ENCRYPTION_KEY is not set)`);
      return null;
    }
    try {
      const cfg = JSON.parse(decrypt(d.env.ENCRYPTION_KEY, row.configEnc)) as { accountSid?: unknown; authToken?: unknown };
      return typeof cfg.accountSid === "string" && typeof cfg.authToken === "string" && cfg.accountSid && cfg.authToken ? { accountSid: cfg.accountSid, authToken: cfg.authToken } : null;
    } catch {
      // Never the value: only that it couldn't be opened.
      d.log?.(`voice.dial ${tenantId}: the salon's Twilio account can't be read (ENCRYPTION_KEY changed?)`);
      return null;
    }
  };
  return async (tenantId: string, ownAccount: boolean): Promise<TwilioKeys | null> => {
    if (!ownAccount) return platform;
    let p = salons.get(tenantId);
    if (!p) salons.set(tenantId, (p = read(tenantId)));
    return p;
  };
}
