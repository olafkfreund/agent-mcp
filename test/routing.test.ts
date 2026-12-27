import assert from "node:assert/strict";
import { test } from "node:test";
import { configSchema } from "../src/config.ts";
import { floorOf, next, pick, rungOf, type RouteEntry, type RouteOutcome } from "../src/routing.ts";

const now = Date.parse("2026-12-14T00:00:00Z");
const ladder = [
  { id: "light", codex: { model: "small", effort: "low" } },
  { id: "standard", codex: { model: "small", effort: "medium" }, agy: { model: "flash" } },
  { id: "repeat", codex: { model: "large", effort: "high" } },
  { id: "heavy", codex: { model: "large", effort: "high" } },
  { id: "top", codex: { model: "largest" }, agy: { model: "pro" } },
];
const start = { light: "light", standard: "standard", heavy: "heavy" };
const routing = configSchema.parse({ routing: { ladder, start, memory_days: 7 } }).routing!;
const request = { backend: "codex", work_class: "implement" } as const;

test("role model filters apply to picks and retries", () => {
  const choice = pick(routing, [], request, now, ["largest"]);
  assert.equal("rung" in choice && choice.rung, "top");
  assert.match(choice.reasons?.join() ?? "", /standard/);
  const retry = next(routing, [entry("light", "model-fail")], "codex", undefined, now, ["largest"]);
  assert.equal("rung" in retry && retry.rung, "top");
  const empty = pick(routing, [], request, now, []);
  assert.equal("reason" in empty && empty.reason, "no_rung");
  // Only the role's models are in the way of the next rung, so that is what the refusal says.
  const floor = { rung: "heavy", reasons: [] };
  for (const [failed, floored, allowed, reason] of [
    ["standard", undefined, ["small"], "no_rung"],
    ["light", floor, ["small"], "no_rung"],
    ["light", undefined, [], "no_rung"],
    ["top", undefined, ["largest"], "routing_blocked"],
  ] as const) {
    const refused = next(routing, [entry(failed, "model-fail")], "codex", floored, now, [...allowed]);
    assert.equal("reason" in refused && refused.reason, reason, failed);
    assert.match(refused.reasons?.join() ?? "", /skipped/);
  }
});

function entry(rung: string, outcome: RouteOutcome, fields: Partial<RouteEntry> = {}): RouteEntry {
  const date = fields.date ?? "2026-12-13T00:00:00Z";
  return {
    date, run_id: `${rung}-${outcome}`, root: "root", attempt_at: date,
    ...request, rung, outcome, ...fields,
  };
}

function twice(rung: string, outcome: RouteOutcome, fields?: Partial<RouteEntry>): RouteEntry[] {
  const first = entry(rung, outcome, fields);
  return [first, { ...first, run_id: `${first.run_id}-2` }];
}

function selected(result: ReturnType<typeof pick>, rung: string) {
  assert.ok("rung" in result, JSON.stringify(result));
  assert.equal(result.rung, rung);
  return result;
}

test("cold starts use the tier, then standard, then the floor or first rung", () => {
  for (const [tier, rung] of Object.entries(start)) selected(pick(routing, [], { ...request, tier }, now), rung);
  selected(pick(routing, [], request, now), "standard");
  selected(pick(routing, [], { ...request, tier: "custom" }, now), "standard");
  const withoutStart = configSchema.parse({ routing: { ladder } }).routing!;
  selected(pick(withoutStart, [], request, now), "light");
  const floor = { rung: "heavy", reasons: ["role:worker requires heavy"] };
  const choice = selected(pick(withoutStart, [], { ...request, floor }, now), "heavy");
  assert.equal(choice.floor, floor);
  assert.deepEqual(choice.reasons, ["cold start at heavy"]);
});

test("one pass at the domain level gives way to class history", () => {
  const history = [entry("standard", "pass", { domain: "db" }), ...twice("light", "pass", { domain: "ui" })];
  const choice = selected(pick(routing, history, { ...request, domain: "db" }, now), "light");
  assert.deepEqual(choice.reasons, ["implement: passes at light"]);
});

test("a second pass promotes a rung and the lowest good rung wins", () => {
  const history = twice("light", "pass");
  selected(pick(routing, history.slice(0, 1), request, now), "standard");
  selected(pick(routing, [...history, ...twice("heavy", "pass")], request, now), "light");
});

test("a good rung probes the next lower distinct pair when untested", () => {
  const passes = twice("heavy", "pass");
  const choice = selected(pick(routing, passes, request, now), "standard");
  assert.deepEqual(choice.reasons, ["implement: probe below heavy"]);
  selected(pick(routing, [...passes, ...twice("standard", "model-fail")], request, now), "heavy");
});

test("without a good rung, climb above the highest too-weak rung", () => {
  const history = [...twice("light", "model-fail"), ...twice("repeat", "model-fail"), ...twice("repeat", "pass")];
  selected(pick(routing, history, request, now), "top");
  const choice = selected(pick(routing, twice("top", "model-fail"), request, now), "standard");
  assert.deepEqual(choice.reasons, ["cold start at standard"]);
});

