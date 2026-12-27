import type { RunKind } from "./backends/types.ts";
import type { Routing } from "./config.ts";

type Ladder = Routing["ladder"];
export type RoutingBackend = Exclude<keyof Ladder[number], "id">;
type Pair = NonNullable<Ladder[number][RoutingBackend]>;
type Role = keyof Routing["floors"]["roles"];

export type RouteOutcome = "pass" | "model-fail" | "brief-fail" | "env-fail";
export type RouteEntry = {
  date: string;
  run_id: string;
  root: string;
  attempt_at: string;
  backend: RoutingBackend;
  rung: string;
  work_class: string;
  domain?: string;
  /** The run's pair; lines from earlier versions have neither. */
  model?: string;
  effort?: string;
  outcome: RouteOutcome;
};
export type RouteAttempt = Omit<RouteEntry, "date" | "outcome"> & Partial<Pick<RouteEntry, "date" | "outcome">>;
export type RouteFloor = { rung: string; reasons: string[] };

type RouteChoice = Pair & { rung: string; floor: RouteFloor | undefined; reasons: string[] };
type RouteRefusal = { reasons?: string[]; reason: "no_rung" | "routing_blocked" | "label_missing"; floor: RouteFloor | undefined };

export function rungOf(ladder: readonly Ladder[number][], backend: RoutingBackend, model: string, effort?: string): number | undefined {
  const index = ladder.findLastIndex((rung) => {
    const pair = rung[backend];
    return pair?.model === model && pair.effort === effort;
  });
  return index < 0 ? undefined : index;
}

export function floorOf(
  { ladder, floors }: Routing,
  { role, kind, tier, domain }: { role: Role; kind: RunKind; tier?: string; domain?: string },
): RouteFloor | undefined {
  const candidates = [
    [floors.roles[role], `role:${role}`],
    [kind === "review" ? floors.roles.reviewer : undefined, "kind:review"],
    [tier !== undefined && Object.hasOwn(floors.tiers, tier) ? floors.tiers[tier] : undefined, `tier:${tier}`],
    [domain !== undefined && Object.hasOwn(floors.domains, domain) ? floors.domains[domain] : undefined, `domain:${domain}`],
  ] as const;
  let index = -1;
  const reasons: string[] = [];
  for (const [id, reason] of candidates) {
    if (id === undefined) continue;
    index = Math.max(index, ladder.findIndex((rung) => rung.id === id));
    reasons.push(`${reason} requires ${id}`);
  }
  return index < 0 ? undefined : { rung: ladder[index].id, reasons };
}

function differentPair(ladder: Ladder, backend: RoutingBackend, index: number, direction: -1 | 1): number {
  const from = ladder[index][backend];
  for (let i = index + direction; i >= 0 && i < ladder.length; i += direction) {
    const pair = ladder[i][backend];
    if (pair && (pair.model !== from?.model || pair.effort !== from?.effort)) return i;
  }
  return direction === 1 ? ladder.length : -1;
}

function resolveChoice(
  ladder: Ladder, backend: RoutingBackend, index: number, floor: RouteFloor | undefined,
  reasons: string[], skipped: string[], exhausted: "no_rung" | "routing_blocked",
): RouteChoice | RouteRefusal {
  const minimum = ladder.findIndex((rung) => rung.id === floor?.rung);
  if (index < minimum) reasons.push(`raised to floor ${floor?.rung}`);
  const start = Math.max(index, minimum);
  for (let i = start; i < ladder.length; i++) {
    const pair = ladder[i][backend];
    if (!pair) continue;
    if (i > start) reasons.push(`first available ${backend} pair is at ${ladder[i].id}`);
    return { rung: ladder[i].id, ...pair, floor, reasons: [...skipped, ...reasons] };
  }
  return { reason: exhausted, floor, ...(skipped.length && { reasons: skipped }) };
}

const RECENT_LABELS = 10;

