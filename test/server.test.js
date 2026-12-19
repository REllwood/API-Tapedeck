import test from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { readFile } from "node:fs/promises";
import { createTapedeckServer } from "../src/server.js";

const fixture = async (name) => JSON.parse(await readFile(new URL(`../fixtures/${name}.json`, import.meta.url), "utf8"));

async function start(t) {
  const server = await createTapedeckServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const send = (method, path, { body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const payload = body === undefined || typeof body === "string" ? body : JSON.stringify(body);
    const contentType = body === undefined || typeof body === "string" ? {} : { "content-type": "application/json" };
    const outgoing = httpRequest({ host: "127.0.0.1", port, method, path, agent: false, headers: { ...contentType, ...headers } }, (incoming) => {
      let text = "";
      incoming.setEncoding("utf8");
      incoming.on("data", (chunk) => { text += chunk; });
      incoming.on("end", () => resolve({ status: incoming.statusCode, headers: incoming.headers, body: (incoming.headers["content-type"] ?? "").startsWith("application/json") ? JSON.parse(text) : text }));
    });
    outgoing.on("error", reject);
    outgoing.end(payload);
  });
  return Object.assign(send, { port });
}

test("review marks only the unchanged cassette this server sanitised", async (t) => {
  const send = await start(t);
  const sanitised = await send("POST", "/api/sanitise", { body: { draft: await fixture("travel-search-draft") } });
  assert.equal(sanitised.status, 200);
  const { cassette, reviewToken } = sanitised.body;
  assert.equal(cassette.capturePolicy.reviewed, false);

  const tampered = structuredClone(cassette);
  tampered.exchanges[0].response.body.status = "tampered";
  const refused = await send("POST", "/api/replay/review", { body: { cassette: tampered, reviewToken } });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /differs from the one this server sanitised/);

  const selfApproved = structuredClone(cassette);
  selfApproved.capturePolicy.reviewed = true;
  assert.equal((await send("POST", "/api/replay/review", { body: { cassette: selfApproved, reviewToken } })).status, 400);
  assert.equal((await send("POST", "/api/replay/review", { body: { cassette } })).status, 400);

  const reviewed = await send("POST", "/api/replay/review", { body: { cassette, reviewToken } });
  assert.equal(reviewed.status, 200);
  assert.equal(reviewed.body.cassette.capturePolicy.reviewed, true);
  assert.equal(reviewed.body.state.cursor, 0);
});

test("direct loads refuse cassettes that carry literal credentials", async (t) => {
  const send = await start(t);
  const raw = await fixture("published-cassette");
  raw.name = "Carries a secret";
  raw.exchanges[0].response.body.accessToken = "direct-load-secret";
  const result = await send("POST", "/api/replay/load", { body: { cassette: raw } });
  assert.equal(result.status, 400);
  assert.match(result.body.error, /literal credential/);
  assert.equal((await send("GET", "/api/replay/state")).body.state.cassette, "Travel search with polling");
});

test("replay state names the exchanges of whichever cassette is loaded", async (t) => {
  const send = await start(t);
  const builtIn = (await send("GET", "/api/replay/state")).body.state;
  assert.deepEqual(builtIn.exchanges.map((exchange) => exchange.id), ["create-search", "poll-search-one", "poll-search-two"]);
  assert.deepEqual(builtIn.exchanges[0], { id: "create-search", name: "Create travel search", delayMs: 140 });

  const raw = await fixture("published-cassette");
  raw.name = "Loaded by another client";
  raw.exchanges = [raw.exchanges[0]];
  raw.exchanges[0].id = "other-start";
  raw.exchanges[0].response.delay = { mode: "fixed", ms: 25 };
  assert.equal((await send("POST", "/api/replay/load", { body: { cassette: raw } })).status, 200);
  const other = (await send("GET", "/api/replay/state")).body.state;
  assert.equal(other.cassette, "Loaded by another client");
  assert.deepEqual(other.exchanges, [{ id: "other-start", name: "Create travel search", delayMs: 25 }]);
});

test("replays the published journey over HTTP with recorded delays", async (t) => {
  const send = await start(t);
  assert.equal((await send("POST", "/api/replay/reset")).status, 200);
  const created = await send("POST", "/replay/sessions", { body: { origin: "MEL", destination: "HBA", token: "synthetic-client-value" } });
  assert.equal(created.status, 202);
  assert.equal(created.headers["x-api-tapedeck-exchange"], "create-search");
  assert.equal(created.headers["x-api-tapedeck-delay-ms"], "140");
  assert.deepEqual(created.body, { sessionId: "session-demo-001", status: "searching", generatedAt: "2026-07-24T00:00:00.000Z" });
  assert.equal((await send("GET", "/replay/sessions/session-demo-001?attempt=1")).status, 200);
  const final = await send("GET", "/replay/sessions/session-demo-001?attempt=2");
  assert.equal(final.body.itinerary.priceAud, 189);
  const finished = await send("GET", "/replay/sessions/session-demo-001?attempt=3");
  assert.equal(finished.status, 409);
  assert.equal(finished.body.upstreamContacted, false);
});