test("passes on dearer rungs alone do not raise a pick above the start rung", () => {
  const light = { ...request, tier: "light" };
  selected(pick(routing, twice("heavy", "pass"), light, now), "light");
  selected(pick(routing, twice("heavy", "pass", { domain: "db" }), { ...light, domain: "db" }, now), "light");
  selected(pick(routing, [...twice("heavy", "pass"), ...twice("light", "model-fail")], light, now), "standard");
});

test("failures on the top rung never refuse a pick", () => {
  const failed = twice("top", "model-fail");
  selected(pick(routing, failed, { ...request, tier: "light" }, now), "light");
  const floor = { rung: "top", reasons: [] };
  const choice = selected(pick(routing, failed, { ...request, tier: "light", floor }, now), "top");
  assert.deepEqual(choice.reasons, ["implement: model failures at top, no higher rung"]);
  // A too-weak start rung keeps the pick at the top, but not from below a higher floor.
  const both = [...twice("light", "model-fail"), ...failed];
  selected(pick(routing, both, { ...request, tier: "light" }, now), "top");
  selected(pick(routing, both, { ...request, tier: "light", floor: { rung: "heavy", reasons: [] } }, now), "heavy");
});

test("only matching class and backend outcomes count toward a pick", () => {
  const history = [
    ...twice("top", "pass", { work_class: "review" }), ...twice("top", "pass", { backend: "agy" }),
    ...twice("standard", "brief-fail"), ...twice("standard", "env-fail"),
  ];
  const choice = selected(pick(routing, history, request, now), "standard");
  assert.deepEqual(choice.reasons, ["cold start at standard"]);
});

test("only the ten newest passes and model failures of a rung count", () => {
  const many = (n: number, outcome: RouteOutcome) => Array.from({ length: n }, () => entry("light", outcome));
  selected(pick(routing, [...many(30, "pass"), ...many(10, "model-fail")], request, now), "standard");
  selected(pick(routing, [...many(10, "pass"), ...many(2, "model-fail")], request, now), "light");
  // Exactly ten: nine would count 5 passes to 4 failures, eleven 6 to 5.
  selected(pick(routing, [...many(1, "pass"), ...many(5, "model-fail"), ...many(5, "pass")], request, now), "standard");
  // brief and env failures do not use up the ten.
  selected(pick(routing, [...many(2, "pass"), ...many(10, "brief-fail"), ...many(10, "env-fail")], request, now), "light");
});

test("a label counts only for the rung's current pair, and a line without a model always counts", () => {
  // A heavy start, so counted passes at top still answer.
  const heavy = { ...request, tier: "heavy" };
  const cold = (rung: string, fields: Partial<RouteEntry>) => assert.deepEqual(
    selected(pick(routing, twice(rung, "pass", fields), heavy, now), "heavy").reasons, ["cold start at heavy"]);
  cold("top", { model: "older" });
  cold("light", { model: "small", effort: "high" });
  cold("top", { model: "largest", effort: "low" });
  // Counted passes at the effort-less top rung probe the rung below it.
  for (const fields of [{}, { model: "largest" }]) {
    const choice = selected(pick(routing, twice("top", "pass", fields), heavy, now), "heavy");
    assert.deepEqual(choice.reasons, ["implement: probe below top"]);
  }
});

test("a domain uses its own history first and a floored domain stays at that level", () => {
  const db = { ...request, domain: "db", tier: "light" };
  const elsewhere = twice("repeat", "model-fail", { domain: "ui" });
  selected(pick(routing, elsewhere, db, now), "top");
  selected(pick(routing, [...elsewhere, ...twice("light", "pass", { domain: "db" })], db, now), "light");

  const withFloor = configSchema.parse({ routing: { ladder, start, floors: { domains: { db: "standard" } } } }).routing!;
  const floor = floorOf(withFloor, { ...db, kind: "implement", role: "worker" });
  selected(pick(withFloor, elsewhere, { ...db, floor }, now), "standard");
  // Unanswered domain history under a floor cold starts; the class history here would pick heavy.
  const dear = [...twice("top", "pass", { domain: "db" }), ...twice("standard", "model-fail", { domain: "ui" })];
  selected(pick(routing, dear, { ...db, domain: undefined }, now), "heavy");
  selected(pick(withFloor, dear, { ...db, floor }, now), "standard");
});

test("picks clamp both history and a configured cold start to the floor", () => {
  const floor = { rung: "heavy", reasons: ["role:worker requires heavy"] };
  const options = { ...request, tier: "light", floor };
  for (const history of [[], twice("light", "pass")]) {
    const choice = selected(pick(routing, history, options, now), "heavy");
    assert.equal(choice.floor, floor);
    assert.ok(choice.reasons.includes("raised to floor heavy"));
  }
});

test("sparse backend rungs skip upward, and exhaustion returns no_rung", () => {
  const options = { ...request, backend: "agy", tier: "light" } as const;
  selected(pick(routing, [], options, now), "standard");
  const floor = { rung: "repeat", reasons: ["tier:standard requires repeat"] };
  selected(pick(routing, [], { ...options, floor }, now), "top");
  assert.deepEqual(pick(routing, [], { ...options, backend: "claude", floor }, now), { reason: "no_rung", floor });
});

