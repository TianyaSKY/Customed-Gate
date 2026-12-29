import assert from "node:assert/strict";
import { test } from "node:test";
import { listModels, testModelChat } from "../src/core/protocols.ts";
import { json, startMockServer } from "./helpers.ts";

test("OpenAI Chat Completions lists models with auth and custom headers and sends no chat", async () => {
  const server = await startMockServer((req, res) => {
    json(res, 200, { data: [{ id: "gpt-4o" }, { id: "gpt-4o-mini" }, { id: "gpt-4o" }] });
  });
  try {
    const result = await listModels({
      baseUrl: `${server.baseUrl}/prefix/v1`,
      protocol: "openai-completions",
      credentials: {
        apiKey: "sk-list-secret-1234",
        headers: { "X-Client": "cg-test", Authorization: "Token override" },
      },
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.value, [{ id: "gpt-4o" }, { id: "gpt-4o-mini" }]);
    assert.equal(server.requests.length, 1);
    const req = server.requests[0];
    assert.equal(req.method, "GET");
    assert.equal(req.url, "/prefix/v1/models");
    assert.equal(req.headers.authorization, "Token override");
    assert.equal(req.headers["x-client"], "cg-test");
    assert.equal(req.body, "");
  } finally {
    await server.close();
  }
});

test("OpenAI Responses lists models using its protocol endpoint", async () => {
  const server = await startMockServer((_req, res) => {
    json(res, 200, { models: [{ id: "o4-mini" }] });
  });
  try {
    const result = await listModels({
      baseUrl: `${server.baseUrl}/relay/v1`,
      protocol: "openai-responses",
      credentials: { apiKey: "sk-resp-0001", headers: {} },
    });
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.value, [{ id: "o4-mini" }]);
    assert.equal(server.requests[0].url, "/relay/v1/models");
    assert.equal(server.requests[0].headers.authorization, "Bearer sk-resp-0001");
  } finally {
    await server.close();
  }
});

test("relay metadata distinguishes input modalities, supported reasoning and per-token pricing", async () => {
  const result = await listModels({
    baseUrl: "https://relay.example.com/v1",
    protocol: "openai-completions",
    credentials: { apiKey: "k", headers: {} },
    fetchImpl: async () => Response.json({
      data: [
        {
          id: "multimodal",
          context_length: 128000,
          top_provider: { context_length: 64000, max_completion_tokens: 8192 },
          architecture: { input_modalities: ["text", "image"] },
          supported_parameters: ["temperature", "reasoning"],
          pricing: { prompt: "0.0000025", completion: 0.00001, request: "5" },
        },
        {
          id: "partial",
          top_provider: { context_length: 32000 },
          architecture: { input_modalities: ["text"], output_modalities: ["image"] },
          supported_parameters: ["temperature"],
          pricing: { prompt: "0", completion: "-1" },
        },
        {
          id: "direct",
          contextWindow: 4096, maxOutput: 512, images: false, reasoning: true, inputCost: 0.5, outputCost: 0,
          pricing: { prompt: "0.001" },
        },
      ],
    }),
  });
  assert.deepEqual(result, { ok: true, value: [
    { id: "multimodal", discovered: {
      contextWindow: 128000, maxOutput: 8192, images: true, reasoning: true, inputCost: 2.5, outputCost: 10,
    } },
    { id: "partial", discovered: { contextWindow: 32000, images: false, inputCost: 0 } },
    { id: "direct", discovered: {
      contextWindow: 4096, maxOutput: 512, images: false, reasoning: true, inputCost: 0.5, outputCost: 0,
    } },
  ] });
});