function historyChoice(ladder: Ladder, backend: RoutingBackend, entries: readonly RouteEntry[], cold: number) {
  const counts = ladder.map(() => ({ passes: 0, failures: 0 }));
  // Newest first by date: an import appends older labels after newer ones. The sort is stable, so of two with one date
  // the later in the file is the newer.
  const newest = entries.toReversed().sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  for (const { rung, outcome, model, effort } of newest) {
    const i = ladder.findIndex(({ id }) => id === rung);
    const pair = ladder[i]?.[backend];
    if (!pair || (model !== undefined && (model !== pair.model || effort !== pair.effort))) continue;
    if (counts[i].passes + counts[i].failures >= RECENT_LABELS) continue;
    if (outcome === "pass") counts[i].passes++;
    if (outcome === "model-fail") counts[i].failures++;
  }

  const tooWeak = ({ passes, failures }: typeof counts[number]) => failures >= 2 && failures >= passes;
  // Failures raise a pick above the start rung; passes on dearer rungs alone do not.
  const answer = (index: number, reason: string) =>
    index <= cold || counts.slice(cold, index).some(tooWeak) ? { index, reason } : undefined;
  const good = counts.findIndex(({ passes, failures }) => passes >= 2 && passes > failures);
  if (good >= 0) {
    const lower = differentPair(ladder, backend, good, -1);
    if (lower >= 0 && counts[lower].passes < 2 && !tooWeak(counts[lower])) {
      return answer(lower, `probe below ${ladder[good].id}`);
    }
    return answer(good, `passes at ${ladder[good].id}`);
  }
  const weak = counts.findLastIndex(tooWeak);
  if (weak >= 0) {
    const up = differentPair(ladder, backend, weak, 1);
    return up < ladder.length
      ? answer(up, `model failures at ${ladder[weak].id}`)
      : answer(weak, `model failures at ${ladder[weak].id}, no higher rung`);
  }
}

function roleLadder(ladder: Ladder, backend: RoutingBackend, allowed?: string[]) {
  const skipped: string[] = [];
  const filtered = allowed ? ladder.map(rung => {
    const pair = rung[backend];
    if (!pair || allowed.includes(pair.model)) return rung;
    skipped.push(`skipped ${rung.id}: model ${pair.model} is not allowed`);
    return { ...rung, [backend]: undefined };
  }) : ladder;
  return { ladder: filtered, skipped };
}

export function pick(
  routing: Routing,
  entries: readonly RouteEntry[],
  { backend, work_class, domain, tier, floor }: {
    backend: RoutingBackend; work_class: string; domain?: string; tier?: string; floor?: RouteFloor;
  },
  now: number, allowed?: string[],
): RouteChoice | RouteRefusal {
  const { floors, start, memory_days } = routing;
  const { ladder, skipped } = roleLadder(routing.ladder, backend, allowed);
  const since = now - memory_days * 86_400_000;
  const recent = entries.filter((entry) =>
    entry.backend === backend && entry.work_class === work_class && Date.parse(entry.date) >= since);
  const tierStart = tier === "light" || tier === "standard" || tier === "heavy" ? start[tier] : undefined;
  const id = tierStart ?? start.standard ?? floor?.rung ?? ladder[0].id;
  const startIndex = ladder.findIndex((rung) => rung.id === id);
  const cold = Math.max(startIndex, ladder.findIndex((rung) => rung.id === floor?.rung));
  const domainChoice = domain === undefined ? undefined
    : historyChoice(ladder, backend, recent.filter((entry) => entry.domain === domain), cold);
  if (domainChoice) {
    return resolveChoice(ladder, backend, domainChoice.index, floor, [`${work_class}/${domain}: ${domainChoice.reason}`], skipped, "no_rung");
  }
  if (domain === undefined || !Object.hasOwn(floors.domains, domain)) {
    const choice = historyChoice(ladder, backend, recent, cold);
    if (choice) return resolveChoice(ladder, backend, choice.index, floor, [`${work_class}: ${choice.reason}`], skipped, "no_rung");
  }

  return resolveChoice(ladder, backend, startIndex, floor, [`cold start at ${id}`], skipped, "no_rung");
}

export function next(
  routing: Routing, chain: readonly RouteAttempt[], backend: RoutingBackend, floor: RouteFloor | undefined, _now: number, allowed?: string[],
): RouteChoice | RouteRefusal {
  const { ladder, skipped } = roleLadder(routing.ladder, backend, allowed);
  if (skipped.length && !ladder.some(rung => rung[backend])) return { reason: "no_rung", reasons: skipped, floor };
  const latest = chain.at(-1);
  if (!latest?.outcome) return { reason: "label_missing", floor };

  // Chain limits apply even after a label has aged out of pick's history.
  let failures = 0;
  let modelFailures = 0;
  for (const { outcome } of chain) {
    if (outcome && outcome !== "pass") failures++;
    if (outcome === "model-fail") modelFailures++;
  }
  const index = ladder.findIndex((rung) => rung.id === latest.rung);
  if (failures >= 3 || modelFailures >= 2 || index < 0) return { reason: "routing_blocked", floor };

  const resolve = (rungs: Ladder, exhausted: "no_rung" | "routing_blocked") => resolveChoice(rungs, backend,
    latest.outcome === "model-fail" ? differentPair(rungs, backend, index, 1) : index,
    floor, [`${latest.outcome} at ${latest.rung}`], skipped, exhausted);
  // Blocked only when the full ladder has no rung left either; otherwise the role's models are in the way.
  return resolve(ladder, "rung" in resolve(routing.ladder, "routing_blocked") ? "no_rung" : "routing_blocked");
}
