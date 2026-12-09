// A web page's readable text, title and links, for the website import (Phase 18D). A small tag scanner, not a browser:
// nothing on the page is run or loaded. Left out with everything inside them: scripts, styles, templates, SVG, frames,
// forms, and the page's furniture (nav, header, footer, aside, and elements whose role is navigation, banner or
// contentinfo), plus anything marked hidden (the hidden attribute, aria-hidden="true"). Block elements (paragraphs,
// headings, list items, table cells, line breaks) become line ends; entities are decoded. Links are the <a href>s of the
// whole page (navigation included: that is where a site lists its pages).

/** Content that isn't HTML (read up to the end tag, never shown). */
const RAW = new Set(["script", "style", "textarea", "xmp", "noscript"]);
const SKIP = new Set([
  "template",
  "svg",
  "math",
  "iframe",
  "object",
  "embed",
  "canvas",
  "form",
  "select",
  "button",
  "nav",
  "header",
  "footer",
  "aside",
]);
const SKIP_ROLES = new Set([
  "navigation",
  "banner",
  "contentinfo",
  "search",
  "menu",
  "menubar",
  "dialog",
]);
const BLOCK = new Set([
  "p",
  "div",
  "section",
  "article",
  "main",
  "li",
  "ul",
  "ol",
  "dl",
  "dt",
  "dd",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "tr",
  "table",
  "blockquote",
  "pre",
  "address",
  "figcaption",
  "br",
  "hr",
  "td",
  "th",
  "summary",
  "details",
]);
const VOID = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
  copy: "©",
  reg: "®",
  trade: "™",
  euro: "€",
  pound: "£",
  yen: "¥",
  rupee: "₹",
  middot: "·",
  bull: "•",
  eacute: "é",
  egrave: "è",
  agrave: "à",
  ccedil: "ç",
  ntilde: "ñ",
  uuml: "ü",
  ouml: "ö",
  auml: "ä",
  times: "×",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);?/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff)
        ? String.fromCodePoint(n)
        : "";
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(tag);
  if (m) return decodeEntities(m[1] ?? m[2] ?? m[3] ?? "");
  return new RegExp(`\\s${name}(?=[\\s/>]|$)`, "i").test(tag) ? "" : null;
}

export interface PageText {
  title: string;
  text: string;
  links: string[];
}

/** Reads an HTML page. Plain text pages are given as they are (see `plainText`). */
export function htmlToText(html: string): PageText {
  let title = "";
  const out: string[] = [];
  const links: string[] = [];
  /** The element being skipped (its name) and how deep in it we are. */
  let skipping: string | null = null;
  let depth = 0;
  let inTitle = false;
  // Every alternative scans forward to a fixed character without backtracking into the next token (a tag stops at the
  // next < or >), so a page made to be slow to read is read in linear time.
  const re =
    /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<![^<>]*>?|<\?[^<>]*>?|<\/?([a-zA-Z][a-zA-Z0-9:-]*)([^<>]*)>|([^<]+|<)/g;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const [whole, rawName, rest, text] = m;
    if (text !== undefined) {
      if (skipping) continue;
      if (inTitle) title += text;
      else out.push(decodeEntities(text).replace(/\s+/g, " "));
      continue;
    }
    if (!rawName) continue; // comments, doctype, processing instructions
    const name = rawName.toLowerCase();
    const closing = whole.startsWith("</");
    const tag = rest ?? "";
    // Raw text elements: their content is not HTML; jump to their end tag.
    if (!closing && RAW.has(name)) {
      const end = new RegExp(`</${name}\\s*>`, "ig");
      end.lastIndex = re.lastIndex;
      const found = end.exec(html);
      re.lastIndex = found ? end.lastIndex : html.length;
      continue;
    }
    if (skipping) {
      // Navigation's links are still the site's pages: kept, though its words are not.
      if (!closing && name === "a") {
        const href = attr(tag, "href");
        if (href) links.push(href.trim());
      }
      if (name === skipping && !VOID.has(name))
        depth += closing ? -1 : tag.trim().endsWith("/") ? 0 : 1;
      if (depth <= 0) skipping = null;
      continue;
    }
    if (name === "title") {
      inTitle = !closing && !title;
      continue;
    }
    if (!closing) {
      const role = (attr(tag, "role") ?? "").toLowerCase();
      const hidden =
        attr(tag, "hidden") !== null || (attr(tag, "aria-hidden") ?? "").toLowerCase() === "true";
      if (name === "a") {
        const href = attr(tag, "href");
        if (href) links.push(href.trim());
      }
      if (
        (SKIP.has(name) || SKIP_ROLES.has(role) || hidden) &&
        !VOID.has(name) &&
        !tag.trim().endsWith("/")
      ) {
        skipping = name;
        depth = 1;
        continue;
      }
      if (name === "img") {
        const alt = attr(tag, "alt");
        if (alt?.trim()) out.push(` ${alt.trim()} `);
      }
    }
    if (BLOCK.has(name)) out.push("\n");
  }
  const text = out
    .join("")
    .split("\n")
    .map((l) => l.replace(/[ \t\u00a0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title: decodeEntities(title).replace(/\s+/g, " ").trim().slice(0, 300), text, links };
}

/** A text/plain page: its text as it is, no links followed. */
export function plainText(body: string): PageText {
  return {
    title: "",
    text: body
      .replace(/\r\n?/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    links: [],
  };
}
