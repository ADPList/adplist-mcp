import assert from "node:assert/strict";
import test from "node:test";
import { formatToolError } from "../src/errors.ts";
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
		signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
	});
}

function stalledBody(status, signal) {
	const body = new ReadableStream({
		start(controller) {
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

test("write calls still carry no timeout signal", async (t) => {
	const request = t.mock.method(globalThis, "fetch", async () => Response.json({}));
	await cancelSession(env, props, { session_id: "s1", user_confirmed: true });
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
	assert.equal(request.mock.callCount(), 3);
	for (const call of request.mock.calls) assert.equal(call.arguments[1].signal, undefined);
});
