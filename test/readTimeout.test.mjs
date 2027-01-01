import assert from "node:assert/strict";
import test from "node:test";
import { bookSession, listAvailability } from "../src/booking.ts";
import { formatToolError, toolResponse } from "../src/errors.ts";
import { listJournals, readJournal, searchJournalLearnings } from "../src/journals.ts";
import {
	listMentorRequests,
	listMyMentees,
	rescheduleAsMentor,
	respondToMentorRequest,
} from "../src/mentor.ts";
import { getMentorProfile } from "../src/mentorProfile.ts";
import { searchMentors } from "../src/searchMentors.ts";
import { cancelSession, listMySessions } from "../src/sessions.ts";

const env = {
	MEETINGS_SERVICE_URL: "https://meetings.example",
	AUTH_SERVICE_URL: "https://auth.example",
	SEARCH_SERVICE_URL: "https://search.example",
};
const props = { userId: "u1", email: null, scopes: [], cognitoAccessToken: "token" };

const reads = [
	["booking.ts listAvailability", () => listAvailability(env, props, { mentor_slug: "sarah" })],
	["journals.ts listJournals", () => listJournals(env, props)],
	["journals.ts searchJournalLearnings", () => searchJournalLearnings(env, props)],
	["journals.ts readJournal", () => readJournal(env, props, { journal_id: "j1" })],
	["mentor.ts listMentorRequests", () => listMentorRequests(env, props)],
	["mentor.ts listMyMentees", () => listMyMentees(env, props)],
	["mentorProfile.ts getMentorProfile", () => getMentorProfile(env, { mentor_slug: "sarah" })],
	[
		"searchMentors.ts searchMentors",
		() => searchMentors(env, props, { intent: "help me improve my design portfolio" }),
	],
	[
		"searchMentors.ts searchMentors by employer",
		() => searchMentors(env, props, { intent: "mentors who work at Google" }),
	],
	[
		"searchMentors.ts searchMentors by name",
		() =>
			searchMentors({ ...env, AUTH_SERVICE_URL: undefined }, props, { intent: "Regina Santika" }),
	],
	["sessions.ts listMySessions", () => listMySessions(env, props)],
];

// Fires every timeout after a few milliseconds and records the requested budgets.
function shortenTimeouts(t) {
	const budgets = [];
	t.mock.method(AbortSignal, "timeout", (ms) => {
		budgets.push(ms);
		const controller = new AbortController();
		setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), 5);
		return controller.signal;
	});
	return budgets;
}

// Like a real hung fetch: settles only through the signal, never without one.
function noResponse(signal) {
	return new Promise((_resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason);
			return;
		}
		signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
	});
}

function stalledBody(status, signal) {
	const body = new ReadableStream({
		start(controller) {
			if (signal?.aborted) {
				controller.error(signal.reason);
				return;
			}
			signal?.addEventListener("abort", () => controller.error(signal.reason), {
				once: true,
			});
		},
	});
	return new Response(body, { status });
}

async function toolErrorOf(run) {
	try {
		await run();
	} catch (error) {
		return formatToolError(error).error;
	}
	assert.fail("expected the read to fail");
}

test("stalled fetch doubles fail at once when the signal is already aborted", async () => {
	const reason = new DOMException("timed out", "TimeoutError");
	const signal = AbortSignal.abort(reason);
	const isReason = (error) => error === reason;
	await assert.rejects(noResponse(signal), isReason);
	await assert.rejects(stalledBody(200, signal).text(), isReason);
});

for (const [name, run] of reads) {
	test(`${name}: a hung call or stalled success body returns a clear timeout error`, async (t) => {
		const budgets = shortenTimeouts(t);
		const replies = [
			(signal) => noResponse(signal),
			async (signal) => stalledBody(200, signal),
		];
		for (const reply of replies) {
			const request = t.mock.method(globalThis, "fetch", (_url, init) => reply(init.signal));
			const error = await toolErrorOf(run);
			assert.equal(error.code, "UPSTREAM_UNAVAILABLE");
			assert.equal(error.message, "ADPList took too long to respond.");
			assert.equal(error.retryable, true);
			assert.equal(request.mock.callCount(), 1);
			request.mock.restore();
		}
		assert.equal(budgets.length, 2);
		assert.ok(budgets.every((ms) => ms > 0 && ms <= 10_000));
	});

	test(`${name}: a stalled error body keeps its HTTP status`, async (t) => {
		shortenTimeouts(t);
		for (const [status, code, retryable] of [
			[401, "AUTH_EXPIRED", false],
			[403, "FORBIDDEN", false],
			[404, "NOT_FOUND", false],
			[429, "RATE_LIMITED", true],
		]) {
			const request = t.mock.method(globalThis, "fetch", async (_url, init) =>
				stalledBody(status, init.signal),
			);
			const error = await toolErrorOf(run);
			assert.equal(error.code, code);
			assert.equal(error.retryable, retryable);
			request.mock.restore();
		}
	});
}

