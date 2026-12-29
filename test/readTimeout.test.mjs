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
import { ReadTimeoutError } from "../src/readTimeout.ts";
import { cancelSession, listMySessions } from "../src/sessions.ts";

const env = {
	MEETINGS_SERVICE_URL: "https://meetings.example",
	AUTH_SERVICE_URL: "https://auth.example",
};
const props = { userId: "u1", email: null, scopes: [], cognitoAccessToken: "token" };

// The real 10-second timer is shortened so a hung call resolves immediately.
function shortenTimeouts(t) {
	return t.mock.method(AbortSignal, "timeout", () => {
		const controller = new AbortController();
		setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), 5);
		return controller.signal;
	});
}

function noResponse(_url, { signal }) {
	return new Promise((_resolve, reject) => {
		signal.addEventListener("abort", () => reject(signal.reason));
	});
}

async function stalledBody(_url, { signal }) {
	return new Response(
		new ReadableStream({
			start(controller) {
				signal.addEventListener("abort", () => controller.error(signal.reason));
			},
		}),
	);
}

const READS = [
	["journals.ts listJournals", () => listJournals(env, props)],
	["journals.ts searchJournalLearnings", () => searchJournalLearnings(env, props)],
	["journals.ts readJournal", () => readJournal(env, props, { journal_id: "j1" })],
	["mentor.ts listMentorRequests", () => listMentorRequests(env, props)],
	["mentor.ts listMyMentees", () => listMyMentees(env, props)],
	["mentorProfile.ts getMentorProfile", () => getMentorProfile(env, { mentor_slug: "sarah" })],
	["sessions.ts listMySessions", () => listMySessions(env, props)],
];

for (const [name, read] of READS) {
	for (const hang of [noResponse, stalledBody]) {
		test(`${name} returns a clear retryable error on a hung call (${hang.name})`, async (t) => {
			const timeout = shortenTimeouts(t);
			t.mock.method(globalThis, "fetch", hang);

			await assert.rejects(read(), (error) => {
				assert.ok(error instanceof ReadTimeoutError, String(error));
				assert.match(error.message, /timed out after 10 seconds$/);
				const formatted = formatToolError(error).error;
				assert.equal(formatted.code, "UPSTREAM_UNAVAILABLE");
				assert.equal(formatted.retryable, true);
				assert.match(formatted.message, /took too long to respond/);
				return true;
			});
			assert.deepEqual(timeout.mock.calls[0].arguments, [10_000]);
		});
	}
}

test("getMentorProfile still returns the profile when stats and reviews hang", async (t) => {
	shortenTimeouts(t);
	const hungSignals = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		if (String(url).includes("/users/profile/mentor/")) {
			return Response.json({ data: { fullName: "Sarah Mentor" } });
		}
		hungSignals.push(init?.signal);
		return noResponse(url, init);
	});

	const profile = await getMentorProfile(env, { mentor_slug: "sarah" });
	// Both lookups swallow errors, including the mock's own when it gets no signal,
	// so the fallback values below do not prove that a timeout was set.
	assert.equal(hungSignals.length, 2);
	for (const signal of hungSignals) assert.equal(signal?.aborted, true);
	assert.equal(profile.name, "Sarah Mentor");
	assert.deepEqual(profile.stats, { average_rating: null, reviews_count: null });
	assert.deepEqual(profile.recent_reviews, []);
});

test("cancel, respond and reschedule calls get no timeout", async (t) => {
	const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({}));
	const input = { session_id: "s1", user_confirmed: true };

	await cancelSession(env, props, input);
	await respondToMentorRequest(env, props, { ...input, action: "accept" });
	await rescheduleAsMentor(env, props, { ...input, new_slot_iso: "2027-01-01T10:00:00Z" });

	assert.equal(fetchMock.mock.callCount(), 3);
	for (const call of fetchMock.mock.calls) assert.equal(call.arguments[1].signal, undefined);
});
