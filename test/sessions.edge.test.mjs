import assert from "node:assert/strict";
import test from "node:test";
import { cancelSession, listMySessions, mapInstanceToSession } from "../src/sessions.ts";

const env = { MEETINGS_SERVICE_URL: "https://meetings.example" };
const props = { cognitoAccessToken: "oid" };
const cancel = { session_id: " abc/1?# ", user_confirmed: true };

test("session metadata keeps ordered nonblank notes and handles mixed question formats", () => {
	const result = mapInstanceToSession({
		meeting: {
			metadata: {
				bookingNotes: [
					null,
					{ description: " a " },
					{ description: 4 },
					{ description: " " },
					{ description: "b" },
				],
				questions: [
					" raw ",
					null,
					42,
					{},
					{ question: " Goal? ", response: " Grow " },
					{ answer: " Yes ", response: "ignored" },
					{ question: " Why? ", answer: false },
					{ response: " only " },
				],
			},
		},
	});
	assert.equal(result.booking_notes, "a\nb");
	assert.deepEqual(result.booking_questions, ["raw", "Goal? — Grow", "Yes", "Why?", "only"]);
});

test("rescheduled sessions stay confirmed and unknown states default to requested", () => {
	for (const [status, expected] of [
		["RESCHEDULED", "confirmed"],
		["AWAITING_PAYMENT", "requested"],
		["COMPLETED", "completed"],
		["CANCELLED", "cancelled"],
		["DECLINED", "declined"],
		["NEW_STATE", "requested"],
	]) {
		assert.equal(mapInstanceToSession({ status }).status, expected, status);
	}
});

test("sessions without a usable scheduledDate return no date instead of 1970", () => {
	for (const instance of [{}, { scheduledDate: null }, { scheduledDate: Infinity }]) {
		const result = mapInstanceToSession({ meetingId: "meeting-1", ...instance });
		assert.equal(result.session_id, "meeting-1");
		assert.equal("scheduled_at_iso" in result, false);
		assert.equal("scheduled_at_local_display" in result, false);
	}
});

test("invalid durations default safely while finite durations round and clamp", () => {
	assert.equal(mapInstanceToSession({ duration: "45" }).duration_minutes, 30);
	assert.equal(mapInstanceToSession({ duration: 15.5 }).duration_minutes, 16);
	assert.equal(mapInstanceToSession({ duration: -1 }).duration_minutes, 1);
});

test("unsupported scope and infinite limit normalize consistently on the wire and in an empty result", async (t) => {
	const request = t.mock.method(globalThis, "fetch", async () => Response.json({}));
	assert.deepEqual(await listMySessions(env, props, { scope: "PAST", limit: Infinity }), {
		sessions: [],
		scope: "upcoming",
		limit: 20,
	});
	const url = new URL(request.mock.calls[0].arguments[0]);
	assert.equal(url.searchParams.get("filter"), "upcoming");
	assert.equal(url.searchParams.get("limit"), "20");
});

test("session listing throws service errors and omits unparseable response bodies", async (t) => {
	const replies = [
		Response.json({ error: "denied" }, { status: 403 }),
		new Response("secret", { status: 502 }),
	];
	t.mock.method(globalThis, "fetch", async () => replies.shift());
	await assert.rejects(listMySessions(env, props), /sessions returned HTTP 403: denied$/);
	await assert.rejects(listMySessions(env, props), /sessions returned HTTP 502$/);
});

test("blank cancellation IDs and missing credentials stop before fetch", async (t) => {
	const request = t.mock.method(
		globalThis,
		"fetch",
		async () => new Response(null, { status: 204 }),
	);
	await assert.rejects(
		cancelSession(env, props, { ...cancel, session_id: " \t" }),
		/session_id is required/,
	);
	await assert.rejects(
		cancelSession(env, {}, cancel),
		/cancel_session requires an authenticated/,
	);
	assert.equal(request.mock.callCount(), 0);
});

test("204 cancellation uses whole clock seconds, encodes the trimmed ID and omits blank reasons", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1700000000999 });
	const request = t.mock.method(
		globalThis,
		"fetch",
		async () => new Response(null, { status: 204 }),
	);
	assert.deepEqual(await cancelSession(env, props, { ...cancel, reason: "  " }), {
		cancelled: true,
		cancelled_at_iso: "2023-11-14T22:13:20.000Z",
	});
	const [url, init] = request.mock.calls[0].arguments;
	assert.equal(url, "https://meetings.example/meetings/cancel/abc%2F1%3F%23");
	assert.deepEqual(JSON.parse(init.body), {});
});

test("cancellation prefers error over message and falls back to status for HTML failures", async (t) => {
	const replies = [
		Response.json({ error: "specific", message: "generic" }, { status: 409 }),
		new Response("<html>", { status: 502 }),
	];
	t.mock.method(globalThis, "fetch", async () => replies.shift());
	for (const rejection_reason of [
		"specific",
		"meetings-service cancellation returned HTTP 502",
	]) {
		assert.deepEqual(await cancelSession(env, props, cancel), {
			cancelled: false,
			rejection_reason,
		});
	}
});
