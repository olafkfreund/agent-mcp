import assert from "node:assert/strict";
import { test } from "node:test";
import { maskEvent, maskSecrets, StreamMask } from "../src/secrets.ts";

/** CPU time, not real time: another program must not make a speed test fail. */
const cpuMs = () => { const { user, system } = process.cpuUsage(); return (user + system) / 1000; };

const github = "gh" + "p_" + "a".repeat(36);
const header = "-----BEGIN " + "RSA PRIVATE KEY-----";
const footer = "-----END " + "RSA PRIVATE KEY-----";
const segment = "ey" + "J" + "a".repeat(7);
const body = "b".repeat(20);
const pgp = ["-----BEGIN " + "PGP PRIVATE KEY BLOCK-----", body, "-----END " + "PGP PRIVATE KEY BLOCK-----"].join("\n");
const age = "AGE-SECRET-" + "KEY-1" + "Q".repeat(58);
const vendor: [string, string][] = [
  ["age", age], ["age", "AGE-SECRET-" + "KEY-PQ-1" + "Q".repeat(58)], ["gitlab", "gl" + "pat-" + body], ["npm", "np" + "m_" + "a".repeat(36)],
  ["huggingface", "h" + "f_" + "a".repeat(30)], ["stripe", "sk" + "_live_" + body], ["stripe", "rk" + "_live_" + body],
  ["onepassword", "op" + "s_ey" + "J" + body], ["google_oauth", "ya" + "29." + body], ["google_oauth", "ya" + "29.c." + body.slice(2)],
];

test("each secret kind masks its value and respects word starts", () => {
  for (const [kind, prefix, value] of [
    ["github", "", github], ["github", "", "github_" + "pat_" + "x_".repeat(11)],
    ["anthropic", "", "sk-" + "ant-" + body], ["openai", "", "sk-" + body],
    ["openai", "", "sk-" + "proj-" + body], ["google", "", "AI" + "za" + "x".repeat(35)],
    ["aws", "", "AS" + "IA" + "A".repeat(16)], ["slack", "", "xo" + "xb-" + body],
    ["jwt", "", [segment, segment, body].join(".")], ["bearer", "Bearer ", body],
    ["assignment", 'CLIENT_SECRET = "', body], ["private_key", "", [header, body, footer].join("\n")], ["private_key", "", pgp],
    ["basic", "Authorization: Basic ", body],
    ...vendor.map(([kind, secret]) => [kind, "", secret]),
  ]) {
    assert.deepEqual(maskSecrets(prefix + value), { text: prefix + `[redacted:${kind}]`, kinds: [kind] });
    // An assignment's name may have up to 64 word characters before its keyword.
    const word = kind === "assignment" ? "w".repeat(65) : "word";
    assert.deepEqual(maskSecrets(word + prefix + value), { text: word + prefix + value, kinds: [] });
  }
  for (const text of [github.slice(0, -1), "token = getToken(request)", "sk-" + body.slice(1), "Basic internationalization support",
    "Authorization: Basic auth", "http://host:8080/x", "http://host:8080/x@y", "https://user:short@host", "git@host:owner/repository",
    '{"url":"http://localhost:3000","email":"a@b.com"}', '{"registry":"http://localhost:4873","deps":["@scope/x"]}',
    "GET http://localhost:8080?owner=bob@example.com", '{"url":"http://localhost","email":"somebody@example.com"}',
    "{'url':'http://localhost:3000','email':'a@b.com'}", JSON.stringify('{"url":"http://localhost:3000","email":"a@b.com"}'),
    "-----BEGIN " + "PGP PUBLIC KEY BLOCK-----", ...vendor.map(([, secret]) => secret.slice(0, secret.startsWith("sk") || secret.startsWith("rk") ? 23 : -1))]) {
    assert.deepEqual(maskSecrets(text), { text, kinds: [] });
  }
});

test("a password in a URL, a quoted Basic header and a JWT after a hyphen are masked", () => {
  const quoted = '{"proxy-authorization": "Basic ';
  assert.deepEqual(maskSecrets(quoted + body + '"}'), { text: quoted + '[redacted:basic]"}', kinds: ["basic"] });
  for (const [before, after] of [["https://user:", "@host/path"], ["postgres://:", "@host:5432/db"], ["see https://a.b:", "@c, then https://host:8080/x"]]) {
    assert.deepEqual(maskSecrets(before + body + after), { text: before + "[redacted:url_password]" + after, kinds: ["url_password"] });
  }
  // Characters a URL should escape, but that database clients accept as they are.
  for (const password of ["pa?ss#word", "it's<secret>", "12345678", "123!secret"]) {
    assert.equal(maskSecrets(`postgres://user:${password}@host/db`).text, "postgres://user:[redacted:url_password]@host/db");
  }
  // The limits docs/security.md states: a start like a port, and a double quote.
  for (const password of ["2024#Winter!pw", "1234?abcdefgh", "99,abcdefghij", 'abcdefgh"ij']) {
    const text = `postgres://user:${password}@host/db`;
    assert.deepEqual(maskSecrets(text), { text, kinds: [] });
  }
  for (const before of ["x-", "a-b_c-", "-", "-".repeat(70), "w".repeat(512) + "-"]) {
    assert.deepEqual(maskSecrets(before + jwt), { text: before + "[redacted:jwt]", kinds: ["jwt"] });
  }
});

