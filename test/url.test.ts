import assert from "node:assert/strict";
import { test } from "node:test";
import { appendApiPath, chatEndpoint, hostBaseUrl, modelsEndpoint, parseBaseUrl, requiresHttpRiskConfirmation, isLoopbackHost } from "../src/core/url.ts";

test("parseBaseUrl normalizes trailing slash and preserves path prefix", () => {
  const parsed = parseBaseUrl(" https://Relay.Example.com:8443/openai/v1/ ");
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.value.baseUrl, "https://relay.example.com:8443/openai/v1");
  assert.equal(parsed.value.hostname, "relay.example.com");
  assert.equal(parsed.value.host, "relay.example.com:8443");
});

test("parseBaseUrl rejects credentials, query, fragment, non-http and whitespace", () => {
  assert.equal(parseBaseUrl("").ok, false);
  assert.equal(parseBaseUrl("ftp://example.com").ok, false);
  assert.equal(parseBaseUrl("https://user:pass@example.com/v1").ok, false);
  assert.equal(parseBaseUrl("https://user@example.com/v1").ok, false);
  assert.equal(parseBaseUrl("https://example.com/v1?key=1").ok, false);
  assert.equal(parseBaseUrl("https://example.com/v1#frag").ok, false);
  assert.equal(parseBaseUrl("https://example.com/a b").ok, false);
  assert.equal(parseBaseUrl("not a url").ok, false);
  assert.equal(parseBaseUrl("http://localhost:8080/v1").ok, true);
});

test("loopback HTTP is allowed without warning; other HTTP requires confirmation", () => {
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("[::1]"), true);
  assert.equal(isLoopbackHost("127.0.0.2"), false);
  assert.equal(requiresHttpRiskConfirmation("http://localhost:1234/v1"), false);
  assert.equal(requiresHttpRiskConfirmation("http://127.0.0.1/v1"), false);
  assert.equal(requiresHttpRiskConfirmation("http://[::1]:8080/v1"), false);
  assert.equal(requiresHttpRiskConfirmation("http://relay.example.com/v1"), true);
  assert.equal(requiresHttpRiskConfirmation("https://relay.example.com/v1"), false);
});

test("endpoint building keeps sub-path and avoids duplicate version segment", () => {
  assert.equal(
    chatEndpoint("https://r.example.com/prefix/v1", "openai-completions", "gpt-4o"),
    "https://r.example.com/prefix/v1/chat/completions",
  );
  assert.equal(
    chatEndpoint("https://r.example.com/prefix/v1", "openai-responses", "gpt-4o"),
    "https://r.example.com/prefix/v1/responses",
  );
  assert.equal(
    chatEndpoint("https://r.example.com/prefix", "openai-completions", "gpt-4o"),
    "https://r.example.com/prefix/v1/chat/completions",
  );
  assert.equal(
    modelsEndpoint("https://r.example.com/prefix/v1", "openai-completions"),
    "https://r.example.com/prefix/v1/models",
  );
  assert.equal(
    chatEndpoint("https://api.anthropic.com", "anthropic-messages", "claude-sonnet-4"),
    "https://api.anthropic.com/v1/messages",
  );
  assert.equal(
    chatEndpoint("https://r.example.com/proxy/v1", "anthropic-messages", "claude-sonnet-4"),
    "https://r.example.com/proxy/v1/messages",
  );
  assert.equal(
    modelsEndpoint("https://generativelanguage.googleapis.com", "google-generative-ai"),
    "https://generativelanguage.googleapis.com/v1beta/models",
  );
  assert.equal(
    chatEndpoint("https://r.example.com/prefix/v1beta", "google-generative-ai", "gemini-2.5-pro"),
    "https://r.example.com/prefix/v1beta/models/gemini-2.5-pro:generateContent",
  );
  assert.equal(
    chatEndpoint("https://r.example.com/prefix", "google-generative-ai", "models/gemini-2.5-pro"),
    "https://r.example.com/prefix/v1beta/models/gemini-2.5-pro:generateContent",
  );
  assert.equal(
    appendApiPath("https://r.example.com/api/v2", "openai-completions", "models"),
    "https://r.example.com/api/v2/models",
  );
});

test("hostBaseUrl matches each host SDK URL builder and avoids duplicate version segments", () => {
  assert.equal(hostBaseUrl("https://r.example.com/prefix", "openai-completions"), "https://r.example.com/prefix/v1");
  assert.equal(hostBaseUrl("https://r.example.com/prefix/v1", "openai-completions"), "https://r.example.com/prefix/v1");
  assert.equal(hostBaseUrl("https://r.example.com/prefix/v2", "openai-responses"), "https://r.example.com/prefix/v2");
  assert.equal(hostBaseUrl("https://r.example.com/prefix", "google-generative-ai"), "https://r.example.com/prefix/v1beta");
  assert.equal(hostBaseUrl("https://r.example.com/prefix/v1beta", "google-generative-ai"), "https://r.example.com/prefix/v1beta");
  assert.equal(hostBaseUrl("https://r.example.com/prefix/v1", "anthropic-messages"), "https://r.example.com/prefix");
  assert.equal(hostBaseUrl("https://api.anthropic.com", "anthropic-messages"), "https://api.anthropic.com");
  assert.equal(
    `${hostBaseUrl("https://r.example.com/prefix/v1", "anthropic-messages")}/v1/messages`,
    chatEndpoint("https://r.example.com/prefix/v1", "anthropic-messages", "m"),
  );
  assert.equal(
    `${hostBaseUrl("https://r.example.com/prefix", "google-generative-ai")}/models/m:generateContent`,
    chatEndpoint("https://r.example.com/prefix", "google-generative-ai", "m"),
  );
});