test("a configured pair without effort leaves effort absent", () => {
  const floor = { rung: "top", reasons: [] };
  const choice = selected(pick(routing, [], { ...request, floor }, now), "top");
  assert.equal(choice.model, "largest");
  assert.equal(Object.hasOwn(choice, "effort"), false);
});

test("rungOf returns the highest matching index and matches only the configured effort", () => {
  assert.equal(rungOf(ladder, "codex", "large", "high"), 3);
  assert.equal(rungOf(ladder, "codex", "large", "low"), undefined);
  assert.equal(rungOf(ladder, "codex", "large"), undefined);
  assert.equal(rungOf(ladder, "codex", "largest", "low"), undefined);
  assert.equal(rungOf(ladder, "agy", "flash"), 1);
  assert.equal(rungOf(ladder, "claude", "flash"), undefined);
});

test("floorOf applies the reviewer floor to review kind with a worker role", () => {
  const withFloors = configSchema.parse({
    routing: { ladder, floors: { roles: { worker: "light", reviewer: "heavy" } } },
  }).routing!;
  assert.deepEqual(floorOf(withFloors, { role: "worker", kind: "review" }), {
    rung: "heavy", reasons: ["role:worker requires light", "kind:review requires heavy"],
  });
  assert.equal(floorOf(withFloors, { role: "worker", kind: "implement" })?.rung, "light");
});

test("floorOf retains every applicable reason and uses ladder order", () => {
  const withFloors = configSchema.parse({
    routing: { ladder, floors: { roles: { worker: "light" }, tiers: { custom: "repeat" }, domains: { db: "heavy" } } },
  }).routing!;
  const worker = { role: "worker", kind: "implement" } as const;
  assert.deepEqual(floorOf(withFloors, { ...worker, tier: "custom", domain: "db" }), {
    rung: "heavy", reasons: ["role:worker requires light", "tier:custom requires repeat", "domain:db requires heavy"],
  });
  assert.equal(floorOf(withFloors, { ...worker, tier: "custom" })?.rung, "repeat");
  assert.equal(floorOf(routing, { ...worker, tier: "constructor", domain: "toString" }), undefined);
});

test("retry stays after a brief or environment failure and skips a repeated pair after a model failure", () => {
  for (const outcome of ["brief-fail", "env-fail"] as const) {
    selected(next(routing, [entry("repeat", outcome)], "codex", undefined, now), "repeat");
  }
  selected(next(routing, [entry("repeat", "model-fail")], "codex", undefined, now), "top");
  selected(next(routing, [entry("light", "model-fail")], "codex", undefined, now), "standard");
});

test("retry stops after three labelled failures, two model failures or past the top", () => {
  const briefFailures = twice("standard", "brief-fail");
  selected(next(routing, briefFailures, "codex", undefined, now), "standard");
  for (const chain of [
    [...briefFailures, entry("standard", "env-fail")],
    twice("standard", "model-fail"),
    [entry("top", "model-fail")],
  ]) {
    assert.deepEqual(next(routing, chain, "codex", undefined, now), { reason: "routing_blocked", floor: undefined });
  }
});

test("retry requires a label on the newest attempt", () => {
  const chain = [entry("standard", "brief-fail"), { ...entry("standard", "pass"), outcome: undefined }];
  assert.deepEqual(next(routing, chain, "codex", undefined, now), { reason: "label_missing", floor: undefined });
});

test("retry raises a brief failure to the current floor", () => {
  const floor = { rung: "heavy", reasons: ["tier:heavy requires heavy"] };
  const choice = selected(next(routing, [entry("light", "brief-fail")], "codex", floor, now), "heavy");
  assert.equal(choice.floor, floor);
  assert.ok(choice.reasons.includes("raised to floor heavy"));
});

test("expired model failures drop out of picks and still block retries", () => {
  const expired = twice("standard", "model-fail", { date: "2026-12-06T23:59:59Z" });
  const boundary = expired.map((attempt) => ({ ...attempt, date: "2026-12-07T00:00:00Z" }));
  selected(pick(routing, boundary, request, now), "repeat");
  const choice = selected(pick(routing, expired, request, now), "standard");
  assert.deepEqual(choice.reasons, ["cold start at standard"]);
  assert.deepEqual(next(routing, expired, "codex", undefined, now), { reason: "routing_blocked", floor: undefined });
});

test("the ten newest labels count by date, whatever order an import appended them in", () => {
  const label = (days: number, outcome: RouteOutcome): RouteEntry => ({
    date: new Date(now - days * 3_600_000).toISOString(), run_id: "r", root: "r", attempt_at: new Date(now).toISOString(),
    backend: "codex", rung: "standard", work_class: "x", outcome,
  });
  const local = Array.from({ length: 10 }, () => label(1, "pass"));
  const imported = Array.from({ length: 10 }, () => label(48, "model-fail"));
  const pickOf = (entries: RouteEntry[]) => pick(routing, entries, { backend: "codex", work_class: "x" }, now);
  assert.deepEqual(pickOf([...local, ...imported]), pickOf([...imported, ...local]));
});
