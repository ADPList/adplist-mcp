import assert from "node:assert/strict";
import test from "node:test";
import { sendOtp, verifyOtp } from "../src/adplistAuth.ts";
import {
	accessTokenExpiresAt,
	AuthExpiredError,
	ensureFreshAdplistProps,
	refreshAdplistToken,
	UpstreamRefreshError,
} from "../src/adplistTokenRefresh.ts";

const auth = { AUTH_SERVICE_URL: "https://auth.example/" };
const challenge = { code: "012345", cognitoUserId: "user", session: "initial" };

test("login rejects incomplete challenge identities and discards non-string challenge names", async (t) => {
	const replies = [
		{ userId: "u", session: 1 },
		{ userId: null, session: "s" },
		{ userId: "u", session: "s", challengeName: 42 },
	];
	t.mock.method(globalThis, "fetch", async () => Response.json(replies.shift()));
	await assert.rejects(sendOtp(auth, "a@example.com"), /did not return a challenge session/);
	await assert.rejects(sendOtp(auth, "a@example.com"), /did not return a challenge session/);
	assert.deepEqual(await sendOtp(auth, "a@example.com"), {
		session: "s",
		cognitoUserId: "u",
		challengeName: undefined,
	});
});

test("expired code takes precedence over a replacement session on 401", async (t) => {
	t.mock.method(globalThis, "fetch", async () =>
		Response.json({ code: "CODE_EXPIRED", session: "new" }, { status: 401 }),
	);
	assert.deepEqual(await verifyOtp(auth, challenge), { kind: "expired" });
});

test("empty or non-string 401 sessions and blocked challenges cannot be retried as wrong codes", async (t) => {
	for (const [status, session] of [
		[401, ""],
		[401, 123],
		[403, "new"],
	]) {
		const mock = t.mock.method(globalThis, "fetch", async () =>
			Response.json({ session }, { status }),
		);
		assert.deepEqual(await verifyOtp(auth, challenge), { kind: "failed" });
		mock.mock.restore();
	}
});

test("verification fails closed on transport errors, non-JSON, null and invalid success tokens", async (t) => {
	const replies = [
		new Response("oops"),
		Response.json(null),
		Response.json({ accessToken: 0 }),
		Response.json({ accessToken: "" }),
	];
	t.mock.method(globalThis, "fetch", async () => {
		if (!replies.length) throw new Error("offline");
		return replies.shift();
	});
	for (let i = 0; i < 5; i++)
		assert.deepEqual(await verifyOtp(auth, challenge), { kind: "failed" });
});

test("verification falls back to the challenge identity and ignores malformed refresh tokens", async (t) => {
	t.mock.method(globalThis, "fetch", async () =>
		Response.json({ accessToken: "oid", id: "", refreshToken: {} }),
	);
	assert.deepEqual(await verifyOtp(auth, challenge), {
		kind: "verified",
		userId: "user",
		accessToken: "oid",
		refreshToken: undefined,
	});
});

test("JWT expiration parsing ignores malformed payloads and numeric strings", () => {
	for (const token of ["a.!!!.b", "a.eA.b", "a.bnVsbA.b", "a.eyJleHAiOiIxMjMifQ.b"])
		assert.equal(accessTokenExpiresAt(token), undefined);
	assert.equal(accessTokenExpiresAt("a.eyJleHAiOjEyM30.b"), 123);
});

const now = 1_700_000_000;
function refreshFixture(t, fetch) {
	t.mock.timers.enable({ apis: ["Date"], now: now * 1000 });
	const request = t.mock.method(globalThis, "fetch", fetch);
	const env = { ...auth, OAUTH_KV: new Map() };
	const props = {
		userId: "u",
		mcpClientId: "client",
		cognitoAccessToken: "old",
		cognitoAccessTokenExpiresAt: now + 300,
		adplistRefreshToken: "grant",
	};
	return { env, props, request };
}

test("invalid skew override uses five minutes inclusively and prefers the client override to the shared token", async (t) => {
	const { env, props, request } = refreshFixture(t, async () =>
		Response.json({ accessToken: "fresh" }),
	);
	env.ADPLIST_REFRESH_SKEW_SECONDS = "-1";
	env.OAUTH_KV.set("adplist_refresh_token:client:u", "specific");
	env.OAUTH_KV.set("adplist_refresh_token:unknown:u", "shared");
	await ensureFreshAdplistProps(env, { ...props, cognitoAccessTokenExpiresAt: now + 301 });
	assert.equal(request.mock.callCount(), 0);
	const result = await ensureFreshAdplistProps(env, props);
	assert.equal(request.mock.callCount(), 1);
	assert.deepEqual(JSON.parse(request.mock.calls[0].arguments[1].body), {
		refreshToken: "specific",
	});
	assert.equal(result.adplistRefreshToken, "specific");
	assert.equal(result.cognitoAccessTokenExpiresAt, undefined);
	assert.equal(result.cognitoAccessTokenRefreshedAt, now);
});

test("opaque tokens without refresh credentials remain usable until exactly 24 hours", async (t) => {
	const { env, props, request } = refreshFixture(t, async () =>
		Response.json({ accessToken: "unexpected" }),
	);
	delete props.adplistRefreshToken;
	delete props.cognitoAccessTokenExpiresAt;
	props.cognitoAccessTokenRefreshedAt = now - 86_399;
	assert.equal((await ensureFreshAdplistProps(env, props)).cognitoAccessToken, "old");
	t.mock.timers.tick(1000);
	await assert.rejects(ensureFreshAdplistProps(env, props), AuthExpiredError);
	assert.equal(request.mock.callCount(), 0);
});

test("a transient 429 retries once after 250 ms and recovers using the shared override", async (t) => {
	const replies = [new Response(null, { status: 429 }), Response.json({ accessToken: "fresh" })];
	const { env, props, request } = refreshFixture(t, async () => replies.shift());
	env.OAUTH_KV.set("adplist_refresh_token:unknown:u", "shared");
	const delay = t.mock.method(globalThis, "setTimeout", (fn) => fn());
	const result = await ensureFreshAdplistProps(env, props);
	assert.equal(result.cognitoAccessToken, "fresh");
	assert.equal(request.mock.callCount(), 2);
	assert.equal(delay.mock.callCount(), 1);
	assert.equal(delay.mock.calls[0].arguments[1], 250);
	for (const call of request.mock.calls)
		assert.equal(call.arguments[1].headers.Cookie, "ort=shared");
});

test("expiry is rechecked when a refresh retry is rejected at the expiry second", async (t) => {
	const replies = [new Response(null, { status: 502 }), new Response(null, { status: 403 })];
	const { env, props, request } = refreshFixture(t, async () => replies.shift());
	props.cognitoAccessTokenExpiresAt = now + 1;
	t.mock.timers.tick(750);
	t.mock.method(globalThis, "setTimeout", (fn, ms) => {
		t.mock.timers.tick(ms);
		fn();
	});
	await assert.rejects(ensureFreshAdplistProps(env, props), AuthExpiredError);
	assert.equal(request.mock.callCount(), 2);
});

test("a non-JSON refresh success is a transport failure, not an ambiguous rejection", async (t) => {
	t.mock.method(globalThis, "fetch", async () => new Response("bad gateway"));
	await assert.rejects(
		refreshAdplistToken(auth, "grant"),
		(error) => error instanceof UpstreamRefreshError && error.ambiguousAuthFailure === false,
	);
});
