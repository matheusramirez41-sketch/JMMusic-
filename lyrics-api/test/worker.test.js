import test from "node:test";
import assert from "node:assert/strict";
import worker, { parseLrc, configuredProviders } from "../src/worker.js";

test("parses LRC timestamps and sorts lines", () => {
  const result = parseLrc("[00:05.20]second\n[00:01.5]first\n[01:02.345]third");
  assert.deepEqual(result, [
    { time: 1.5, text: "first" },
    { time: 5.2, text: "second" },
    { time: 62.345, text: "third" },
  ]);
});

test("rejects oversized LRC input", () => {
  assert.throws(() => parseLrc("x".repeat(500_001)), /under 500 KB/);
});

test("health reports missing D1 binding instead of pretending service is ready", async () => {
  const response = await worker.fetch(new Request("https://lyrics.example/health"), {});
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, database: "unconfigured" });
});

test("unknown routes return 404", async () => {
  const response = await worker.fetch(new Request("https://lyrics.example/nope"), {});
  assert.equal(response.status, 404);
});

test("provider registry accepts only HTTPS JMMusic-compatible endpoints and caps fan-out", () => {
  const providers = [
    { name: "A", type: "jmmusic-json", base_url: "https://a.example" },
    { name: "B", type: "jmmusic-json", base_url: "http://b.example" },
    { name: "C", type: "other", base_url: "https://c.example" },
    { name: "D", type: "jmmusic-json", base_url: "https://d.example" },
    { name: "E", type: "jmmusic-json", base_url: "https://e.example" },
    { name: "F", type: "jmmusic-json", base_url: "https://f.example" },
  ];
  assert.deepEqual(configuredProviders({ LYRICS_PROVIDERS: JSON.stringify(providers) }).map((p) => p.name), ["A", "D", "E", "F"]);
});

test("provider registry fails closed on malformed configuration", () => {
  assert.deepEqual(configuredProviders({ LYRICS_PROVIDERS: "not-json" }), []);
});
