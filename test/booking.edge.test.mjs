import assert from "node:assert/strict";
import test from "node:test";
import { bookSession, buildAvailabilityUrl, mapAvailabilityResponse } from "../src/booking.ts";
import { formatToolError } from "../src/errors.ts";

const env = { MEETINGS_SERVICE_URL: "https://meetings.example" };
const props = { cognitoAccessToken: "oid" };
const input = {
	mentor_slug: "mentor",
	slot_iso: "2023-11-15T00:13:20+02:00",
	note: "  Goals  ",
	user_confirmed: true,
};

function mockBooking(t, created) {
	t.mock.timers.enable({ apis: ["Date"], now: 1699920000000 });
	const availability = Response.json({
		sessions: [
			{ slots: [{ startEpoch: 1700000000 }] },
			{ sessionId: "first", slots: [{ startEpoch: 1700000000 }] },
			{ sessionId: "second", slots: [{ startEpoch: 1700000000 }] },
		],
	});
	return t.mock.method(globalThis, "fetch", async (_url, init) =>
		init.method === "POST" ? created : availability,
	);
}

test("availability dates use UTC across leap day and encode the mentor as one path segment", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2024-02-29T00:15:00+02:00") });
	assert.equal(
		buildAvailabilityUrl(env.MEETINGS_SERVICE_URL, "a/b?", 2.9),
		"https://meetings.example/availability/a%2Fb%3F?startDate=2024-02-28&endDate=2024-03-01",
	);
});

test("availability drops unusable starts, defaults invalid ends and clamps backwards intervals", () => {
	const result = mapAvailabilityResponse("m", {
		sessions: [
			{ slots: [{ startEpoch: 1 }] },
			{ sessionId: "empty" },
			{
				sessionId: "ok",
				slots: [
					{},
					{ startEpoch: "10" },
					{ startEpoch: Infinity },
					{ startEpoch: 0, endEpoch: NaN },
					{ startEpoch: 60, endEpoch: 10 },
					{ startEpoch: 120, endEpoch: 210 },
				],
			},
		],
	});
	assert.equal(result.timezone, "UTC");
	assert.deepEqual(
		result.slots.map((slot) => slot.duration_minutes),
		[30, 1, 2],
	);
	assert.equal(result.slots[0].slot_iso, "1970-01-01T00:00:00.000Z");
});

test("caller time zone overrides the response zone and invalid zones fall back to UTC", () => {
	const { slots } = mapAvailabilityResponse("m", {
		timezone: "Asia/Tokyo",
		sessions: [
			{ sessionId: "a", callerTimezone: "America/New_York", slots: [{ startEpoch: 0 }] },
			{ sessionId: "b", callerTimezone: "Invalid/Zone", slots: [{ startEpoch: 60 }] },
		],
	});
	assert.match(slots[0].slot_local_display, /Dec 31.*7:00.*PM/);
	assert.match(slots[1].slot_local_display, /Jan 1.*12:01.*AM.*UTC/);
});

test("booking rejects an invalid datetime or missing credentials before availability lookup", async (t) => {
	const request = mockBooking(t, Response.json({}));
	await assert.rejects(
		bookSession(env, props, { ...input, slot_iso: "invalid" }),
		/slot_iso must be/,
	);
	await assert.rejects(bookSession(env, {}, input), /book_session requires an authenticated/);
	assert.equal(request.mock.callCount(), 0);
});

test("offset-equivalent booking uses the first eligible session, trims the note and omits empty attribution", async (t) => {
	const request = mockBooking(
		t,
		Response.json({ meetingId: "id", autoAccepted: true, status: "AWAITING_CONFIRMATION" }),
	);
	const result = await bookSession(env, props, { ...input, queryID: "" });
	assert.equal(result.status, "confirmed");
	assert.equal(result.expected_confirmation_time, "confirmed immediately");
	assert.equal(request.mock.callCount(), 2);
	assert.deepEqual(JSON.parse(request.mock.calls[1].arguments[1].body), {
		sessionId: "first",
		message: "Goals",
		startDateTime: 1700000000,
		source: "mcp",
	});
});

test("explicit CONFIRMED status suffices even when autoAccepted is false", async (t) => {
	mockBooking(t, Response.json({ meetingId: "id", status: "CONFIRMED", autoAccepted: false }));
	assert.equal((await bookSession(env, props, input)).status, "confirmed");
});

test("a paid checkout is rejected without retry even when auto-accepted", async (t) => {
	const request = mockBooking(
		t,
		Response.json({
			meetingId: "paid",
			autoAccepted: true,
			checkoutUrl: "https://checkout.example",
		}),
	);
	await assert.rejects(bookSession(env, props, input), (cause) => {
		const { error } = formatToolError(cause);
		assert.match(error.message, /Paid sessions are out of scope/);
		assert.equal(error.retryable, false);
		assert.match(error.user_action, /https:\/\/adplist\.org.*Do not retry/);
		return true;
	});
	assert.equal(request.mock.callCount(), 2);
});

test("a successful creation without meetingId is rejected even with confirmed status", async (t) => {
	mockBooking(t, Response.json({ status: "CONFIRMED" }));
	await assert.rejects(bookSession(env, props, input), /did not include meetingId/);
});

test("a non-JSON booking failure retains HTTP status without retrying the POST", async (t) => {
	const request = mockBooking(t, new Response("private", { status: 503 }));
	await assert.rejects(bookSession(env, props, input), /booking returned HTTP 503$/);
	assert.equal(request.mock.callCount(), 2);
});

test("failed availability blocks creation even if the body contains the requested slot", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1699920000000 });
	const request = t.mock.method(globalThis, "fetch", async () =>
		Response.json(
			{ sessions: [{ sessionId: "x", slots: [{ startEpoch: 1700000000 }] }] },
			{ status: 429 },
		),
	);
	await assert.rejects(bookSession(env, props, input), /availability returned HTTP 429/);
	assert.equal(request.mock.callCount(), 1);
});