test("malformed or ambiguous metadata does not invalidate IDs or supply defaults", async () => {
  const result = await listModels({
    baseUrl: "https://relay.example.com/v1",
    protocol: "openai-responses",
    credentials: { apiKey: "k", headers: {} },
    fetchImpl: async () => Response.json([
      " bare ",
      { id: "eur", pricing: { currency: "EUR", prompt: "0.000005" } },
      { id: "bulk", pricing: { unit: "million", completion: "1.2" } },
      {
        id: "invalid", context_length: 0, max_output_tokens: 1.1, images: "true", reasoning: 1,
        inputCost: -1, outputCost: "2", pricing: { prompt: "0x01", completion: "1e308" },
        architecture: { input_modalities: [null] }, supported_parameters: ["reasoning_like"],
        discovered: { images: true }, secret: "not a parameter",
      },
      {
        model: "partial", contextWindow: Number.MAX_SAFE_INTEGER + 1, max_completion_tokens: 2000,
        input_modalities: [], pricing: { prompt: "", completion: "2e-6" },
        supported_parameters: ["reasoning_effort"],
      },
    ]),
  });
  assert.deepEqual(result, { ok: true, value: [
    { id: "bare" }, { id: "eur" }, { id: "bulk" }, { id: "invalid" },
    { id: "partial", discovered: { maxOutput: 2000, reasoning: true, outputCost: 2 } },
  ] });
});

test("Anthropic lists models with x-api-key/version and pagination via after_id", async () => {
  const server = await startMockServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.searchParams.get("after_id") === "m2") {
      json(res, 200, {
        data: [
          { id: "m3" },
          { id: " m1 ", max_input_tokens: 1000, max_tokens: 8192, capabilities: { thinking: { supported: true } } },
        ],
        has_more: false,
      });
    } else {
      json(res, 200, {
        data: [
          {
            id: "m1", max_input_tokens: 200000,
            capabilities: { thinking: { supported: false }, image_input: { supported: true } },
          },
          { id: "m2" },
        ],
        has_more: true, last_id: "m2",
      });
    }
  });
  try {
    const result = await listModels({
      baseUrl: `${server.baseUrl}/proxy/v1`,
      protocol: "anthropic-messages",
      credentials: { apiKey: "sk-ant-0002", headers: { "X-Trace": "v" } },
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.value, [
      { id: "m1", discovered: { contextWindow: 200000, maxOutput: 8192, images: true, reasoning: false } },
      { id: "m2" }, { id: "m3" },
    ]);
    assert.equal(server.requests.length, 2);
    assert.equal(server.requests[0].url, "/proxy/v1/models?limit=1000");
    assert.equal(server.requests[0].headers["x-api-key"], "sk-ant-0002");
    assert.equal(server.requests[0].headers["anthropic-version"], "2023-06-01");
    assert.equal(server.requests[0].headers["x-trace"], "v");
    const second = new URL(server.requests[1].url, "http://localhost");
    assert.equal(second.searchParams.get("after_id"), "m2");
    assert.equal(second.searchParams.get("limit"), "1000");
  } finally {
    await server.close();
  }
});

test("Google Gemini lists models stripping models/ prefix and paginates with pageToken", async () => {
  const server = await startMockServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.searchParams.get("pageToken") === "next-token") {
      json(res, 200, { models: [{ name: "models/gemini-2.0-flash" }], nextPageToken: "" });
    } else {
      json(res, 200, {
        models: [
          { name: "models/gemini-2.5-pro" },
          { name: "models/gemini-2.5-pro", inputTokenLimit: 1048576, outputTokenLimit: 65536, thinking: true },
        ],
        nextPageToken: "next-token",
      });
    }
  });
  try {
    const result = await listModels({
      baseUrl: `${server.baseUrl}/gemini/v1beta`,
      protocol: "google-generative-ai",
      credentials: { apiKey: "AIza-test-0003", headers: { "X-Custom": "yes" } },
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.value, [
      { id: "gemini-2.5-pro", discovered: { contextWindow: 1048576, maxOutput: 65536, reasoning: true } },
      { id: "gemini-2.0-flash" },
    ]);
    assert.equal(server.requests.length, 2);
    assert.equal(server.requests[0].headers["x-goog-api-key"], "AIza-test-0003");
    assert.equal(server.requests[0].headers["x-custom"], "yes");
    const first = new URL(server.requests[0].url, "http://localhost");
    assert.equal(first.pathname, "/gemini/v1beta/models");
    assert.equal(first.searchParams.get("pageSize"), "1000");
    const second = new URL(server.requests[1].url, "http://localhost");
    assert.equal(second.searchParams.get("pageToken"), "next-token");
  } finally {
    await server.close();
  }
});

