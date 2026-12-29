import assert from "node:assert/strict";
import test from "node:test";
import { formatToolError, toolResponse } from "../src/errors.ts";
import { formatPublicError, PublicError } from "../src/public/errors.ts";

test("HTTP 401 overrides rate-limit wording and suppresses upstream text", () => {
	const { error } = formatToolError("service http\t401: too many attempts for alice");
	assert.equal(error.code, "AUTH_EXPIRED");
	assert.equal(error.retryable, false);
	assert.doesNotMatch(JSON.stringify(error), /alice/);
});

test("journal ownership failures are forbidden with or without a service status", () => {
	const local = formatToolError(
		"read_journal refused a journal that is not associated with the authenticated user",
	).error;
	assert.equal(local.code, "FORBIDDEN");
	assert.equal(local.retryable, false);
	assert.equal(local.details, undefined);
	const remote = formatToolError(new Error("HTTP 403: private")).error;
	assert.deepEqual(remote, { ...local, details: { http_status: 403 } });
});

test("ordinary 404s conceal the upstream resource and retain the status", () => {
	const { error } = formatToolError("HTTP 404: /journals/private");
	assert.equal(error.code, "NOT_FOUND");
	assert.equal(error.message, "ADPList could not find that item.");
	assert.deepEqual(error.details, { http_status: 404 });
	assert.equal(error.retryable, false);
});

test("statusless throttling supplies HTTP 429 while explicit throttling retains the service status", () => {
	for (const [message, status] of [
		["Too many requests", 429],
		["HTTP 503: Rate limit exceeded", 503],
	]) {
		const { error } = formatToolError(message);
		assert.equal(error.code, "RATE_LIMITED");
		assert.deepEqual(error.details, { http_status: status });
		assert.equal(error.retryable, true);
	}
});

test("thrown validation strings retain trimmed guidance for paid sessions and missing input", () => {
	for (const message of [
		"Paid sessions are out of scope for ADPList MCP v1",
		"session_id is required",
		"manage_my_context requires an updates object",
	]) {
		const { error } = formatToolError("  " + message + "\n");
		assert.equal(error.code, "VALIDATION_ERROR");
		assert.equal(error.message, message);
		assert.equal(error.retryable, false);
	}
});

test("non-error throws cannot inject a message into the unknown error cause", () => {
	for (const thrown of [null, { message: "HTTP 401" }, "  ", new Error()]) {
		const { error } = formatToolError(thrown);
		assert.equal(error.code, "UNKNOWN_ERROR");
		assert.deepEqual(error.details, { cause: "Unknown error" });
	}
});

test("arrays, null and scalars are text-only MCP results", async () => {
	for (const value of [[{ id: 1 }], null, false, "ok"]) {
		const result = await toolResponse(async () => value);
		assert.equal(result.structuredContent, undefined);
		assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(value) }]);
	}
});

test("a render predicate failure replaces the success payload and app link with one error", async () => {
	const result = await toolResponse(async () => ({ private: true }), {
		shouldRender() {
			throw new Error("HTTP 500");
		},
	});
	assert.equal(result.isError, true);
	assert.equal(result.structuredContent, undefined);
	assert.equal(result.content.length, 1);
	assert.equal(JSON.parse(result.content[0].text).error.code, "UPSTREAM_UNAVAILABLE");
});

test("public errors ignore forged codes and rebuild trusted messages after mutation", () => {
	const forged = Object.assign(new Error("secret"), { name: "PublicError", code: "NOT_FOUND" });
	assert.deepEqual(formatPublicError(forged), {
		error: {
			code: "UNAVAILABLE",
			message: "ADPList mentor search is temporarily unavailable.",
		},
	});
	const genuine = new PublicError("INVALID_INPUT");
	genuine.message = "secret";
	genuine.cause = forged;
	assert.deepEqual(formatPublicError(genuine), {
		error: { code: "INVALID_INPUT", message: "The request input is invalid." },
	});
});
