// robots.txt for the website import (Phase 18D), after RFC 9309 (the Robots Exclusion Protocol): the group whose
// user-agent line names our bot (BOT_NAME, matched case-insensitively as a product token) applies, else the `*` group;
// within it the longest matching Allow or Disallow path wins (Allow on a tie); `*` matches any characters and a final
// `$` anchors the end. An empty Disallow allows everything. Sitemaps and crawl-delay are ignored (we fetch at most a
// few pages, one at a time).

export interface RobotsRules {
  allows(pathAndQuery: string): boolean;
}

interface Rule {
  allow: boolean;
  pattern: string;
}

export const ALLOW_ALL: RobotsRules = { allows: () => true };
export const DISALLOW_ALL: RobotsRules = { allows: () => false };

function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const re = new RegExp(
    `^${body
      .split("*")
      .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}${anchored ? "$" : ""}`,
  );
  return re.test(path);
}

/** Percent-encodes what a path may carry unencoded, so "/caf%C3%A9" and "/café" compare the same. */
function normalizePath(p: string): string {
  try {
    return encodeURI(decodeURI(p));
  } catch {
    return p;
  }
}

export function parseRobots(text: string, botName: string): RobotsRules {
  const groups: { agents: string[]; rules: Rule[] }[] = [];
  let current: { agents: string[]; rules: Rule[] } | null = null;
  let lastWasAgent = false;
  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const value = m[2]!.trim();
    if (key === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (key === "allow" || key === "disallow") {
      if (key === "disallow" && value === "") continue;
      current.rules.push({ allow: key === "allow", pattern: normalizePath(value) });
    }
  }
  const name = botName.toLowerCase();
  const own = groups.filter((g) => g.agents.some((a) => a !== "*" && name.startsWith(a)));
  const chosen = own.length ? own : groups.filter((g) => g.agents.includes("*"));
  const rules = chosen.flatMap((g) => g.rules);
  if (!rules.length) return ALLOW_ALL;
  return {
    allows(pathAndQuery: string) {
      const path = normalizePath(pathAndQuery || "/");
      let best: Rule | null = null;
      for (const r of rules) {
        if (!r.pattern || !matches(r.pattern, path)) continue;
        if (
          !best ||
          r.pattern.length > best.pattern.length ||
          (r.pattern.length === best.pattern.length && r.allow)
        )
          best = r;
      }
      return !best || best.allow;
    },
  };
}