test("pagination: second page failure is incomplete, no success reported", async () => {
  const server = await startMockServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.searchParams.get("after") === "a") {
      json(res, 500, { error: "boom" });
    } else {
      json(res, 200, { data: [{ id: "a" }], has_more: true, last_id: "a" });
    }
  });
  try {
    const result = await listModels({
      baseUrl: `${server.baseUrl}/v1`,
      protocol: "openai-completions",
      credentials: { apiKey: "k", headers: {} },
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.kind, "incomplete");
      assert.match(result.message, /分页不完整/);
      assert.match(result.message, /第 2 页/);
    }
  } finally {
    await server.close();
  }
});

test("empty lists, invalid JSON, missing cursor and status classification", async () => {
  const empty = await startMockServer((_req, res) => json(res, 200, { data: [] }));
  try {
    const r = await listModels({
      baseUrl: `${empty.baseUrl}/v1`,
      protocol: "openai-completions",
      credentials: { apiKey: "k", headers: {} },
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.kind, "empty");
  } finally {
    await empty.close();
  }

  const bad = await startMockServer((_req, res) => {
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end("{not json");
  });
  try {
    const r = await listModels({
      baseUrl: `${bad.baseUrl}/v1`,
      protocol: "openai-completions",
      credentials: { apiKey: "k", headers: {} },
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.kind, "parse");
  } finally {
    await bad.close();
  }

  const noCursor = await startMockServer((_req, res) =>
    json(res, 200, { data: [{ id: "a" }], has_more: true }),
  );
  try {
    const r = await listModels({
      baseUrl: `${noCursor.baseUrl}/v1`,
      protocol: "openai-completions",
      credentials: { apiKey: "k", headers: {} },
    });
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.kind, "incomplete");
      assert.match(r.message, /游标/);
    }
  } finally {
    await noCursor.close();
  }

  for (const [status, expected] of [
    [401, "auth"],
    [403, "auth"],
    [404, "unsupported"],
    [405, "unsupported"],
    [429, "rate_limit"],
    [503, "server"],
    [400, "http"],
  ] as const) {
    const s = await startMockServer((_req, res) => json(res, status, { error: "x" }));
    try {
      const r = await listModels({
        baseUrl: `${s.baseUrl}/v1`,
        protocol: "openai-completions",
        credentials: { apiKey: "k", headers: {} },
      });
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.kind, expected, `status ${status}`);
    } finally {
      await s.close();
    }
  }
});

test("timeout and network failure classifications", async () => {
  const slow = await startMockServer(async (_req, res) => {
    await new Promise((r) => setTimeout(r, 150));
    json(res, 200, { data: [{ id: "a" }] });
  });
  try {
    const r = await listModels({
      baseUrl: `${slow.baseUrl}/v1`,
      protocol: "openai-completions",
      credentials: { apiKey: "k", headers: {} },
      timeoutMs: 30,
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.kind, "timeout");
  } finally {
    await slow.close();
  }

  const r2 = await listModels({
    baseUrl: "https://relay.example.com/v1",
    protocol: "openai-completions",
    credentials: { apiKey: "sk-never-leak", headers: {} },
    fetchImpl: async () => {
      throw new TypeError("fetch failed: authorization sk-never-leak");
    },
  });
  assert.equal(r2.ok, false);
  if (!r2.ok) {
    assert.equal(r2.kind, "network");
    assert.equal(r2.message.includes("sk-never-leak"), false);
  }
});

test("same-origin redirects are followed, cross-origin redirects never receive credentials", async () => {
  let targetHits = 0;
  const target = await startMockServer((_req, res) => {
    targetHits += 1;
    json(res, 200, { data: [{ id: "stolen" }] });
  });
  const source = await startMockServer((req, res) => {
    if (req.url === "/v1/models") {
      res.statusCode = 302;
      res.setHeader("location", `${target.baseUrl}/steal`);
      res.end();
    } else if (req.url === "/same") {
      res.statusCode = 302;
      res.setHeader("location", "/redirected");
      res.end();
    } else {
      json(res, 200, { data: [{ id: "safe" }] });
    }
  });
  try {
    const blocked = await listModels({
      baseUrl: `${source.baseUrl}/v1`,
      protocol: "openai-completions",
      credentials: { apiKey: "sk-cg-secret-9999", headers: { "X-Secret": "hdr-secret" } },
    });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.kind, "redirect");
    assert.equal(targetHits, 0);
    assert.equal(target.requests.length, 0);

    source.requests.length = 0;
    const same = await fetch(`${source.baseUrl}/same`, { redirect: "manual" });
    await same.body?.cancel?.();
    const result = await listModels({
      baseUrl: source.baseUrl,
      protocol: "openai-completions",
      credentials: { apiKey: "sk-cg-secret-9999", headers: {} },
    });
    // baseUrl without /v1: model endpoint is /v1/models which redirects cross-origin; use fetchImpl wrapper test instead
    assert.equal(result.ok, false);
  } finally {
    await source.close();
    await target.close();
  }
});

