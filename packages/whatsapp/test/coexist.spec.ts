import type { Fetch } from "@salon/channels";
import { waParseWebhook, waSyncAppData } from "../src";

const wrap = (field: string, value: unknown, id = "102290129340398") => ({ object: "whatsapp_business_account", entry: [{ id, changes: [{ field, value }] }] });
const meta = { display_phone_number: "15550783881", phone_number_id: "106540352242922" };

describe("WhatsApp coexistence (review log #73)", () => {
  it("asks Meta once for the app's contacts or history and keeps its request id", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const f: Fetch = async (url, init) => {
      calls.push({ url, body: JSON.parse(String(init?.body)) });
      return { ok: true, status: 200, text: async () => JSON.stringify({ messaging_product: "whatsapp", request_id: "req-1" }) };
    };
    expect(await waSyncAppData(f, "tok", "555", "smb_app_state_sync", "https://g.test")).toBe("req-1");
    expect(await waSyncAppData(f, "tok", "555", "history", "https://g.test")).toBe("req-1");
    expect(calls).toEqual([
      { url: "https://g.test/v25.0/555/smb_app_data", body: { messaging_product: "whatsapp", sync_type: "smb_app_state_sync" } },
      { url: "https://g.test/v25.0/555/smb_app_data", body: { messaging_product: "whatsapp", sync_type: "history" } },
    ]);
    const bad: Fetch = async () => ({ ok: true, status: 200, text: async () => "{}" });
    await expect(waSyncAppData(bad, "tok", "555", "history", "https://g.test")).rejects.toThrow();
  });

  it("reads what the business sent from the app, edits and deletions", () => {
    const out = waParseWebhook(
      wrap("smb_message_echoes", {
        messaging_product: "whatsapp",
        metadata: meta,
        contacts: [{ wa_id: "16505551234", user_id: "US.1" }],
        message_echoes: [
          { from: "15550783881", to: "16505551234", to_user_id: "US.1", id: "wamid.e1", timestamp: "1739321024", type: "text", text: { body: "See you at 4!" } },
          { from: "15550783881", to_user_id: "US.2", id: "wamid.e2", timestamp: "1739321025", type: "image", image: { id: "m1", caption: "Your new look" } },
          { from: "15550783881", to: "16505551234", id: "wamid.e3", timestamp: "1739321026", type: "revoke", revoke: { original_message_id: "wamid.e1" } },
          { from: "15550783881", to: "16505551234", id: "wamid.e4", timestamp: "1739321027", type: "edit", edit: { original_message_id: "wamid.e1", message: { type: "text", text: { body: "See you at 5!" } } } },
          { type: "text" },
        ],
      }),
    );
    expect(out).toEqual([
      { kind: "echo", phoneNumberId: "106540352242922", id: "wamid.e1", to: "+16505551234", toUserId: "US.1", at: new Date(1739321024000), type: "text", text: "See you at 4!", original: null },
      { kind: "echo", phoneNumberId: "106540352242922", id: "wamid.e2", to: null, toUserId: "US.2", at: new Date(1739321025000), type: "image", text: "Your new look", original: null },
      { kind: "echo", phoneNumberId: "106540352242922", id: "wamid.e3", to: "+16505551234", toUserId: null, at: new Date(1739321026000), type: "revoke", text: null, original: "wamid.e1" },
      { kind: "echo", phoneNumberId: "106540352242922", id: "wamid.e4", to: "+16505551234", toUserId: null, at: new Date(1739321027000), type: "edit", text: "See you at 5!", original: "wamid.e1" },
    ]);
  });

  it("reads history chunks, who wrote each message, and a declined history", () => {
    const out = waParseWebhook(
      wrap("history", {
        messaging_product: "whatsapp",
        metadata: meta,
        history: [
          {
            metadata: { phase: 0, chunk_order: 1, progress: 55 },
            threads: [
              {
                id: "16505551234",
                context: { wa_id: "16505551234", user_id: "US.1" },
                messages: [
                  { from: "16505551234", from_user_id: "US.1", id: "wamid.h1", timestamp: "1739230955", type: "text", text: { body: "Can I come at 4?" }, history_context: { status: "READ" } },
                  { from: "15550783881", id: "wamid.h2", timestamp: "1739230960", type: "text", text: { body: "Yes!" }, history_context: { status: "DELIVERED" } },
                  { from: "15550783881", id: "wamid.h3", timestamp: "1739230970", type: "media_placeholder", history_context: { status: "SENT" } },
                ],
              },
            ],
          },
        ],
      }),
    );
    expect(out).toEqual([
      {
        kind: "history",
        phoneNumberId: "106540352242922",
        progress: 55,
        declined: false,
        threads: [
          {
            wa: "+16505551234",
            userId: "US.1",
            messages: [
              { id: "wamid.h1", fromBusiness: false, at: new Date(1739230955000), type: "text", text: "Can I come at 4?", status: "READ" },
              { id: "wamid.h2", fromBusiness: true, at: new Date(1739230960000), type: "text", text: "Yes!", status: "DELIVERED" },
              { id: "wamid.h3", fromBusiness: true, at: new Date(1739230970000), type: "media_placeholder", text: null, status: "SENT" },
            ],
          },
        ],
      },
    ]);
    const declined = waParseWebhook(wrap("history", { messaging_product: "whatsapp", metadata: meta, history: [{ errors: [{ code: 2593109, title: "History sync is turned off by the business from the WhatsApp Business App" }] }] }));
    expect(declined).toEqual([{ kind: "history", phoneNumberId: "106540352242922", progress: null, declined: true, threads: [] }]);
  });

  it("reads contacts from the app and the business disconnecting", () => {
    const out = waParseWebhook(
      wrap("smb_app_state_sync", {
        messaging_product: "whatsapp",
        metadata: meta,
        state_sync: [
          { type: "contact", contact: { full_name: "Pablo Morales", first_name: "Pablo", phone_number: "16505551234", user_id: "US.1" }, action: "add", metadata: { timestamp: "1739321024" } },
          { type: "contact", contact: { phone_number: "16505550000", user_id: "US.2" }, action: "remove", metadata: { timestamp: "1739321025" } },
          { type: "label", action: "add" },
        ],
      }),
    );
    expect(out).toEqual([
      {
        kind: "contacts",
        phoneNumberId: "106540352242922",
        contacts: [
          { action: "add", phone: "+16505551234", userId: "US.1", name: "Pablo Morales", firstName: "Pablo", at: new Date(1739321024000) },
          { action: "remove", phone: "+16505550000", userId: "US.2", name: null, firstName: null, at: new Date(1739321025000) },
        ],
      },
    ]);
    expect(waParseWebhook(wrap("account_update", { phone_number: "15550783881", event: "PARTNER_REMOVED", disconnection_info: { reason: "ACCOUNT_DISCONNECTED", initiated_by: "BUSINESS" } }))).toEqual([
      { kind: "account", wabaId: "102290129340398", event: "PARTNER_REMOVED", reason: "ACCOUNT_DISCONNECTED" },
    ]);
  });
});