test("mentorProfile.ts: hung stats and reviews both time out and leave the profile intact", async (t) => {
	shortenTimeouts(t);
	const signals = new Map();
	t.mock.method(globalThis, "fetch", (url, init) => {
		const { pathname } = new URL(url);
		if (pathname.startsWith("/users/profile/mentor/")) {
			return Promise.resolve(Response.json({ data: { fullName: "Sarah Mentor" } }));
		}
		signals.set(pathname, init.signal);
		return noResponse(init.signal);
	});

	const profile = await getMentorProfile(env, { mentor_slug: "sarah" });

	assert.equal(profile.name, "Sarah Mentor");
	assert.deepEqual(profile.stats, { average_rating: null, reviews_count: null });
	assert.deepEqual(profile.recent_reviews, []);
	for (const pathname of ["/users/statistics", "/users/review"]) {
		assert.ok(signals.get(pathname) instanceof AbortSignal, `${pathname} has a signal`);
		assert.equal(signals.get(pathname).aborted, true, `${pathname} timed out`);
	}
});

test("journals.ts: all pages of a listing share one 30 second deadline", async (t) => {
	const budgets = shortenTimeouts(t);
	let now = 1_700_000_000_000;
	t.mock.method(Date, "now", () => now);
	const request = t.mock.method(globalThis, "fetch", async () => {
		now += 4_000;
		return Response.json({ journals: [], totalPages: 1000 });
	});

	for (const run of [
		() => listJournals(env, props),
		() => searchJournalLearnings(env, props),
	]) {
		budgets.length = 0;
		request.mock.resetCalls();
		assert.equal((await toolErrorOf(run)).code, "UPSTREAM_UNAVAILABLE");
		assert.equal(request.mock.callCount(), 8);
		assert.deepEqual(budgets, [...Array(6).fill(10_000), 6_000, 2_000]);
	}
});

const cancel = () => cancelSession(env, props, { session_id: "s1", user_confirmed: true });

test("cancelSession: a hung call or stalled 200 or 504 body reports an unknown outcome without retrying", async (t) => {
	const budgets = shortenTimeouts(t);
	for (const reply of [
		(signal) => noResponse(signal),
		async (signal) => stalledBody(200, signal),
		async (signal) => stalledBody(504, signal),
	]) {
		const request = t.mock.method(globalThis, "fetch", (_url, init) => {
			assert.ok(init.signal instanceof AbortSignal, "cancellation has a timeout signal");
			return reply(init.signal);
		});
		const response = await toolResponse(cancel);
		assert.equal(response.isError, undefined);
		const result = response.structuredContent;
		assert.equal(result.cancelled, null);
		assert.equal(result.outcome, "unknown");
		assert.match(result.message, /outcome is unknown/);
		assert.match(result.message, /Check your ADPList sessions/);
		assert.equal("cancelled_at_iso" in result, false);
		assert.equal("rejection_reason" in result, false);
		assert.equal(request.mock.callCount(), 1);
		request.mock.restore();
	}
	assert.deepEqual(budgets, [25_000, 25_000, 25_000]);
});

test("cancelSession: a refusal with a stalled body is still a refusal", async (t) => {
	shortenTimeouts(t);
	const request = t.mock.method(globalThis, "fetch", async (_url, init) =>
		stalledBody(400, init.signal),
	);
	assert.deepEqual(await cancel(), {
		cancelled: false,
		rejection_reason: "meetings-service cancellation returned HTTP 400",
	});
	assert.equal(request.mock.callCount(), 1);
});

test("cancelSession: a network failure before the timeout is not reported as a timeout", async (t) => {
	const request = t.mock.method(globalThis, "fetch", async () => {
		throw new TypeError("fetch failed");
	});
	await assert.rejects(cancel, /fetch failed/);
	assert.equal(request.mock.callCount(), 1);
});

test("mentor write calls still carry no timeout signal", async (t) => {
	const request = t.mock.method(globalThis, "fetch", async () => Response.json({}));
	await respondToMentorRequest(env, props, {
		session_id: "s1",
		action: "accept",
		user_confirmed: true,
	});
	await rescheduleAsMentor(env, props, {
		session_id: "s1",
		new_slot_iso: "2026-07-01T10:00:00Z",
		user_confirmed: true,
	});
	assert.equal(request.mock.callCount(), 2);
	for (const call of request.mock.calls) assert.equal(call.arguments[1].signal, undefined);
});

test("booking.ts: only the availability read before a booking has a time limit", async (t) => {
	const slotIso = "2026-07-01T10:00:00.000Z";
	const request = t.mock.method(globalThis, "fetch", async (_url, init) =>
		init.method === "POST"
			? Response.json({ meetingId: "m1" })
			: Response.json({
					sessions: [
						{ sessionId: "s1", slots: [{ startEpoch: Date.parse(slotIso) / 1000 }] },
					],
				}),
	);

	const booked = await bookSession(env, props, {
		mentor_slug: "sarah",
		slot_iso: slotIso,
		user_confirmed: true,
		note: "Career advice",
	});

	assert.equal(booked.session_id, "m1");
	const [read, create] = request.mock.calls.map((call) => call.arguments[1]);
	assert.ok(read.signal instanceof AbortSignal);
	assert.equal(create.method, "POST");
	assert.equal(create.signal, undefined);
});
