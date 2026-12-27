type Span = {
  from: number; start: number; end: number; kind: string;
  /** The marker that closes a private key. */
  closing?: string;
};

// The start of an assignment up to its separator. `\w` is enough for the name: after a "-" a new word starts anyway.
const label = String.raw`(?<!\w)\w{0,64}(?:api[-_]?key|token|secret|password|passwd|client[-_]?secret|access[-_]?key)["']?\s{0,255}`;
const separator = String.raw`[:=]\s{0,255}["']?`;

// A capture selects just the value when the surrounding syntax must be preserved.
const patterns: [string, RegExp][] = [
  ["github", /(?<!\w)(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_\w{22,255})/g],
  ["anthropic", /(?<!\w)sk-ant-[A-Za-z0-9_-]{20,255}/g],
  ["openai", /(?<!\w)sk-(?!ant-)(?:proj-[A-Za-z0-9_-]{20,255}|(?!proj-)[A-Za-z0-9_-]{20,255})/g],
  ["google", /(?<!\w)AIza[0-9A-Za-z_-]{35}/g],
  ["aws", /(?<!\w)(?:AKIA|ASIA)[0-9A-Z]{16}/g],
  ["slack", /(?<!\w)xox[abprs]-[A-Za-z0-9-]{10,255}/g],
  // Starts once per run of token characters: trying each "eyJ" in a long run would take quadratic time.
  ["jwt", /(?<![\w-])(?:[\w-]{0,512}-)?(eyJ[A-Za-z0-9_-]{7,4093}\.eyJ[A-Za-z0-9_-]{7,4093}\.[A-Za-z0-9_-]{10,4096})/g],
  ["bearer", /(?<!\w)Bearer {1,16}([A-Za-z0-9+/=_.~-]{20,4096})/g],
  ["age", /(?<!\w)AGE-SECRET-KEY-(?:PQ-)?1[0-9A-Z]{58,255}/g],
  ["basic", /(?<!\w)Authorization["']?[ \t]{0,16}[:=][ \t]{0,16}["']?Basic {1,16}([A-Za-z0-9+/=]{8,4096})/gi],
  // A capture must end where the match ends, so the "@" is only looked at. A port before a delimiter is not a password.
  ["url_password", /:\/\/[^\s/:@"'<>?#\\]{0,255}:(?!\d{1,5}['<>?#,])([^\s/@"]{8,255})(?=@)/g],
  ["gitlab", /(?<!\w)glpat-[A-Za-z0-9_.-]{20,255}/g],
  ["npm", /(?<!\w)npm_[A-Za-z0-9]{36}/g],
  ["huggingface", /(?<!\w)hf_[A-Za-z0-9]{30,255}/g],
  ["stripe", /(?<!\w)[sr]k_live_[A-Za-z0-9]{16,255}/g],
  ["onepassword", /(?<!\w)ops_eyJ[A-Za-z0-9+/=_-]{20,4096}/g],
  ["google_oauth", /(?<!\w)ya29\.[A-Za-z0-9_.-]{20,2048}/g],
  ["assignment", new RegExp(`${label}${separator}([A-Za-z0-9+/=_.-]{16,4096})`, "gi")],
];

const pemMarker = /(?<!\w)-----(BEGIN|END) ([A-Z0-9 -]{0,64}PRIVATE KEY(?: BLOCK)?)-----/g;
const PEM_MAX = 16 * 1024;

/** The matches from an index on; the lookbehinds still see the text before it. */
function matches(text: string, pattern: RegExp, index: number) {
  pattern.lastIndex = index;
  return text.matchAll(pattern);
}

/** Every secret from an index on. `covered` holds the ends of secrets that began before it, by kind. */
function findSecrets(text: string, index = 0, covered = new Map<string, number>()): Span[] {
  const spans = [...covered].map(([kind, end]): Span => ({ from: index, start: index, end, kind }));
  // Resolve each BEGIN at its matching END or 16 KiB, even when blocks overlap.
  const pending = new Map<string, Span[]>();
  for (const { index: start, 0: match, 1: marker, 2: name } of matches(text, pemMarker, index)) {
    const blocks = pending.get(name);
    if (marker === "BEGIN") {
      const span = { from: start, start, end: start + PEM_MAX, kind: "private_key", closing: match.replace("BEGIN", "END") };
      spans.push(span);
      if (blocks) blocks.push(span);
      else pending.set(name, [span]);
    } else if (blocks) {
      for (const span of blocks) span.end = Math.min(span.end, start + match.length);
      pending.delete(name);
    }
  }
  for (const [kind, pattern] of patterns) {
    for (const { index: from, 0: match, 1: value = match } of matches(text, pattern, Math.max(index, covered.get(kind) ?? 0))) {
      const end = from + match.length;
      spans.push({ from, start: end - value.length, end, kind });
    }
  }
  return spans;
}

/** Masks text[index, to). Secrets that reach `to` are returned in `covered`, and their marker is left to the next part. */
function mask(text: string, spans: Span[], index = 0, to = Infinity) {
  spans = spans.filter((span) => span.start < to).sort((a, b) => a.start - b.start);
  const kinds = new Set<string>();
  const covered = new Map<string, number>();
  let masked = "";
  let cursor = index;
  for (let i = 0; i < spans.length;) {
    const start = spans[i].start;
    let end = start;
    const merged = new Map<string, number>();
    do {
      const span = spans[i++];
      end = Math.max(end, span.end);
      kinds.add(span.kind);
      merged.set(span.kind, Math.max(merged.get(span.kind) ?? 0, span.end));
    } while (i < spans.length && spans[i].start <= end);
    masked += text.slice(cursor, start);
    cursor = end;
    if (end < to) masked += `[redacted:${[...merged.keys()].sort().join("+")}]`;
    else for (const [kind, last] of merged) covered.set(kind, last);
  }
  return { text: masked + text.slice(cursor, Math.max(cursor, to)), kinds: [...kinds].sort(), covered };
}

export function maskSecrets(text: string): { text: string; kinds: string[] } {
  const { text: masked, kinds } = mask(text, findSecrets(text));
  return { text: masked, kinds };
}

// An assignment that more text could still complete or extend. It is shorter than WAITING_MAX.
const waiting = new RegExp(`${label}(?:${separator}[A-Za-z0-9+/=_.-]{0,4096})?$`, "i");
const WAITING_MAX = 5000;
/** Without a line break to release at, text is released once more than HELD_MAX is held. */
const HELD_MAX = 32 * 1024;
/** What is then kept back: no secret is longer, with the text after a key's END marker that can still change its label. */
const HELD_TAIL = PEM_MAX + 128;

/** Masks text that arrives in pieces: the released parts together are maskSecrets() of the whole text. */
export class StreamMask {
  /** Not released yet, after one released character that the patterns look back at. */
  held = "";
  private index = 0;
  private covered = new Map<string, number>();
  /** The key block that nothing can be released before the end of, so that it is not searched again for each of its lines. */
  private block?: { closing: string; end: number; searched: number };
  /** The length held after the last release. A long rest is searched again only once it has grown by a sixteenth. */
  private rest = 0;

  /** Adds a piece and returns what can be released, masked. */
  feed(piece: string): string {
    this.held += piece;
    const full = this.held.length > HELD_MAX;
    if (!full && !piece.includes("\n")) return "";
    const { held, index, block } = this;
    if (!full && block && held.length < block.end && !held.includes(block.closing, block.searched)) {
      block.searched = held.length - block.closing.length;
      return "";
    }
    if (!full && !block && held.length - this.rest < this.rest / 16) return "";
    this.rest = 0;
    this.block = undefined;
    const spans = findSecrets(held, index, this.covered);
    let to = full ? held.length - HELD_TAIL : 0;
    // Half a marker could be read as another one.
    for (const { index: from, 0: marker } of matches(held, pemMarker, index)) if (from < to && to < from + marker.length) to = from;
    const line = held.lastIndexOf("\n") + 1;
    if (line > Math.max(index, to)) {
      const tail = Math.max(0, held.length - WAITING_MAX);
      const label = held.slice(tail).search(waiting);
      let open = label < 0 ? held.length : tail + label;
      for (const { start, end } of spans) if (end > line) open = Math.min(open, start);
      to = Math.max(to, held.lastIndexOf("\n", open - 1) + 1);
    }
    // A label stays with its value. From the last to the first, since moving back can reach an earlier label.
    for (const { from, start } of spans.sort((a, b) => b.from - a.from)) if (from < to && to <= start) to = from;
    if (to <= index) {
      const open = spans.findLast(({ closing, end }) => closing && end > held.length);
      // The room after the end keeps a row of unclosed blocks from being searched again for each of them.
      if (open) this.block = { closing: open.closing!, end: open.end + PEM_MAX / 4, searched: held.length - open.closing!.length };
      return "";
    }
    const { text, covered } = mask(held, spans, index, to);
    this.held = held.slice(to - 1);
    this.rest = this.held.length;
    this.index = 1;
    this.covered = new Map([...covered].map(([kind, end]) => [kind, end - to + 1]));
    return text;
  }

  /** Ends the text: returns the rest, masked. The next piece starts a new text. */
  flush(): string {
    const { text } = mask(this.held, findSecrets(this.held, this.index, this.covered), this.index);
    this.held = "";
    this.index = 0;
    this.covered.clear();
    this.block = undefined;
    this.rest = 0;
    return text;
  }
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

// NIX_CONFIG can carry `access-tokens = github.com=<token>` from a login shell; children read nix.conf instead.
const strippedEnv = /(?:_API_KEY(?:_FILE)?$|^ANTHROPIC_AUTH_TOKEN$|^NIX_CONFIG$)/;

/** Removes API keys, which must never reach a child, whatever put them in the environment. */
export function stripSecrets(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !strippedEnv.test(name)));
}
