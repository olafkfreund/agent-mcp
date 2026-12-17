type Span = { start: number; end: number; kind: string };

// A capture selects just the value when the surrounding syntax must be preserved.
const patterns: [string, RegExp][] = [
  ["github", /(?<!\w)(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_\w{22,255})/g],
  ["anthropic", /(?<!\w)sk-ant-[A-Za-z0-9_-]{20,255}/g],
  ["openai", /(?<!\w)sk-(?!ant-)(?:proj-[A-Za-z0-9_-]{20,255}|(?!proj-)[A-Za-z0-9_-]{20,255})/g],
  ["google", /(?<!\w)AIza[0-9A-Za-z_-]{35}/g],
  ["aws", /(?<!\w)(?:AKIA|ASIA)[0-9A-Z]{16}/g],
  ["slack", /(?<!\w)xox[abprs]-[A-Za-z0-9-]{10,255}/g],
  ["jwt", /(?<!\w)eyJ[A-Za-z0-9_-]{7,4093}\.eyJ[A-Za-z0-9_-]{7,4093}\.[A-Za-z0-9_-]{10,4096}/g],
  ["bearer", /(?<!\w)Bearer ([A-Za-z0-9+/=_.~-]{20,4096})/g],
  ["assignment", /(?<!\w)(?:api[-_]?key|token|secret|password|passwd|client[-_]?secret|access[-_]?key)["']?\s{0,255}[:=]\s{0,255}["']?([A-Za-z0-9+/=_.-]{16,4096})/gi],
];

export function maskSecrets(text: string): { text: string; kinds: string[] } {
  const spans: Span[] = [];
  // Resolve each BEGIN at its matching END or 16 KiB, even when blocks overlap.
  const pending = new Map<string, Span[]>();
  text.replace(/(?<!\w)-----(BEGIN|END) ([A-Z0-9 -]{0,64}PRIVATE KEY)-----/g,
    (match: string, marker: string, label: string, start: number) => {
      const blocks = pending.get(label);
      if (marker === "BEGIN") {
        const span = { start, end: Math.min(start + 16384, text.length), kind: "private_key" };
        spans.push(span);
        if (blocks) blocks.push(span);
        else pending.set(label, [span]);
      } else if (blocks) {
        for (const span of blocks) span.end = Math.min(span.end, start + match.length);
        pending.delete(label);
      }
      return match;
    });
  for (const [kind, pattern] of patterns) {
    text.replace(pattern, (match: string, first: number | string, offset: number) => {
      const end = (typeof first === "number" ? first : offset) + match.length;
      spans.push({ start: end - (typeof first === "number" ? match.length : first.length), end, kind });
      return match;
    });
  }
  if (!spans.length) return { text, kinds: [] };
  spans.sort((a, b) => a.start - b.start);
  const kinds = new Set<string>();
  let masked = "";
  let cursor = 0;
  for (let i = 0; i < spans.length;) {
    const start = spans[i].start;
    let end = start;
    const merged = new Set<string>();
    do {
      const span = spans[i++];
      end = Math.max(end, span.end);
      kinds.add(span.kind);
      merged.add(span.kind);
    } while (i < spans.length && spans[i].start <= end);
    masked += text.slice(cursor, start) + `[redacted:${[...merged].sort().join("+")}]`;
    cursor = end;
  }
  return { text: masked + text.slice(cursor), kinds: [...kinds].sort() };
}

export function maskEvent<T extends object>(event: T): T {
  const copy = { ...event };
  const pending: object[] = [copy];
  let changed = false;
  while (pending.length) {
    const container = pending.pop() as Record<string, unknown>;
    for (const [key, value] of Object.entries(container)) {
      if (typeof value === "string" && !(container === copy && key === "type")) {
        const masked = maskSecrets(value);
        if (masked.kinds.length) {
          container[key] = masked.text;
          changed = true;
        }
      } else if (value !== null && typeof value === "object") {
        const child = Array.isArray(value) ? [...value] : { ...value };
        container[key] = child;
        pending.push(child);
      }
    }
  }
  return changed ? copy : event;
}
