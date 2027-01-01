import assert from "node:assert/strict";
import test from "node:test";
import {
	extractLearningsFromJournal,
	listJournals,
	mapJournal,
	readJournal,
	searchJournalLearnings,
} from "../src/journals.ts";

const env = { MEETINGS_SERVICE_URL: "https://meetings.example" };
const props = { userId: "u", cognitoAccessToken: "oid" };

test("since includes the exact millisecond and excludes absent, string and earlier timestamps", async (t) => {
	t.mock.method(globalThis, "fetch", async () =>
		Response.json({
			journals: [
				{ journalId: "before", createdOn: 999 },
				{ journalId: "unknown" },
				{ journalId: "string", createdOn: "1001" },
				{ journalId: "boundary", createdOn: 1000 },
				{ journalId: "after", createdOn: 1001 },
			],
		}),
	);
	const result = await listJournals(env, props, { since_iso: "1970-01-01T01:00:01+01:00" });
	assert.deepEqual(
		result.journals.map((j) => j.journal_id),
		["boundary", "after"],
	);
	assert.equal(result.since_iso, "1970-01-01T00:00:01.000Z");
});

test("overfull final page is sliced to the remaining capacity without fetching the next page", async (t) => {
	const pages = [["one"], ["two", "extra"]];
	const request = t.mock.method(globalThis, "fetch", async () =>
		Response.json({
			totalPages: 3,
			totalItems: 4,
			journals: pages.shift().map((journalId) => ({ journalId })),
		}),
	);
	const result = await listJournals(env, props, { limit: 2 });
	assert.deepEqual(
		result.journals.map((j) => j.journal_id),
		["one", "two"],
	);
	assert.equal(result.pages_read, 2);
	assert.equal(result.total_items, 4);
	assert.equal(request.mock.callCount(), 2);
});

test("unusable pagination metadata defaults to a single page and zero total items", async (t) => {
	const request = t.mock.method(globalThis, "fetch", async () =>
		Response.json({ totalPages: "5", totalItems: -2 }),
	);
	const result = await listJournals(env, props);
	assert.equal(result.total_pages, 1);
	assert.equal(result.total_items, 0);
	assert.equal(request.mock.callCount(), 1);
});

test("a later journal page failure rejects partial results and falls back to a string message", async (t) => {
	const replies = [
		Response.json({ totalPages: 2, journals: [{ journalId: "first" }] }),
		Response.json({ error: {}, message: "busy" }, { status: 503 }),
	];
	t.mock.method(globalThis, "fetch", async () => replies.shift());
	await assert.rejects(listJournals(env, props), /journals returned HTTP 503: busy$/);
});

test("a success response without usable JSON is an error, never an empty history", async (t) => {
	const html = () =>
		new Response("<!doctype html><html><body>Sign in</body></html>", {
			status: 200,
			headers: { "Content-Type": "text/html" },
		});
	const expected = /meetings-service journals returned a success response without usable JSON/;
	let responses;
	t.mock.method(globalThis, "fetch", async () => responses.shift());

	responses = [html()];
	await assert.rejects(listJournals(env, props), expected);

	responses = [html()];
	await assert.rejects(searchJournalLearnings(env, props), expected);

	responses = [Response.json(null)];
	await assert.rejects(listJournals(env, props), expected);

	responses = [Response.json({ totalPages: 2, journals: [{ journalId: "first" }] }), html()];
	await assert.rejects(listJournals(env, props), expected);
});

test("blank journal IDs stop locally and malformed success bodies fail before ownership checks", async (t) => {
	const request = t.mock.method(globalThis, "fetch", async () => new Response("not JSON"));
	await assert.rejects(readJournal(env, props, { journal_id: "  " }), /journal_id is required/);
	assert.equal(request.mock.callCount(), 0);
	await assert.rejects(
		readJournal(env, props, { journal_id: " a/b? " }),
		/did not include journalId/,
	);
	assert.equal(request.mock.calls[0].arguments[0], "https://meetings.example/journals/a%2Fb%3F");
});

test("learning extraction trims and deduplicates across list, markdown, plain text and HTML", () => {
	const journal = mapJournal(
		{
			title: "Fallback",
			summary: {
				insights: {
					list: [" One ", null, "", 42],
					markdown: "One",
					string: " Two ",
					html: "<p>Three <b>words</b> here</p>",
				},
			},
		},
		true,
	);
	const result = extractLearningsFromJournal(journal);
	assert.deepEqual(
		result.map((item) => item.learning),
		["One", "Two", "Three words here"],
	);
	assert.equal(result[2].why_it_matters, "Fallback");
});