test("refuses requests addressed to a foreign host name", async (t) => {
  const send = await start(t);
  for (const path of ["/", "/api/replay/state", "/replay/sessions"]) {
    const result = await send("GET", path, { headers: { host: "attacker.example:4193" } });
    assert.equal(result.status, 403, path);
  }
});

test("refuses cross-site calls that could change replay state", async (t) => {
  const send = await start(t);
  const raw = await fixture("published-cassette");
  raw.name = "Swapped by another site";
  const crossOrigin = await send("POST", "/api/replay/load", { body: JSON.stringify({ cassette: raw }), headers: { "content-type": "text/plain", origin: "https://attacker.example" } });
  assert.equal(crossOrigin.status, 403);
  const plainText = await send("POST", "/api/replay/load", { body: JSON.stringify({ cassette: raw }), headers: { "content-type": "text/plain" } });
  assert.equal(plainText.status, 415);
  const embedded = await send("GET", "/replay/sessions/session-demo-001?attempt=1", { headers: { "sec-fetch-site": "cross-site" } });
  assert.equal(embedded.status, 403);
  const foreignReplay = await send("POST", "/replay/sessions", { body: { origin: "MEL", destination: "HBA" }, headers: { origin: "https://attacker.example" } });
  assert.equal(foreignReplay.status, 403);
  const state = (await send("GET", "/api/replay/state")).body.state;
  assert.equal(state.cassette, "Travel search with polling");
  assert.equal(state.history.length, 0);
});

test("accepts same-origin API calls and loopback replay origins", async (t) => {
  const send = await start(t);
  assert.equal((await send("GET", "/")).status, 200);
  const sameOrigin = await send("POST", "/api/replay/reset", { body: {}, headers: { origin: `http://127.0.0.1:${send.port}` } });
  assert.equal(sameOrigin.status, 200);
  const otherLocalPort = await send("POST", "/api/replay/reset", { body: {}, headers: { origin: "http://127.0.0.1:5173" } });
  assert.equal(otherLocalPort.status, 403);
  const replay = await send("POST", "/replay/sessions", { body: { origin: "MEL", destination: "HBA" }, headers: { origin: "http://localhost:5173" } });
  assert.equal(replay.status, 202);
});

test("malformed percent-encoding is answered with a diagnostic, not a server error", async (t) => {
  const send = await start(t);
  const result = await send("GET", "/replay/sessions/%E0%A4%A?attempt=1");
  assert.equal(result.status, 409);
  assert.equal(result.body.upstreamContacted, false);
});

test("a JSON body sent with a charset still matches a plain JSON content type", async (t) => {
  const send = await start(t);
  const created = await send("POST", "/replay/sessions", { body: JSON.stringify({ origin: "MEL", destination: "HBA" }), headers: { "content-type": "application/json; charset=utf-8" } });
  assert.equal(created.status, 202);
});

test("oversized request bodies are refused with 413", async (t) => {
  const send = await start(t);
  const result = await send("POST", "/api/replay/reset", { body: JSON.stringify({ padding: "x".repeat(2_048) }), headers: { "content-type": "application/json" } });
  assert.equal(result.status, 413);
  assert.match(result.body.error, /exceeds 1024 bytes/);
});

test("a reset during a deliberate delay answers 409 and leaves the replay at the start", async (t) => {
  const send = await start(t);
  const pending = send("POST", "/replay/sessions", { body: { origin: "MEL", destination: "HBA" } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal((await send("POST", "/api/replay/reset")).status, 200);
  const interrupted = await pending;
  assert.equal(interrupted.status, 409);
  assert.match(interrupted.body.error, /reset or reloaded during the deliberate delay/);
  assert.equal((await send("GET", "/api/replay/state")).body.state.cursor, 0);
});

test("a client that disconnects during a delay does not consume the exchange", async (t) => {
  const send = await start(t);
  const abandoned = httpRequest({ host: "127.0.0.1", port: send.port, method: "POST", path: "/replay/sessions", agent: false, headers: { "content-type": "application/json" } });
  abandoned.on("error", () => {});
  abandoned.end(JSON.stringify({ origin: "MEL", destination: "HBA" }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  abandoned.destroy();
  await new Promise((resolve) => setTimeout(resolve, 30));
  const state = (await send("GET", "/api/replay/state")).body.state;
  assert.equal(state.cursor, 0);
  assert.equal(state.activeDelay, null);
  assert.equal((await send("POST", "/replay/sessions", { body: { origin: "MEL", destination: "HBA" } })).status, 202);
});

test("replay keeps a recorded JSON content type and falls back to application/json otherwise", async (t) => {
  const send = await start(t);
  const raw = await fixture("published-cassette");
  raw.exchanges[0].response.headers["content-type"] = "application/problem+json";
  raw.exchanges[1].response.headers["content-type"] = "text/html";
  assert.equal((await send("POST", "/api/replay/load", { body: { cassette: raw } })).status, 200);
  const created = await send("POST", "/replay/sessions", { body: { origin: "MEL", destination: "HBA" } });
  assert.equal(created.headers["content-type"], "application/problem+json");
  const polled = await send("GET", "/replay/sessions/session-demo-001?attempt=1");
  assert.equal(polled.headers["content-type"], "application/json; charset=utf-8");
});
