// Importing a salon's website into its knowledge base (Phase 18D): the page the owner gives and the pages of the same
// site it links to, then the pages those link to (depth 2), one request at a time, until MAX_PAGES pages, the text
// limits or the time limit. Every request goes through safeFetch (web-fetch.ts: the SSRF checks at every hop) and must
// be allowed by the site's robots.txt for our bot. "Same site" is the origin (scheme, host and port) of the first page
// once its own redirects are followed (so example.com → https://www.example.com is followed once, at the start);
// after that, a link or a redirect to any other origin is not followed.
import { htmlToText, plainText } from "./html-text";
import { ALLOW_ALL, DISALLOW_ALL, parseRobots, type RobotsRules } from "./robots";
import { BOT_NAME, DEFAULT_POLICY, safeFetch, WebFetchError, type WebPolicy } from "./web-fetch";

/** Pages imported at most (the first page included). */
export const MAX_PAGES = 20;
/** How far from the first page links are followed. */
export const MAX_DEPTH = 2;
/** The whole import ends after this long (pages fetched by then are kept). */
export const IMPORT_TIMEOUT_MS = 60_000;
/** The text kept of one page at most (characters); the rest of a very long page is dropped. */
export const PAGE_MAX_CHARS = 30_000;
/** The text of all of a website's pages together at most (characters). */
export const WEBSITE_MAX_CHARS = 150_000;
/** A page with fewer characters of text than this is left out (an empty or picture-only page). */
const PAGE_MIN_CHARS = 40;
/** Links to these are files, not pages: not fetched. */
const FILE_EXT =
  /\.(?:pdf|jpe?g|png|gif|webp|svg|ico|bmp|tiff?|mp[34]|m4a|mov|avi|webm|wav|ogg|zip|gz|rar|7z|exe|dmg|apk|docx?|xlsx?|pptx?|csv|css|js|json|xml|rss|woff2?|ttf|eot)$/i;

export interface ImportedPage {
  url: string;
  title: string;
  text: string;
}

export interface ImportResult {
  pages: ImportedPage[];
  /** The site's address once its redirects are followed. */
  siteUrl: string;
  /** Why fewer pages than linked were imported, if a limit was reached. */
  limited: "pages" | "chars" | "time" | null;
  /** Pages robots.txt didn't allow. */
  disallowed: number;
}

export interface ImportOptions {
  policy?: WebPolicy;
  maxPages?: number;
  timeoutMs?: number;
  now?: () => number;
}

/** robots.txt of an origin: missing (4xx) allows everything; one that can't be read (5xx, no answer) allows nothing. */
async function robotsFor(
  origin: string,
  policy: WebPolicy,
  deadline: number,
): Promise<RobotsRules> {
  try {
    // Its redirects are followed (RFC 9309 allows another host); each hop is checked like any other request.
    const r = await safeFetch(new URL("/robots.txt", origin), {
      policy,
      deadline,
      types: ["text/plain"],
    });
    return parseRobots(r.body.slice(0, 500_000), BOT_NAME);
  } catch (err) {
    if (
      err instanceof WebFetchError &&
      err.code === "HTTP" &&
      err.status &&
      err.status >= 400 &&
      err.status < 500
    )
      return ALLOW_ALL;
    // Served as HTML or another type (a site that answers every address with its home page): no rules there.
    if (err instanceof WebFetchError && err.code === "TYPE") return ALLOW_ALL;
    if (err instanceof WebFetchError && (err.code === "BLOCKED" || err.code === "TIMEOUT"))
      throw err;
    return DISALLOW_ALL;
  }
}

/** A link as an address to fetch, or null: off the site, not a page, or not http(s). */
function linkTarget(href: string, base: URL, origin: string): URL | null {
  if (!href || /^(?:mailto|tel|javascript|data|sms|whatsapp|ftp|file):/i.test(href)) return null;
  let u: URL;
  try {
    u = new URL(href, base);
  } catch {
    return null;
  }
  if (u.origin !== origin || (u.protocol !== "http:" && u.protocol !== "https:")) return null;
  if (FILE_EXT.test(u.pathname)) return null;
  u.hash = "";
  if (u.href.length > 2000) return null;
  return u;
}