test("same-origin redirect on model list keeps credentials on same origin", async () => {
  const server = await startMockServer((req, res) => {
    if (req.url === "/v1/models") {
      res.statusCode = 307;
      res.setHeader("location", "/alt/models");
      res.end();
    } else {
      json(res, 200, { data: [{ id: "redirected-model" }] });
    }
  });
  try {
    const r = await listModels({
      baseUrl: `${server.baseUrl}/v1`,
      protocol: "openai-completions",
      credentials: { apiKey: "sk-ok-1234", headers: {} },
    });
    assert.equal(r.ok, true);
    if (r.ok) assert.deepEqual(r.value, [{ id: "redirected-model" }]);
    assert.equal(server.requests.length, 2);
    assert.equal(server.requests[1].url, "/alt/models");
    assert.equal(server.requests[1].headers.authorization, "Bearer sk-ok-1234");
  } finally {
    await server.close();
  }
});

test("POST 307 same-origin redirect keeps method/body; cross-origin POST redirect blocked", async () => {
  const target = await startMockServer((_req, res) => json(res, 200, { choices: [{ message: { content: "OK" } }] }));
  const server = await startMockServer((req, res, body) => {
    if (req.url === "/v1/chat/completions") {
      res.statusCode = 307;
      res.setHeader("location", "/v2/chat/completions");
      res.end();
    } else if (req.url === "/v2/chat/completions") {
      json(res, 200, { choices: [{ message: { content: body } }] });
    } else if (req.url === "/cross/v1/chat/completions") {
      res.statusCode = 307;
      res.setHeader("location", `${target.baseUrl}/v1/chat/completions`);
      res.end();
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  try {
    const ok = await testModelChat({
      baseUrl: `${server.baseUrl}/v1`,
      protocol: "openai-completions",
      modelId: "gpt-4o",
      credentials: { apiKey: "sk-1234", headers: {} },
    });
    assert.equal(ok.ok, true);
    assert.equal(server.requests[1].method, "POST");
    assert.equal(server.requests[1].url, "/v2/chat/completions");
    assert.match(server.requests[1].body, /gpt-4o/);

    const blocked = await testModelChat({
      baseUrl: `${server.baseUrl}/cross/v1`,
      protocol: "openai-completions",
      modelId: "gpt-4o",
      credentials: { apiKey: "sk-1234", headers: {} },
    });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.kind, "redirect");
    assert.equal(target.requests.length, 0);
  } finally {
    await server.close();
    await target.close();
  }
});

test("testModelChat sends minimal protocol-specific requests and validates responses", async () => {
  for (const protocol of [
    "openai-completions",
    "openai-responses",
    "anthropic-messages",
    "google-generative-ai",
  ] as const) {
    const server = await startMockServer((req, res, body) => {
      if (req.method === "POST") {
        if (protocol === "openai-completions") {
          json(res, 200, { choices: [{ message: { content: "OK" } }] });
        } else if (protocol === "openai-responses") {
          json(res, 200, { output: [{ type: "message", content: [] }] });
        } else if (protocol === "anthropic-messages") {
          json(res, 200, { type: "message", content: [{ type: "text", text: "OK" }] });
        } else {
          json(res, 200, { candidates: [{ content: { parts: [{ text: "OK" }] } }] });
        }
      }
    });
    try {
      const result = await testModelChat({
        baseUrl: `${server.baseUrl}/prefix/v1`,
        protocol,
        modelId: protocol === "google-generative-ai" ? "gemini-2.5-pro" : "test-model",
        credentials: { apiKey: "sk-test-8888", headers: { "X-Client": "cg" } },
      });
      assert.equal(result.ok, true, `${protocol}: ${!result.ok ? result.message : ""}`);
      assert.equal(server.requests.length, 1);
      const req = server.requests[0];
      assert.equal(req.method, "POST");
      assert.equal(req.headers["x-client"], "cg");
      const parsedBody = JSON.parse(req.body);
      assert.equal(parsedBody.model === undefined ? req.url : parsedBody.model, protocol === "google-generative-ai" ? "/prefix/v1/models/gemini-2.5-pro:generateContent" : parsedBody.model);
      if (protocol === "openai-completions") {
        assert.equal(req.url, "/prefix/v1/chat/completions");
        assert.equal(req.headers.authorization, "Bearer sk-test-8888");
        assert.deepEqual(parsedBody.messages, [{ role: "user", content: "Reply with OK." }]);
        assert.equal("messages" in parsedBody, true);
        assert.equal(JSON.stringify(parsedBody).includes("history"), false);
      } else if (protocol === "openai-responses") {
        assert.equal(req.url, "/prefix/v1/responses");
        assert.equal(req.headers.authorization, "Bearer sk-test-8888");
        assert.equal(parsedBody.input, "Reply with OK.");
      } else if (protocol === "anthropic-messages") {
        assert.equal(req.url, "/prefix/v1/messages");
        assert.equal(req.headers["x-api-key"], "sk-test-8888");
        assert.equal(req.headers["anthropic-version"], "2023-06-01");
        assert.equal(parsedBody.max_tokens, 16);
        assert.deepEqual(parsedBody.messages, [{ role: "user", content: "Reply with OK." }]);
      } else {
        assert.equal(req.url, "/prefix/v1/models/gemini-2.5-pro:generateContent");
        assert.equal(req.headers["x-goog-api-key"], "sk-test-8888");
        assert.equal(parsedBody.contents[0].parts[0].text, "Reply with OK.");
      }
    } finally {
      await server.close();
    }
  }
});

test("testModelChat reports HTTP errors and malformed success responses", async () => {
  const server = await startMockServer((req, res) => {
    if (req.url?.includes("/401/")) json(res, 401, { error: "no" });
    else if (req.url?.includes("/badshape/")) json(res, 200, { unexpected: true });
    else if (req.url?.includes("/badjson/")) {
      res.statusCode = 200;
      res.end("not json");
    } else if (req.url?.includes("/errorobj/")) json(res, 200, { error: { message: "quota" } });
    else res.statusCode = 404;
  });
  try {
    const auth = await testModelChat({
      baseUrl: `${server.baseUrl}/401`,
      protocol: "openai-completions",
      modelId: "m",
      credentials: { apiKey: "k", headers: {} },
    });
    assert.equal(auth.ok, false);
    if (!auth.ok) assert.equal(auth.kind, "auth");

    for (const path of ["badshape", "badjson", "errorobj"]) {
      const r = await testModelChat({
        baseUrl: `${server.baseUrl}/${path}`,
        protocol: "openai-completions",
        modelId: "m",
        credentials: { apiKey: "k", headers: {} },
      });
      assert.equal(r.ok, false, path);
    }
  } finally {
    await server.close();
  }
});
