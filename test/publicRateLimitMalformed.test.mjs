import assert from "node:assert/strict";
import test from "node:test";
import { enforcePublicRateLimit } from "../src/public/rateLimit.ts";

// Wave 117 regression: a malformed first-stage binding outcome (success is not a
// boolean) must fail closed with UNAVAILABLE and must not reach the strict
// Durable Object limiter. On unpatched main a truthy non-boolean such as the
// string "false" passes the first gate.

function makeEnv(outcome, calls) {
	return {
		PUBLIC_RATE_LIMITER: {
			limit: async () => outcome,
		},
		PUBLIC_RATE_LIMIT_DO: {
			idFromName: (name) => name,
			get: () => ({
				take: () => {
					calls.do += 1;
					return { allowed: true, remaining: 9, retryAfter: 0 };
				},
			}),
		},
	};
}

const request = new Request("https://mcp.adplist.org/public", {
	headers: { "CF-Connecting-IP": "203.0.113.7" },
});

for (const bad of ["false", "true", 0, 1, null, undefined, {}, []]) {
	test(`malformed binding success ${JSON.stringify(bad) ?? "undefined"} fails closed with UNAVAILABLE`, async () => {
		const calls = { do: 0 };
		const env = makeEnv({ success: bad }, calls);
		await assert.rejects(
			enforcePublicRateLimit(env, request, {}),
			(error) => error?.code === "UNAVAILABLE",
			`expected UNAVAILABLE for success=${JSON.stringify(bad) ?? "undefined"}`,
		);
		assert.equal(calls.do, 0, "strict limiter must not be consulted after a malformed binding outcome");
	});
}

test("boolean success true still passes to the strict limiter", async () => {
	const calls = { do: 0 };
	await enforcePublicRateLimit(makeEnv({ success: true }, calls), request, {});
	assert.equal(calls.do, 1);
});

test("boolean success false is still RATE_LIMITED", async () => {
	const calls = { do: 0 };
	await assert.rejects(
		enforcePublicRateLimit(makeEnv({ success: false }, calls), request, {}),
		(error) => error?.code === "RATE_LIMITED",
	);
	assert.equal(calls.do, 0);
});
