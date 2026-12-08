// Meta's Resumable Upload API, read 2026-12-08 (developers.facebook.com/docs/graph-api/guides/upload; PLAN.md review
// log #58). A template with a media header (our receipt template's PDF) needs an example file when it is created, as an
// upload handle: (1) POST /{app-id}/uploads?file_name&file_length&file_type&access_token gives "upload:<session>";
// (2) POST /upload:<session> with `Authorization: OAuth <token>`, `file_offset: 0` and the bytes gives { h: handle }.
// The guide shows a user access token; for a salon connected through Embedded Signup we hold its business token.
import { call, ChannelError } from "@salon/channels";
import { GRAPH_BASE, GRAPH_VERSION, graphError } from "./cloud";

/** A fetch that can send bytes (the upload's body); the global fetch is one. */
export type MediaFetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** The types the upload accepts (pdf, jpeg, jpg, png, mp4). */
export const WA_UPLOAD_TYPES = ["application/pdf", "image/jpeg", "image/jpg", "image/png", "video/mp4"] as const;

/** Uploads a file to the platform's Meta app and returns its handle, for a template's header example. */
export async function waUploadHandle(
  fetchImpl: MediaFetch,
  appId: string,
  token: string,
  file: { name: string; type: (typeof WA_UPLOAD_TYPES)[number]; bytes: Uint8Array },
  base = GRAPH_BASE,
): Promise<string> {
  const q = new URLSearchParams({ file_name: file.name, file_length: String(file.bytes.length), file_type: file.type, access_token: token });
  const start = await call(fetchImpl as never, "WhatsApp", `${base}/${GRAPH_VERSION}/${encodeURIComponent(appId)}/uploads?${q}`, { method: "POST" });
  const session = (start.json as { id?: unknown } | null)?.id;
  if (start.status >= 400 || typeof session !== "string" || !session.startsWith("upload:")) throw graphError(start.status, start.json);
  const up = await call(fetchImpl as never, "WhatsApp", `${base}/${GRAPH_VERSION}/${session}`, {
    method: "POST",
    headers: { authorization: `OAuth ${token}`, file_offset: "0" },
    body: file.bytes as never,
  });
  const h = (up.json as { h?: unknown } | null)?.h;
  if (up.status >= 400 || typeof h !== "string" || !h) throw graphError(up.status, up.json);
  return h;
}

// Meta's media reference, read 2026-12-08 (developers.facebook.com/docs/whatsapp/cloud-api/reference/media; PLAN.md
// review log #63): a media id from the webhook (a voice note) is turned into a URL with GET /{media-id}, optionally
// with ?phone_number_id= (then only media of that number), which answers { url, mime_type, sha256, file_size, id };
// the URL is fetched with the same `Authorization: Bearer <token>` (without it the download fails) and expires after
// 5 minutes. Every media type is at most 16 MB.

/** A fetch that can read bytes (the download); the global fetch is one. */
export type BytesFetch = (url: string, init: { method: "GET"; headers: Record<string, string> }) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer>; text(): Promise<string> }>;

/** Meta's largest media file (16 MB). */
export const WA_MEDIA_MAX_BYTES = 16 * 1024 * 1024;

/** Downloads a media file a client sent (by its webhook media id): its bytes and type. */
export async function waDownloadMedia(
  fetchImpl: BytesFetch,
  token: string,
  mediaId: string,
  opts: { phoneNumberId?: string; maxBytes?: number; base?: string } = {},
): Promise<{ bytes: Uint8Array; mimeType: string }> {
  const max = opts.maxBytes ?? WA_MEDIA_MAX_BYTES;
  const q = opts.phoneNumberId ? `?phone_number_id=${encodeURIComponent(opts.phoneNumberId)}` : "";
  const meta = await fetchImpl(`${opts.base ?? GRAPH_BASE}/${GRAPH_VERSION}/${encodeURIComponent(mediaId)}${q}`, { method: "GET", headers: { authorization: `Bearer ${token}` } });
  const text = await meta.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Not JSON: Meta's error answer is, so this is an outage.
  }
  const m = (json ?? {}) as { url?: unknown; mime_type?: unknown; file_size?: unknown };
  if (!meta.ok || typeof m.url !== "string" || !m.url) throw graphError(meta.status, json);
  if (Number(m.file_size) > max) throw new ChannelError(`The file is larger than ${Math.round(max / 1048576)} MB (WhatsApp)`, false);
  const file = await fetchImpl(m.url, { method: "GET", headers: { authorization: `Bearer ${token}` } });
  if (!file.ok) throw graphError(file.status, null);
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length > max) throw new ChannelError(`The file is larger than ${Math.round(max / 1048576)} MB (WhatsApp)`, false);
  return { bytes, mimeType: typeof m.mime_type === "string" ? m.mime_type : "application/octet-stream" };
}
