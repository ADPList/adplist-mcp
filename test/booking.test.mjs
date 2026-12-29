import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	bookSession,
	buildAvailabilityUrl,
	listAvailability,
	mapAvailabilityResponse,
	normalizeAvailabilityDays,
} from "../src/booking.ts";

const indexSource = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");

test("M3 registers list_availability and book_session MCP tools with a confirmation gate", () => {
	assert.match(indexSource, /registerTool\(\s*"list_availability"/);
	assert.match(indexSource, /registerTool\(\s*"book_session"/);
	// Confirmation is enforced by the schema, not by prose in the description.
	assert.match(indexSource, /Set to true only after the user has confirmed the exact mentor, date, time, and note/i);
	assert.match(indexSource, /Booking notifies the mentor and holds time in their calendar/i);
	assert.match(indexSource, /queryID from a prior search is optional/i);
});

test("book_session description matches the schema on which fields are required", () => {
	// Regression guard: the description once advertised the note as optional while the
	// schema required a non-empty string, so a model that omitted it had the booking
	// rejected at validation. Description and schema must agree.
	assert.match(indexSource, /A note for the mentor is required/i);
	assert.doesNotMatch(indexSource, /optional note for the mentor/i);
	const book = indexSource.slice(indexSource.indexOf('"book_session"'));
	const schema = book.slice(book.indexOf("inputSchema"), book.indexOf("async (input)"));
	assert.match(schema, /note: z\s*\n?\s*\.string\(\)/);
	assert.doesNotMatch(schema.slice(schema.indexOf("note: z"), schema.indexOf("queryID")), /\.optional\(\)/);
});

test("availability days default to 30 and clamp to max 30", () => {
	assert.equal(normalizeAvailabilityDays(undefined), 30);
	assert.equal(normalizeAvailabilityDays(0), 1);
	assert.equal(normalizeAvailabilityDays(99), 30);
	assert.equal(normalizeAvailabilityDays(7.9), 7);
});

test("buildAvailabilityUrl calls meetings-service mentor availability endpoint", () => {
	const url = new URL(buildAvailabilityUrl("https://meetings.example", "mentor one", 45));
	assert.equal(url.origin, "https://meetings.example");
	assert.equal(url.pathname, "/availability/mentor%20one");
	assert.match(url.searchParams.get("startDate"), /^\d{4}-\d{2}-\d{2}$/);
	assert.match(url.searchParams.get("endDate"), /^\d{4}-\d{2}-\d{2}$/);
});

test("mapAvailabilityResponse flattens, sorts, formats, and truncates slots", () => {
	const response = {
		timezone: "Asia/Singapore",
		sessions: [
			{
				sessionId: "later-session",
				callerTimezone: "Asia/Singapore",
				slots: [{ startEpoch: 1_800_000_000, endEpoch: 1_800_001_800 }],
			},
			{
				sessionId: "first-session",
				callerTimezone: "America/Los_Angeles",
				slots: Array.from({ length: 21 }, (_, index) => ({
					startEpoch: 1_700_000_000 + index * 1_800,
					endEpoch: 1_700_001_800 + index * 1_800,
				})),
			},
		],
	};

	const result = mapAvailabilityResponse("mentor-slug", response);
	assert.equal(result.slots.length, 20);
	assert.equal(result.truncated, true);
	assert.equal(result.timezone, "Asia/Singapore");
	assert.equal(result.slots[0].session_id, "first-session");
	assert.equal(result.slots[0].slot_iso, "2023-11-14T22:13:20.000Z");
	assert.match(result.slots[0].slot_local_display, /Nov/);
	assert.match(result.slots[0].slot_local_display, /PST|PDT|GMT-8|GMT-08/);
});

test("mapAvailabilityResponse dedupes identical start times across session types before truncating", () => {
	const startTimes = Array.from({ length: 15 }, (_, index) => 1_700_000_000 + index * 1_800);
	const response = {
		timezone: "UTC",
		sessions: ["session-a", "session-b", "session-c"].map((sessionId) => ({
			sessionId,
			slots: startTimes.map((startEpoch) => ({ startEpoch, endEpoch: startEpoch + 1_800 })),
		})),
	};

	const result = mapAvailabilityResponse("mentor-slug", response);
	// 45 raw (session, slot) pairs collapse to 15 unique times — under MAX_SLOTS,
	// so nothing is truncated and each time appears exactly once.
	assert.equal(result.slots.length, 15);
	assert.equal(result.truncated, false);
	const uniqueIsoTimes = new Set(result.slots.map((slot) => slot.slot_iso));
	assert.equal(uniqueIsoTimes.size, 15);
	// No single session type describes a shared time, so none is named.
	assert.ok(result.slots.every((slot) => !("session_id" in slot)));
});

test("mapAvailabilityResponse dedupes and truncates when deduped count exceeds MAX_SLOTS", () => {
	const startTimes = Array.from({ length: 25 }, (_, index) => 1_700_000_000 + index * 1_800);
	const response = {
		timezone: "UTC",
		sessions: ["session-a", "session-b"].map((sessionId) => ({
			sessionId,
			slots: startTimes.map((startEpoch) => ({ startEpoch, endEpoch: startEpoch + 1_800 })),
		})),
	};

	const result = mapAvailabilityResponse("mentor-slug", response);
	// 50 raw pairs collapse to 25 unique times — over MAX_SLOTS=20.
	assert.equal(result.slots.length, 20);
	assert.equal(result.truncated, true);
	const uniqueIsoTimes = new Set(result.slots.map((slot) => slot.slot_iso));
	assert.equal(uniqueIsoTimes.size, 20);
});

test("listAvailability passes Cognito bearer and returns compact slots", async () => {
	const calls = [];
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		calls.push({ url: String(url), init });
		return Response.json({
			timezone: "UTC",
			sessions: [
				{
					sessionId: "session-1",
					slots: [{ startEpoch: 1_700_000_000, endEpoch: 1_700_001_800 }],
				},
			],
		});
	};
	try {
		const result = await listAvailability(
			{ MEETINGS_SERVICE_URL: "https://meetings.example" },
			{ userId: "u1", email: null, scopes: [], cognitoAccessToken: "token" },
			{ mentor_slug: "mentor", days: 14 },
		);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].init.headers.Authorization, "Bearer token");
		assert.equal(result.slots[0].session_id, "session-1");
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("bookSession refreshes availability and posts source mcp plus queryID", async () => {
	const calls = [];
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (url, init = {}) => {
		calls.push({ url: String(url), init });
		if (String(url).includes("/availability/")) {
			return Response.json({
				timezone: "UTC",
				sessions: [
					{
						sessionId: "session-1",
						slots: [{ startEpoch: 1_700_000_000, endEpoch: 1_700_001_800 }],
					},
				],
			});
		}
		return Response.json(
			{ meetingId: "meeting-1", status: "AWAITING_CONFIRMATION", autoAccepted: false },
			{ status: 202 },
		);
	};
	try {
		const result = await bookSession(
			{ MEETINGS_SERVICE_URL: "https://meetings.example" },
			{ userId: "u1", email: null, scopes: [], cognitoAccessToken: "token" },
			{
				mentor_slug: "mentor",
				slot_iso: "2023-11-14T22:13:20.000Z",
				session_type_id: "session-1",
				note: "I would love help with product strategy.",
				queryID: "algolia-query-id",
			},
		);
		assert.deepEqual(result, {
			status: "requested",
			session_id: "meeting-1",
			session_url: "https://app.adplist.org/bookings/",
			expected_confirmation_time: "You'll be notified when the mentor confirms.",
		});
		const createCall = calls.find((call) => call.init.method === "POST");
		assert.ok(createCall);
		assert.equal(createCall.url, "https://meetings.example/meetings");
		assert.equal(createCall.init.headers.Authorization, "Bearer token");
		assert.deepEqual(JSON.parse(createCall.init.body), {
			sessionId: "session-1",
			startDateTime: 1700000000,
			message: "I would love help with product strategy.",
			source: "mcp",
			queryID: "algolia-query-id",
		});
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("bookSession validates against full availability even when list output would truncate", async () => {
	const calls = [];
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (url, init = {}) => {
		calls.push({ url: String(url), init });
		if (String(url).includes("/availability/")) {
			return Response.json({
				timezone: "UTC",
				sessions: [
					{
						sessionId: "dense-session",
						slots: Array.from({ length: 25 }, (_, index) => ({
							startEpoch: 1_700_000_000 + index * 1_800,
							endEpoch: 1_700_001_800 + index * 1_800,
						})),
					},
				],
			});
		}
		return Response.json({ meetingId: "meeting-25", status: "AWAITING_CONFIRMATION" });
	};
	try {
		const result = await bookSession(
			{ MEETINGS_SERVICE_URL: "https://meetings.example" },
			{ userId: "u1", email: null, scopes: [], cognitoAccessToken: "token" },
			{
				mentor_slug: "mentor",
				slot_iso: new Date((1_700_000_000 + 24 * 1_800) * 1000).toISOString(),
				session_type_id: "dense-session",
				note: "Help",
			},
		);
		assert.equal(result.session_id, "meeting-25");
		const createCall = calls.find((call) => call.init.method === "POST");
		assert.equal(JSON.parse(createCall.init.body).sessionId, "dense-session");
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("bookSession refuses stale slots before creating a booking", async () => {
	const originalFetch = globalThis.fetch;
	let postCount = 0;
	globalThis.fetch = async (url, init = {}) => {
		if (init.method === "POST") postCount += 1;
		return Response.json({ timezone: "UTC", sessions: [] });
	};
	try {
		await assert.rejects(
			bookSession(
				{ MEETINGS_SERVICE_URL: "https://meetings.example" },
				{ userId: "u1", email: null, scopes: [], cognitoAccessToken: "token" },
				{ mentor_slug: "mentor", slot_iso: "2023-11-14T22:13:20.000Z", note: "Help" },
			),
			/no longer available/,
		);
		assert.equal(postCount, 0);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

const SHARED_START = 1_700_000_000;
const env = { MEETINGS_SERVICE_URL: "https://meetings.example" };
const props = { userId: "u1", email: null, scopes: [], cognitoAccessToken: "token" };
const SESSION_DETAILS = {
	short: { title: "Career chat", duration: 30 },
	long: { title: "Portfolio review", duration: 60 },
};
const knownDetails = (id) => Response.json({ session: SESSION_DETAILS[id] });

// Each availability call returns the next list of session types; the last one repeats.
// meetings-service slots are 15-minute cells whatever the session's duration.
function mockMeetings(t, availability, details = knownDetails) {
	let call = 0;
	return t.mock.method(globalThis, "fetch", async (url, init = {}) => {
		if (init.method === "POST") {
			return Response.json({ meetingId: "meeting-1", status: "AWAITING_CONFIRMATION" });
		}
		const { pathname } = new URL(url);
		if (pathname.startsWith("/sessions/")) {
			assert.equal(init.headers.Authorization, "Bearer token");
			return details(pathname.slice("/sessions/".length));
		}
		const ids = availability[Math.min(call++, availability.length - 1)];
		return Response.json({
			timezone: "UTC",
			sessions: ids.map((sessionId) => ({
				sessionId,
				slots: [{ startEpoch: SHARED_START, endEpoch: SHARED_START + 900 }],
			})),
		});
	});
}

const postsOf = (request) =>
	request.mock.calls.filter((call) => call.arguments[1]?.method === "POST");

const book = (slot_iso, session_type_id) =>
	bookSession(env, props, {
		mentor_slug: "mentor",
		slot_iso,
		session_type_id,
		note: "Help",
		user_confirmed: true,
	});

for (const type of ["short", "long"]) {
	test(`bookSession books the requested "${type}" type when two share a start time`, async (t) => {
		const request = mockMeetings(t, [["short", "long"]]);
		await book("2023-11-14T22:13:20.000Z", type);
		const posts = postsOf(request);
		assert.equal(posts.length, 1);
		assert.equal(JSON.parse(posts[0].arguments[1].body).sessionId, type);
	});
}

test("bookSession returns the titled options and posts nothing when no type is named", async (t) => {
	const request = mockMeetings(t, [["short", "long"]]);
	await assert.rejects(book("2023-11-14T22:13:20.000Z"), {
		name: "SessionChoiceRequiredError",
		options: [
			{ session_type_id: "short", title: "Career chat", duration_minutes: 30 },
			{ session_type_id: "long", title: "Portfolio review", duration_minutes: 60 },
		],
	});
	assert.equal(postsOf(request).length, 0);
});

test("bookSession rejects a listed type that is gone by booking time instead of booking the one left", async (t) => {
	const request = mockMeetings(t, [["short"], ["long"]]);
	const { slots } = await listAvailability(env, props, { mentor_slug: "mentor" });
	assert.equal(slots[0].session_id, "short");
	await assert.rejects(book(slots[0].slot_iso, slots[0].session_id), /no longer available/);
	assert.equal(postsOf(request).length, 0);
});

test("bookSession still asks when a shared time is down to one type by booking time", async (t) => {
	const request = mockMeetings(t, [["short", "long"], ["long"]]);
	const { slots } = await listAvailability(env, props, { mentor_slug: "mentor" });
	assert.equal(slots[0].session_id, undefined);
	await assert.rejects(book(slots[0].slot_iso, slots[0].session_id), {
		name: "SessionChoiceRequiredError",
		options: [{ session_type_id: "long", title: "Portfolio review", duration_minutes: 60 }],
	});
	assert.equal(postsOf(request).length, 0);
});

for (const [failure, failed] of [
	["an HTTP error", () => Response.json({ message: "no" }, { status: 500 })],
	["a network error", () => Promise.reject(new TypeError("fetch failed"))],
	["malformed details", () => Response.json({ session: { title: " ", duration: "60" } })],
]) {
	test(`the choice error omits unknown title and duration after ${failure}`, async (t) => {
		const request = mockMeetings(t, [["short", "long"]], (id) =>
			id === "long" ? failed() : knownDetails(id),
		);
		await assert.rejects(book("2023-11-14T22:13:20.000Z"), {
			name: "SessionChoiceRequiredError",
			options: [
				{ session_type_id: "short", title: "Career chat", duration_minutes: 30 },
				{ session_type_id: "long" },
			],
		});
		assert.equal(postsOf(request).length, 0);
	});
}

test("the choice error gives titles that differ only in whitespace the same title", async (t) => {
	const titles = { short: "Career chat", long: " Career \t\n chat " };
	const request = mockMeetings(t, [["short", "long"]], (id) =>
		Response.json({ session: { title: titles[id], duration: 30 } }),
	);
	// Equal titles and durations are what the booking widget treats as indistinguishable.
	await assert.rejects(book("2023-11-14T22:13:20.000Z"), {
		name: "SessionChoiceRequiredError",
		options: [
			{ session_type_id: "short", title: "Career chat", duration_minutes: 30 },
			{ session_type_id: "long", title: "Career chat", duration_minutes: 30 },
		],
	});
	assert.equal(postsOf(request).length, 0);
});

test("book_session accepts an optional session_type_id", () => {
	const tool = indexSource.slice(indexSource.indexOf('"book_session"'));
	assert.match(tool, /session_type_id: z\s*\.string\(\)\s*\.trim\(\)\s*\.min\(1\)\s*\.optional\(\)/);
});