test("empty insights fall back to highlights then TLDR with stable source IDs", () => {
	const journal = mapJournal(
		{
			journalId: "j",
			summary: {
				insights: { string: " " },
				highlights: { string: "First" },
				tldr: { markdown: "Second" },
			},
		},
		true,
	);
	assert.deepEqual(
		extractLearningsFromJournal(journal).map((item) => [item.learning_id, item.learning]),
		[
			["j:learning:1", "First"],
			["j:learning:2", "Second"],
		],
	);
});

test("learning search requires every tag and term across participant, title and action fields before limiting", async (t) => {
	const match = {
		title: "Apollo",
		participants: [{ title: "Director" }],
		tags: ["UX", "Hiring"],
		summary: { insights: { list: ["First", "Second"] }, actionItems: { string: "Interview" } },
	};
	const journals = [
		{ ...match, tags: ["UX"] },
		{ ...match, participants: [] },
		{ ...match, title: "Other" },
		{ ...match, summary: { insights: { string: "Wrong" } } },
		{ ...match, journalId: "target" },
	];
	const request = t.mock.method(globalThis, "fetch", async () => Response.json({ journals }));
	const result = await searchJournalLearnings(env, props, {
		query: "director",
		project: "apollo",
		area: "interview",
		tags: [" ux ", "UX", " ", "HIRING"],
		limit: 1,
	});
	assert.deepEqual(result.tags, ["ux", "hiring"]);
	assert.deepEqual(
		result.learnings.map((item) => item.learning_id),
		["target:learning:1"],
	);
	assert.equal(new URL(request.mock.calls[0].arguments[0]).searchParams.get("pageSize"), "100");
});

function mockJournalPages(t, journals) {
	return t.mock.method(globalThis, "fetch", async (url) => {
		const params = new URL(String(url)).searchParams;
		const page = Number(params.get("page"));
		const pageSize = Number(params.get("pageSize"));
		return Response.json({
			journals: journals.slice((page - 1) * pageSize, page * pageSize),
			totalPages: Math.ceil(journals.length / pageSize),
			totalItems: journals.length,
			currentPage: page,
		});
	});
}

function learningJournals(count, createdOn = 2000, idOffset = 0) {
	return Array.from({ length: count }, (_, index) => ({
		journalId: `j${idOffset + index + 1}`,
		title: `Journal ${index + 1}`,
		createdOn,
		summary: { insights: { string: `Insight ${index + 1}` } },
	}));
}

test("learning search over 101 journals is flagged as truncated", async (t) => {
	const request = mockJournalPages(t, learningJournals(101));
	const result = await searchJournalLearnings(env, props, { limit: 100 });
	assert.equal(result.learnings.length, 100);
	assert.equal(result.truncated, true);
	assert.match(result.message, /stopped after 100 journals/);
	assert.equal(request.mock.callCount(), 1);
});

test("a truncated learning search with no matches still says it was partial", async (t) => {
	mockJournalPages(t, learningJournals(101));
	const result = await searchJournalLearnings(env, props, { query: "unmatched" });
	assert.deepEqual(result.learnings, []);
	assert.equal(result.truncated, true);
	assert.match(result.message, /stopped after 100 journals/);
});

for (const count of [0, 1, 99, 100]) {
	test(`learning search over ${count} journals is not flagged as truncated`, async (t) => {
		mockJournalPages(t, learningJournals(count));
		const result = await searchJournalLearnings(env, props);
		assert.equal("truncated" in result, false);
		assert.doesNotMatch(result.message, /stopped after/);
	});
}

test("learning search flags matches cut from the last page under since_iso", async (t) => {
	// Page 1 holds 99 matches and page 2 holds 2, so every page is read but one match is dropped.
	mockJournalPages(t, [
		...learningJournals(1, 1),
		...learningJournals(99, 2000, 1),
		...learningJournals(2, 2000, 100),
	]);
	const result = await searchJournalLearnings(env, props, {
		since_iso: "1970-01-01T00:00:01.000Z",
	});
	assert.equal(result.truncated, true);
});

test("learning search over 101 journals is complete when since_iso leaves 100 across all pages", async (t) => {
	mockJournalPages(t, [...learningJournals(1, 1), ...learningJournals(100, 2000, 1)]);
	const result = await searchJournalLearnings(env, props, {
		since_iso: "1970-01-01T00:00:01.000Z",
	});
	assert.equal("truncated" in result, false);
});