const pathOf = (u: URL) => `${u.pathname}${u.search}`;
const keyOf = (u: URL) => u.href.replace(/\/$/, "");

/**
 * Imports the site at `start`. Throws WebFetchError when the first page can't be imported (refused, unreachable, not
 * a page, not allowed by robots.txt, no text); a later page that fails is skipped.
 */
export async function importWebsite(start: URL, opts: ImportOptions = {}): Promise<ImportResult> {
  const policy = opts.policy ?? DEFAULT_POLICY;
  const now = opts.now ?? Date.now;
  const deadline = now() + (opts.timeoutMs ?? IMPORT_TIMEOUT_MS);
  const maxPages = opts.maxPages ?? MAX_PAGES;

  // The first page: robots.txt of the address given, then the page (its redirects may move to another origin once).
  const firstRobots = await robotsFor(start.origin, policy, deadline);
  if (!firstRobots.allows(pathOf(start)))
    throw new WebFetchError(
      "BLOCKED",
      "The website's robots.txt doesn't allow this page to be imported",
    );
  const first = await safeFetch(start, { policy, deadline });
  const origin = first.url.origin;
  const robots = origin === start.origin ? firstRobots : await robotsFor(origin, policy, deadline);
  if (!robots.allows(pathOf(first.url)))
    throw new WebFetchError(
      "BLOCKED",
      "The website's robots.txt doesn't allow this page to be imported",
    );

  const pages: ImportedPage[] = [];
  const seen = new Set<string>([keyOf(start), keyOf(first.url)]);
  const queue: { url: URL; depth: number }[] = [];
  let chars = 0;
  let limited: ImportResult["limited"] = null;
  let disallowed = 0;

  const take = (url: URL, contentType: string, body: string, depth: number) => {
    const page = contentType.startsWith("text/html") ? htmlToText(body) : plainText(body);
    const text = page.text.slice(0, PAGE_MAX_CHARS);
    if (text.replace(/\s/g, "").length >= PAGE_MIN_CHARS && !pages.some((p) => p.text === text)) {
      const room = WEBSITE_MAX_CHARS - chars;
      if (room <= 0) {
        limited = "chars";
        return;
      }
      const kept = text.slice(0, room);
      if (kept.length < text.length) limited = "chars";
      pages.push({ url: url.href, title: page.title || url.pathname, text: kept });
      chars += kept.length;
    }
    if (depth >= MAX_DEPTH) return;
    for (const href of page.links) {
      const t = linkTarget(href, url, origin);
      if (!t || seen.has(keyOf(t))) continue;
      seen.add(keyOf(t));
      queue.push({ url: t, depth: depth + 1 });
    }
  };

  take(first.url, first.contentType, first.body, 0);
  if (!pages.length) throw new WebFetchError("TYPE", "No text found on this page of the website");

  while (queue.length) {
    if (pages.length >= maxPages) {
      limited = "pages";
      break;
    }
    if (limited === "chars") break;
    if (now() >= deadline) {
      limited = "time";
      break;
    }
    const { url, depth } = queue.shift()!;
    if (!robots.allows(pathOf(url))) {
      disallowed++;
      continue;
    }
    try {
      const r = await safeFetch(url, { policy, deadline, followTo: (n) => n.origin === origin });
      if (r.url.origin !== origin || (seen.has(keyOf(r.url)) && keyOf(r.url) !== keyOf(url)))
        continue;
      seen.add(keyOf(r.url));
      if (!robots.allows(pathOf(r.url))) {
        disallowed++;
        continue;
      }
      take(r.url, r.contentType, r.body, depth);
    } catch (err) {
      if (err instanceof WebFetchError && err.code === "TIMEOUT" && now() >= deadline) {
        limited = "time";
        break;
      }
      // Any other failure (refused, gone, not a page, too big): that page is skipped.
    }
  }
  return { pages, siteUrl: first.url.href, limited, disallowed };
}
