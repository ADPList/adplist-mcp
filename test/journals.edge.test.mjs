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
