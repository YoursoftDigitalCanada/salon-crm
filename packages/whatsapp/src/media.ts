// Meta's Resumable Upload API, read 2026-12-08 (developers.facebook.com/docs/graph-api/guides/upload; PLAN.md review
// log #58). A template with a media header (our receipt template's PDF) needs an example file when it is created, as an
// upload handle: (1) POST /{app-id}/uploads?file_name&file_length&file_type&access_token gives "upload:<session>";
// (2) POST /upload:<session> with `Authorization: OAuth <token>`, `file_offset: 0` and the bytes gives { h: handle }.
// The guide shows a user access token; for a salon connected through Embedded Signup we hold its business token.
import { call } from "@salon/channels";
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
