import test from "node:test";
import assert from "node:assert/strict";
import worker from "./worker.js";

const origin = "https://nekosuzuki0508.github.io";

function createData() {
  return {
    w: 0,
    r: Array.from({ length: 100 }, (_, index) => index + 1),
    b: Array.from({ length: 20 }, (_, index) => index + 1),
    p: Array.from({ length: 20 }, (_, index) => index + 21),
    y: Array.from({ length: 20 }, (_, index) => index + 41),
    g: Array.from({ length: 20 }, (_, index) => index + 61),
    o: Array.from({ length: 20 }, (_, index) => index + 81),
    position: 0
  };
}

function createEnv() {
  const records = new Map();
  return {
    SAVES: {
      async put(key, value) { records.set(key, value); },
      async get(key) { return records.get(key) ?? null; }
    }
  };
}

function assertCors(response) {
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
}

test("preflight allows GitHub Pages to POST JSON", async () => {
  const response = await worker.fetch(new Request("https://worker.test/api/save", {
    method: "OPTIONS",
    headers: {
      Origin: origin,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type"
    }
  }), {});

  assert.equal(response.status, 204);
  assertCors(response);
  assert.match(response.headers.get("Access-Control-Allow-Methods"), /POST/);
  assert.match(response.headers.get("Access-Control-Allow-Headers"), /Content-Type/i);
});

test("save response includes CORS and returns a usable save ID", async () => {
  const response = await worker.fetch(new Request("https://worker.test/api/save", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify(createData())
  }), createEnv());

  assert.equal(response.status, 201);
  assertCors(response);
  assert.match((await response.json()).id, /^[a-f0-9]{32}$/);
});

test("load and error responses also include CORS", async () => {
  const env = createEnv();
  const saveResponse = await worker.fetch(new Request("https://worker.test/api/save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(createData())
  }), env);
  const { id } = await saveResponse.json();

  const loadResponse = await worker.fetch(new Request(`https://worker.test/api/load/${id}`, {
    headers: { Origin: origin }
  }), env);
  assert.equal(loadResponse.status, 200);
  assertCors(loadResponse);

  const missingResponse = await worker.fetch(new Request("https://worker.test/api/load/00000000000000000000000000000000", {
    headers: { Origin: origin }
  }), env);
  assert.equal(missingResponse.status, 404);
  assertCors(missingResponse);
});

test("misconfigured KV errors still include CORS", async () => {
  const response = await worker.fetch(new Request("https://worker.test/api/save", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify(createData())
  }), {});

  assert.equal(response.status, 500);
  assertCors(response);
});