test("an assignment is recognised by the end of its name; ordinary text is unchanged", () => {
  for (const name of ["GITHUB_TOKEN=", '"access_token": "', "dbPassword: ", "my-app-client-secret = ", "w".repeat(64) + "token="]) {
    assert.deepEqual(maskSecrets(name + body), { text: name + "[redacted:assignment]", kinds: ["assignment"] });
  }
  for (const text of ["GITHUB_TOKEN=short", "the page_token: see below", "tokenizer=" + body, "db_password_hint " + body]) {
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
  ["prefixed name", "token".repeat(12) + "-"], ["dashed name", "a-"], ["label", "x_token" + " ".repeat(255)],
]) {
  test(`5 MiB of ${kind} hard input masks in under 2000 ms`, () => {
    const size = 5 * 1024 * 1024;
    const text = fragment.repeat(Math.ceil(size / fragment.length)).slice(0, size);
    const start = cpuMs();
    maskSecrets(text);
    const elapsed = cpuMs() - start;
    assert.ok(elapsed < 2000, `${elapsed} ms`);
  });
}

test("1 MiB of token starts after hyphens masks in under 500 ms", () => {
  const text = (segment + "a-").repeat(Math.ceil(1024 * 1024 / 12));
  const start = cpuMs();
  maskSecrets(text);
  const elapsed = cpuMs() - start;
  assert.ok(elapsed < 500, `${elapsed} ms`);
});

/** What the log would hold for these pieces, and the most text that was held back at once. */
function stream(pieces: Iterable<string>) {
  const masker = new StreamMask();
  let text = "";
  let held = 0;
  for (const piece of pieces) {
    text += masker.feed(piece);
    held = Math.max(held, masker.held.length);
  }
  return { text: text + masker.flush(), held };
}

const jwt = [segment, segment, body].join(".");
const pem = [header, body, body, footer].join("\n");
/** What the masker keeps back once it holds too much. */
const TAIL = 16 * 1024 + 128;
const secrets: [string, string][] = [
  ["github", github], ["github", "github_" + "pat_" + "x_".repeat(11)], ["anthropic", "sk-" + "ant-" + body],
  ["openai", "sk-" + "proj-" + body], ["google", "AI" + "za" + "x".repeat(35)], ["aws", "AK" + "IA" + "A".repeat(16)],
  ["slack", "xo" + "xb-" + body], ["jwt", jwt], ["bearer", "Bearer " + body], ["assignment", "DB_PASSWORD=" + body],
  ["assignment", '"access_token"\n :\n\n "' + body + '"'], ["assignment+github", "token:\n" + github], ["private_key", pem], ["private_key", pgp],
  ["jwt", "x-" + jwt], ["jwt", "w".repeat(512) + "-" + jwt], ["basic", "Authorization: Basic " + body], ["url_password", "https://user:" + body + "@host"], ...vendor,
];

for (const [kind, secret] of secrets) {
  test(`streamed text with a secret (${kind}, ${secret.length} characters) is masked alike at every split`, () => {
    // Short text goes out at line breaks, long text without one by its length.
    for (const [before, after] of [["one\ntwo ", " three\nfour"], ["", ""], ["word", "\n"], ["- ".repeat(9000), "-".repeat(20_000)]]) {
      const whole = before + secret + after;
      const expected = maskSecrets(whole).text;
      if (before !== "word") assert.ok(expected.includes(`[redacted:${kind}]`));
      for (let at = 0; at <= secret.length; at++) {
        const cut = before.length + at;
        assert.equal(stream([whole.slice(0, cut), whole.slice(cut)]).text, expected, `split at ${at}`);
        // The cut that the length forces falls at every position too.
        if (after.length === 20_000) assert.equal(stream([whole.slice(0, cut + TAIL), whole.slice(cut + TAIL)]).text, expected, `cut at ${at}`);
      }
      if (whole.length < 1000) assert.equal(stream(whole).text, expected, "one character at a time");
    }
  });
}

const markers = [header, footer, "-----BEGIN " + "PRIVATE KEY-----", "-----END " + "PRIVATE KEY-----", "-----END X ", "-----BEGIN ", "PRIVATE KEY-----", "-----", "A", " "];

test("a cut that the length forces between key markers changes nothing", () => {
  let seed = 1;
  const random = (n: number) => (seed = seed * 48271 % 2147483647) % n;
  const long = "ordinary words ".repeat(1300);
  const check = (middle: string, at: number) => {
    const whole = long + middle + long;
    const cut = long.length + at + TAIL;
    assert.ok(stream([whole.slice(0, cut), whole.slice(cut)]).text === maskSecrets(whole).text, `${JSON.stringify(middle)} cut at ${at}`);
  };
  const nested = "-----END X -----BEGIN " + "PRIVATE KEY-----";
  for (let at = 0; at <= nested.length; at++) check(nested, at);
  for (let round = 0; round < 800; round++) {
    const middle = Array.from({ length: 1 + random(8) }, () => markers[random(markers.length)]).join("");
    check(middle, random(middle.length + 1));
  }
});

test("a line break after a closed key or a finished label releases at once", () => {
  for (const [pieces, expected] of [
    [[header + "\n" + "b ".repeat(500) + "\n", footer + "\nordinary line\n"], "[redacted:private_key]\nordinary line\n"],
    [[header + "\n" + "b ".repeat(500) + "\n", ...footer.split(""), " ", "x ".repeat(100), "\n"], "[redacted:private_key] " + "x ".repeat(100) + "\n"],
    [[header + "\n" + "b ".repeat(500) + "\n" + footer, " ", "\n"], "[redacted:private_key] \n"],
    [["x ".repeat(200) + "token:\n", "short\n"], "x ".repeat(200) + "token:\nshort\n"],
  ] as [string[], string][]) {
    const masker = new StreamMask();
    assert.equal(pieces.map((piece) => masker.feed(piece)).join(""), expected);
  }
});

test("streamed text equals the masked whole for mixed, long and touching secrets", () => {
  let seed = 1;
  const random = (n: number) => (seed = seed * 48271 % 2147483647) % n;
  const parts = [...secrets.map(([, secret]) => secret), header, footer, segment + ".", "token", "secret_", "Bearer ", "=", ":", "\n", "\n", " ", "-", ".", "x",
    ...markers, "long words ".repeat(1500), "a".repeat(4096), "b".repeat(5000) + "-", " ".repeat(255), "token=" + "a".repeat(4095) + "-", [segment, segment, "c".repeat(4095) + "-"].join("."), "line\n".repeat(900)];
  for (let round = 0; round < 1500; round++) {
    const whole = Array.from({ length: 1 + random(30) }, () => parts[random(parts.length)]).join("");
    const pieces: string[] = [];
    const most = [8, 300, 20_000][round % 3];
    for (let at = 0; at < whole.length;) pieces.push(whole.slice(at, at += 1 + random(most)));
    const { text, held } = stream(pieces);
    assert.ok(text === maskSecrets(whole).text, `round ${round}: ${JSON.stringify(pieces).slice(0, 2000)}`);
    assert.ok(held <= 32 * 1024, `round ${round} held ${held}`);
  }
});

test("a release splits neither a label from its value nor a marker from what follows it", () => {
  for (const pieces of [["Bearer " + body, "token:\n" + github, "token:\n" + github], [pem, footer]]) {
    assert.equal(stream(pieces).text, maskSecrets(pieces.join("")).text);
  }
});

test("a line break releases the text before it, but not a label that waits for its value", () => {
  const masker = new StreamMask();
  assert.equal(masker.feed("one"), "");
  assert.equal(masker.feed(" line\ntwo"), "one line\n");
  assert.equal(masker.feed("\npassword:\n"), "two\n");
  assert.equal(masker.feed(body + "\n"), "password:\n[redacted:assignment]\n");
  assert.equal(masker.feed(header + "\n" + body + "\n"), "");
  assert.equal(masker.feed(footer + "\nend\n"), "[redacted:private_key]\nend\n");
  assert.equal(masker.held.length, 1);
  assert.equal(masker.flush(), "");
});

for (const [name, fragment] of [
  ["a line without a space", "a"], ["labels", "token="], ["empty lines after a label", "token=\n"], ["short lines in unterminated keys", header + "\nb\nb\nb\n"],
  ["tokens", github], ["long tokens in a row", [segment, segment, "c".repeat(4095) + "-"].join(".")], ["spaces", " "],
]) {
  test(`1 MiB of ${name} in small pieces is masked in under 2000 ms and holds at most 32 KiB`, () => {
    const size = 1024 * 1024;
    const whole = fragment.repeat(Math.ceil(size / fragment.length)).slice(0, size);
    const expected = maskSecrets(whole).text;
    const start = cpuMs();
    const { text, held } = stream(whole.match(/[^]{1,8}/g)!);
    const elapsed = cpuMs() - start;
    assert.ok(text === expected);
    assert.ok(held <= 32 * 1024, `${held} characters`);
    assert.ok(elapsed < 2000, `${elapsed} ms`);
  });
}

test("20,000 streamed lines that begin a key are masked in under 4000 ms", () => {
  const lines = Array<string>(20_000).fill("-----BEGIN " + "PRIVATE KEY-----\n");
  const expected = maskSecrets(lines.join("")).text;
  const start = cpuMs();
  const { text, held } = stream(lines);
  const elapsed = cpuMs() - start;
  assert.ok(text === expected);
  assert.ok(held <= 32 * 1024, `${held} characters`);
  assert.ok(elapsed < 4000, `${elapsed} ms`);
});

test("a Basic or Bearer credential after several spaces is masked", () => {
  for (const [before, kind] of [["Authorization: Basic   ", "basic"], ["Authorization: Bearer  ", "bearer"]] as const) {
    assert.deepEqual(maskSecrets(before + body), { text: `${before}[redacted:${kind}]`, kinds: [kind] });
  }
});
