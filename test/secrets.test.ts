import assert from "node:assert/strict";
import { test } from "node:test";
import { maskEvent, maskSecrets } from "../src/secrets.ts";

const github = "gh" + "p_" + "a".repeat(36);
const header = "-----BEGIN " + "RSA PRIVATE KEY-----";
const footer = "-----END " + "RSA PRIVATE KEY-----";
const segment = "ey" + "J" + "a".repeat(7);
const body = "b".repeat(20);

test("each secret kind masks its value and respects word starts", () => {
  for (const [kind, prefix, value] of [
    ["github", "", github], ["github", "", "github_" + "pat_" + "x_".repeat(11)],
    ["anthropic", "", "sk-" + "ant-" + body], ["openai", "", "sk-" + body],
    ["openai", "", "sk-" + "proj-" + body], ["google", "", "AI" + "za" + "x".repeat(35)],
    ["aws", "", "AS" + "IA" + "A".repeat(16)], ["slack", "", "xo" + "xb-" + body],
    ["jwt", "", [segment, segment, body].join(".")], ["bearer", "Bearer ", body],
    ["assignment", 'CLIENT_SECRET = "', body], ["private_key", "", [header, body, footer].join("\n")],
  ]) {
    assert.deepEqual(maskSecrets(prefix + value), { text: prefix + `[redacted:${kind}]`, kinds: [kind] });
    assert.deepEqual(maskSecrets("word" + prefix + value), { text: "word" + prefix + value, kinds: [] });
  }
  for (const text of [github.slice(0, -1), "token = getToken(request)", "sk-" + body.slice(1)]) {
    assert.deepEqual(maskSecrets(text), { text, kinds: [] });
  }
});

test("unterminated private keys mask up to 16 KiB from BEGIN", () => {
  const text = header + "\n" + "a".repeat(16 * 1024);
  assert.equal(maskSecrets(text).text, "[redacted:private_key]" + text.slice(16 * 1024));
});

test("overlapping and touching spans combine sorted kinds over the original text", () => {
  assert.deepEqual(maskSecrets("token=" + github + ".suffix"), {
    text: "token=[redacted:assignment+github]", kinds: ["assignment", "github"],
  });
  const pem = [header, body, footer].join("\n");
  assert.equal(maskSecrets(pem + github).text, "[redacted:github+private_key]");
});

test("events preserve keys, type strings, clean event identity, and deep and wide values", () => {
  const clean = { t: 1, type: "message", input: { [github]: [null, false, 42] } };
  assert.equal(maskEvent(clean), clean);
  // Only the event's own `type` is exempt; a nested `type` value is masked (agy-diff r1 F1).
  assert.deepEqual(maskEvent({ type: "tool_call", input: { type: github } }), { type: "tool_call", input: { type: "[redacted:github]" } });
  assert.deepEqual(maskEvent({ type: "plan", steps: [{ step: github, status: "pending" }] }),
    { type: "plan", steps: [{ step: "[redacted:github]", status: "pending" }] });
  const input = github;
  const expected = "[redacted:github]";
  const nest = (leaf: string) => {
    let nested: unknown = leaf;
    for (let i = 0; i < 20; i++) nested = { nested };
    return [...Array<null>(4999).fill(null), nested];
  };
  assert.deepEqual(maskEvent({ ...clean, input: nest(input) }), { ...clean, input: nest(expected) });
});

for (const [kind, fragment] of [
  ["jwt", segment + "." + segment + ".short "], ["private_key", header + "\n"],
  ["openai", "sk-" + "a".repeat(4096) + " "], ["aws", "AKIA" + "A".repeat(4096) + " "],
]) {
  test(`5 MiB of ${kind} hard input masks in under 2000 ms`, () => {
    const size = 5 * 1024 * 1024;
    const text = fragment.repeat(Math.ceil(size / fragment.length)).slice(0, size);
    const start = performance.now();
    maskSecrets(text);
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 2000, `${elapsed} ms`);
  });
}
