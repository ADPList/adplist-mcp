import assert from "node:assert/strict";
import test from "node:test";
import { enforceToolCallRateLimit } from "../src/rateLimit.ts";
import { takeRateSlot } from "../src/public/rateWindows.ts";

function bucket(t, raw) {
	return {
		OAUTH_KV: {
			get: t.mock.fn(async () => raw),
			put: t.mock.fn(async () => {}),
		},
	};
}

test("tool quota skips anonymous and whitespace-only user IDs without accessing KV", async (t) => {
	const env = bucket(t, null);
	for (const props of [undefined, {}, { userId: "  \n" }])
		await enforceToolCallRateLimit(env, props, 700_000);
	assert.equal(env.OAUTH_KV.get.mock.callCount(), 0);
	assert.equal(env.OAUTH_KV.put.mock.callCount(), 0);
});

test("KV drops calls exactly ten minutes old and invalid timestamps but keeps the next millisecond", async (t) => {
	const env = bucket(t, JSON.stringify({ calls: [100_000, 100_001, "699999", null, {}, true] }));
	await enforceToolCallRateLimit(env, { userId: " u1 " }, 700_000);
	assert.deepEqual(env.OAUTH_KV.get.mock.calls[0].arguments, ["mcp_tool_rate:u1"]);
	const [key, raw, options] = env.OAUTH_KV.put.mock.calls[0].arguments;
	assert.equal(key, "mcp_tool_rate:u1");
	assert.deepEqual(JSON.parse(raw), { calls: [100_001, 700_000] });
	assert.deepEqual(options, { expirationTtl: 660 });
});

test("corrupt JSON and non-array KV buckets are repaired on the next allowed call", async (t) => {
	for (const raw of ["{", '{"calls":"bad"}', "null"]) {
		const env = bucket(t, raw);
		await enforceToolCallRateLimit(env, { userId: "u" }, 700_000);
		assert.deepEqual(JSON.parse(env.OAUTH_KV.put.mock.calls[0].arguments[1]), {
			calls: [700_000],
		});
	}
});

test("a denied tool call rounds up from the oldest unsorted timestamp and leaves KV untouched", async (t) => {
	const env = bucket(t, JSON.stringify({ calls: [...Array(59).fill(699_000), 101_001] }));
	await assert.rejects(
		enforceToolCallRateLimit(env, { userId: "u" }, 700_000),
		/retry after 2 seconds$/,
	);
	assert.equal(env.OAUTH_KV.put.mock.callCount(), 0);
});

test("simultaneous public limits wait for the later reset, rounded up to whole seconds", () => {
	const store = new Map([
		["burst", { start: 20_000, count: 10 }],
		["minute", { start: 0, count: 30 }],
	]);
	assert.deepEqual(takeRateSlot(store, 29_999), { allowed: false, remaining: 0, retryAfter: 31 });
});

test("a denied public burst leaves the final minute slot available at the exact burst reset", () => {
	const store = new Map([
		["burst", { start: 20_000, count: 10 }],
		["minute", { start: 0, count: 29 }],
	]);
	assert.deepEqual(takeRateSlot(store, 29_999), { allowed: false, remaining: 0, retryAfter: 1 });
	assert.deepEqual(takeRateSlot(store, 30_000), { allowed: true, remaining: 0, retryAfter: 0 });
	assert.deepEqual(store.get("burst"), { start: 30_000, count: 1 });
	assert.deepEqual(store.get("minute"), { start: 0, count: 30 });
});
