import { orReadTimeout, READ_TIMEOUT_MS, ReadTimeoutError } from "./readTimeout.ts";
import type { McpUserProps } from "./types";

export type ListJournalsInput = {
	limit?: number;
	since_iso?: string;
	with_content?: boolean;
};

export type ReadJournalInput = {
	journal_id: string;
};

export type SearchJournalLearningsInput = {
	query?: string;
	project?: string;
	area?: string;
	tags?: string[];
	since_iso?: string;
	limit?: number;
};

type JournalContent = {
	markdown?: string;
	html?: string;
	string?: string;
	list?: string[];
};

type JournalSummary = {
	insights?: JournalContent;
	highlights?: JournalContent;
	tldr?: JournalContent;
	actionItems?: JournalContent;
};

type JournalParticipant = {
	id?: string;
	name?: string;
	slug?: string;
	title?: string;
	type?: string;
	role?: string;
};

type JournalRecord = {
	journalId?: string;
	title?: string;
	meetingId?: string;
	sessionId?: string;
	meetingType?: string;
	summary?: JournalSummary;
	createdOn?: number;
	updatedOn?: number;
	participants?: JournalParticipant[];
	tags?: string[];
	hasMeaningfulContent?: boolean;
};

type ListJournalsResponse = {
	journals?: JournalRecord[];
	totalPages?: number;
	totalItems?: number;
	currentPage?: number;
};

export type JournalParty = {
	name: string;
	slug: string;
	title: string;
	type: string;
	role: string;
};

export type JournalSummaryOutput = {
	tldr?: JournalContent;
	insights?: JournalContent;
	highlights?: JournalContent;
	action_items?: JournalContent;
};

export type JournalItem = {
	journal_id: string;
	title: string;
	meeting_id: string;
	session_id: string;
	meeting_type: string;
	created_at_iso: string;
	updated_at_iso: string;
	participants: JournalParty[];
	tags: string[];
	has_meaningful_content: boolean;
	summary?: JournalSummaryOutput;
};

export type ListJournalsOutput = {
	journals: JournalItem[];
	limit: number;
	since_iso?: string;
	with_content: boolean;
	total_items: number;
	total_pages: number;
	pages_read: number;
};

export type JournalLearning = {
	learning_id: string;
	learning: string;
	why_it_matters: string;
	behavior_change?: string;
	source_type: "journal";
	source_journal: {
		journal_id: string;
		title: string;
		created_at_iso: string;
		tags: string[];
	};
};

export type SearchJournalLearningsOutput = {
	learnings: JournalLearning[];
	message: string;
	query?: string;
	project?: string;
	area?: string;
	tags: string[];
	since_iso?: string;
	limit: number;
	/** Set only when the search stopped at LEARNING_FETCH_LIMIT with journals left unsearched. */
	truncated?: boolean;
	source_priority: ["journal", "profile_context", "daily_notes", "sessions_supporting_evidence"];
	fallback_allowed: boolean;
};

export type ReadJournalOutput = JournalItem;

// Shared by every page of one listing, so a long run of empty or filtered pages
// cannot keep a tool call going for minutes.
const JOURNAL_PAGING_TIMEOUT_MS = 30_000;
const DEFAULT_JOURNAL_LIMIT = 30;
const MAX_JOURNAL_LIMIT = 100;
const DEFAULT_LEARNING_LIMIT = 20;
const MAX_LEARNING_LIMIT = 100;
const LEARNING_FETCH_LIMIT = 100;
const LEARNING_INTENT_STOPWORDS = new Set([
	"adplist",
	"learn",
	"learned",
	"learning",
	"learnings",
	"lesson",
	"lessons",
	"journal",
	"journals",
	"takeaway",
	"takeaways",
	"pattern",
	"patterns",
	"remember",
	"memory",
	"memories",
	"what",
	"did",
	"do",
	"does",
	"done",
	"have",
	"has",
	"had",
	"are",
	"is",
	"my",
	"me",
	"from",
	"so",
	"far",
	"summarize",
	"summary",
	"should",
	"i",
]);

export function normalizeJournalLimit(limit: number | undefined): number {
	if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_JOURNAL_LIMIT;
	return Math.min(MAX_JOURNAL_LIMIT, Math.max(1, Math.trunc(limit)));
}

export function normalizeLearningLimit(limit: number | undefined): number {
	if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LEARNING_LIMIT;
	return Math.min(MAX_LEARNING_LIMIT, Math.max(1, Math.trunc(limit)));
}

export function normalizeSinceIso(sinceIso: string | undefined): string | undefined {
	if (!sinceIso) return undefined;
	const date = new Date(sinceIso);
	if (Number.isNaN(date.getTime()))
		throw new Error("since_iso must be a valid ISO 8601 datetime");
	return date.toISOString();
}

export function buildListJournalsUrl(
	baseUrl: string,
	input: ListJournalsInput = {},
	page = 1,
): string {
	const url = new URL("/journals", baseUrl);
	url.searchParams.set("page", String(page));
	url.searchParams.set("pageSize", String(normalizeJournalLimit(input.limit)));
	url.searchParams.set("hasMeaningfulContent", "true");
	return url.toString();
}

export function buildReadJournalUrl(baseUrl: string, journalId: string): string {
	return new URL(`/journals/${encodeURIComponent(journalId)}`, baseUrl).toString();
}

export async function listJournals(
	env: Env,
	props: McpUserProps | undefined,
	input: ListJournalsInput = {},
): Promise<ListJournalsOutput> {
	return (await collectJournals(env, props, input)).output;
}

async function collectJournals(
	env: Env,
	props: McpUserProps | undefined,
	input: ListJournalsInput,
): Promise<{ output: ListJournalsOutput; truncated: boolean }> {
	const baseUrl = requireMeetingsServiceUrl(env);
	requireAuthenticatedUser(props, "list_journals");
	const limit = normalizeJournalLimit(input.limit);
	const sinceIso = normalizeSinceIso(input.since_iso);
	const sinceMs = sinceIso ? new Date(sinceIso).getTime() : undefined;
	const journals: JournalItem[] = [];
	let page = 1;
	let totalPages = 1;
	let totalItems = 0;
	const deadline = Date.now() + JOURNAL_PAGING_TIMEOUT_MS;

	while (journals.length < limit && page <= totalPages) {
		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) throw new ReadTimeoutError("meetings-service journals");
		const signal = AbortSignal.timeout(Math.min(READ_TIMEOUT_MS, remainingMs));
		const response = await orReadTimeout(
			signal,
			"meetings-service journals",
			fetch(buildListJournalsUrl(baseUrl, { ...input, limit }, page), {
				headers: buildHeaders(props),
				signal,
			}),
		);
		const body = await safeJson<ListJournalsResponse>(
			response,
			signal,
			"meetings-service journals",
		);

		if (!response.ok) {
			throw new Error(
				`meetings-service journals returned HTTP ${response.status}${errorMessage(body)}`,
			);
		}

		// An unreadable success (e.g. an HTML page) must not look like an empty history.
		if (!body) {
			throw new Error(
				"meetings-service journals returned a success response without usable JSON",
			);
		}

		totalPages = Math.max(1, normalizePositiveInteger(body.totalPages, 1));
		totalItems = normalizePositiveInteger(body.totalItems, 0);
		const pageItems = (body.journals ?? [])
			.filter((journal) => isOnOrAfter(journal.createdOn, sinceMs))
			.map((journal) => mapJournal(journal, Boolean(input.with_content)));
		journals.push(...pageItems);
		page += 1;
	}

	return {
		output: {
			journals: journals.slice(0, limit),
			limit,
			...(sinceIso ? { since_iso: sinceIso } : {}),
			with_content: Boolean(input.with_content),
			total_items: totalItems,
			total_pages: totalPages,
			pages_read: page - 1,
		},
		// Matches were cut off, or the limit was reached with pages still unread.
		truncated: journals.length > limit || page <= totalPages,
	};
}

export async function searchJournalLearnings(
	env: Env,
	props: McpUserProps | undefined,
	input: SearchJournalLearningsInput = {},
): Promise<SearchJournalLearningsOutput> {
	requireAuthenticatedUser(props, "search_journal_learnings");
	const limit = normalizeLearningLimit(input.limit);
	const normalizedTags = normalizeTags(input.tags);
	const { output: journals, truncated } = await collectJournals(env, props, {
		limit: LEARNING_FETCH_LIMIT,
		since_iso: input.since_iso,
		with_content: true,
	});
	const terms = searchableTerms([input.query, input.project, input.area]);
	const filteredJournals = journals.journals.filter((journal) =>
		journalMatchesLearningFilters(journal, terms, normalizedTags),
	);
	const learnings = filteredJournals.flatMap(extractLearningsFromJournal).slice(0, limit);
	const message =
		learnings.length > 0
			? "Curated ADPList learnings from journal/session-summary artifacts. Use these as the primary answer; sessions should only be cited as supporting evidence if separately requested."
			: "I don't have curated journal learnings for this ADPList query yet. I found no matching journal learning entries; ask before extracting candidate learnings from raw sessions instead of silently substituting session history.";
	return {
		learnings,
		message: truncated
			? `${message} This search stopped after ${LEARNING_FETCH_LIMIT} journals with more left unsearched, so matching learnings may be missing.`
			: message,
		...(input.query ? { query: input.query } : {}),
		...(input.project ? { project: input.project } : {}),
		...(input.area ? { area: input.area } : {}),
		tags: normalizedTags,
		...(journals.since_iso ? { since_iso: journals.since_iso } : {}),
		limit,
		...(truncated ? { truncated } : {}),
		source_priority: [
			"journal",
			"profile_context",
			"daily_notes",
			"sessions_supporting_evidence",
		],
		fallback_allowed: false,
	};
}

export async function readJournal(
	env: Env,
	props: McpUserProps | undefined,
	input: ReadJournalInput,
): Promise<ReadJournalOutput> {
	const baseUrl = requireMeetingsServiceUrl(env);
	requireAuthenticatedUser(props, "read_journal");
	const journalId = input.journal_id.trim();
	if (!journalId) throw new Error("journal_id is required");

	const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
	const response = await orReadTimeout(
		signal,
		"meetings-service journal",
		fetch(buildReadJournalUrl(baseUrl, journalId), {
			headers: buildHeaders(props),
			signal,
		}),
	);
	const body = await safeJson<JournalRecord>(response, signal, "meetings-service journal");

	if (!response.ok) {
		throw new Error(
			`meetings-service journal returned HTTP ${response.status}${errorMessage(body)}`,
		);
	}
	if (!body?.journalId)
		throw new Error("meetings-service journal response did not include journalId");
	assertJournalBelongsToUser(body, props);

	return mapJournal(body, true);
}

export function mapJournal(journal: JournalRecord, withContent: boolean): JournalItem {
	return {
		journal_id: journal.journalId || "",
		title: journal.title || "",
		meeting_id: journal.meetingId || "",
		session_id: journal.sessionId || "",
		meeting_type: journal.meetingType || "",
		created_at_iso: epochMillisToIso(journal.createdOn),
		updated_at_iso: epochMillisToIso(journal.updatedOn),
		participants: (journal.participants ?? []).map(toParty),
		tags: Array.isArray(journal.tags)
			? journal.tags.filter((tag) => typeof tag === "string")
			: [],
		has_meaningful_content: journal.hasMeaningfulContent === true,
		...(withContent ? { summary: mapSummary(journal.summary) } : {}),
	};
}

export function extractLearningsFromJournal(journal: JournalItem): JournalLearning[] {
	const insights = contentToStrings(journal.summary?.insights);
	const highlights = contentToStrings(journal.summary?.highlights);
	const actions = contentToStrings(journal.summary?.action_items);
	const tldrs = contentToStrings(journal.summary?.tldr);
	const candidates = insights.length > 0 ? insights : [...highlights, ...tldrs];
	return candidates.map((learning, index) => ({
		learning_id: `${journal.journal_id || "journal"}:learning:${index + 1}`,
		learning,
		why_it_matters: highlights[index] ?? tldrs[0] ?? journal.title,
		...(actions[index] ? { behavior_change: actions[index] } : {}),
		source_type: "journal" as const,
		source_journal: {
			journal_id: journal.journal_id,
			title: journal.title,
			created_at_iso: journal.created_at_iso,
			tags: journal.tags,
		},
	}));
}

function mapSummary(summary: JournalSummary | undefined): JournalSummaryOutput {
	return {
		...(summary?.tldr ? { tldr: summary.tldr } : {}),
		...(summary?.insights ? { insights: summary.insights } : {}),
		...(summary?.highlights ? { highlights: summary.highlights } : {}),
		...(summary?.actionItems ? { action_items: summary.actionItems } : {}),
	};
}

function toParty(participant: JournalParticipant): JournalParty {
	return {
		name: participant.name || "",
		slug: participant.slug || "",
		title: participant.title || "",
		type: participant.type || "",
		role: participant.role || "",
	};
}

function assertJournalBelongsToUser(journal: JournalRecord, props: McpUserProps): void {
	const participantIds = (journal.participants ?? [])
		.map((participant) => participant.id)
		.filter((id): id is string => typeof id === "string" && id.length > 0);
	// Fail closed: only return the journal when the authenticated user is provably
	// one of its participants. An empty/absent participant list is treated as
	// "not mine" so a journal that lacks ownership metadata can never leak another
	// user's session summary if meetings-service ever stops scoping by token.
	if (!participantIds.includes(props.userId)) {
		throw new Error(
			"read_journal refused a journal that is not associated with the authenticated user",
		);
	}
}

function journalMatchesLearningFilters(
	journal: JournalItem,
	terms: string[],
	tags: string[],
): boolean {
	if (tags.length > 0) {
		const journalTags = new Set(journal.tags.map((tag) => tag.toLowerCase()));
		if (!tags.every((tag) => journalTags.has(tag))) return false;
	}
	if (terms.length === 0) return true;
	const haystack = [
		journal.title,
		journal.tags.join(" "),
		...journal.participants.flatMap((party) => [
			party.name,
			party.title,
			party.type,
			party.role,
		]),
		...contentToStrings(journal.summary?.tldr),
		...contentToStrings(journal.summary?.insights),
		...contentToStrings(journal.summary?.highlights),
		...contentToStrings(journal.summary?.action_items),
	]
		.join(" ")
		.toLowerCase();
	return terms.every((term) => haystack.includes(term));
}

function searchableTerms(values: Array<string | undefined>): string[] {
	return values
		.flatMap((value) => (value ?? "").toLowerCase().match(/[a-z0-9]+/g) ?? [])
		.filter((term) => term.length >= 2 && !LEARNING_INTENT_STOPWORDS.has(term));
}

function normalizeTags(tags: string[] | undefined): string[] {
	return (tags ?? [])
		.map((tag) => tag.trim().toLowerCase())
		.filter((tag, index, all) => tag.length > 0 && all.indexOf(tag) === index);
}

function contentToStrings(content: JournalContent | undefined): string[] {
	if (!content) return [];
	return [
		...(Array.isArray(content.list) ? content.list : []),
		content.markdown,
		content.string,
		content.html ? stripHtml(content.html) : undefined,
	]
		.filter((value): value is string => typeof value === "string")
		.map((value) => value.trim())
		.filter((value, index, all) => value.length > 0 && all.indexOf(value) === index);
}

function stripHtml(value: string): string {
	return value
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function isOnOrAfter(epochMillis: number | undefined, sinceMs: number | undefined): boolean {
	if (sinceMs === undefined) return true;
	return (
		typeof epochMillis === "number" && Number.isFinite(epochMillis) && epochMillis >= sinceMs
	);
}

function epochMillisToIso(epochMillis: number | undefined): string {
	if (typeof epochMillis !== "number" || !Number.isFinite(epochMillis)) return "";
	return new Date(epochMillis).toISOString();
}

function normalizePositiveInteger(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.trunc(value)
		: fallback;
}

function requireMeetingsServiceUrl(env: Env): string {
	const baseUrl = env.MEETINGS_SERVICE_URL;
	if (!baseUrl) throw new Error("MEETINGS_SERVICE_URL is not configured");
	return baseUrl;
}

function requireAuthenticatedUser(
	props: McpUserProps | undefined,
	toolName: string,
): asserts props is McpUserProps {
	if (!props?.cognitoAccessToken)
		throw new Error(`${toolName} requires an authenticated ADPList user`);
}

function buildHeaders(props: McpUserProps | undefined): HeadersInit {
	return {
		Accept: "application/json",
		Authorization: `Bearer ${props?.cognitoAccessToken ?? ""}`,
	};
}

async function safeJson<T>(
	response: Response,
	signal: AbortSignal,
	label: string,
): Promise<T | undefined> {
	try {
		return (await orReadTimeout(signal, label, response.json())) as T;
	} catch (error) {
		// A stalled success must not look like an empty result; a stalled error
		// body still leaves the caller the HTTP status.
		if (response.ok && error instanceof ReadTimeoutError) throw error;
		return undefined;
	}
}

function errorMessage(body: unknown): string {
	if (body && typeof body === "object") {
		const message = (body as Record<string, unknown>).message;
		const error = (body as Record<string, unknown>).error;
		if (typeof error === "string") return `: ${error}`;
		if (typeof message === "string") return `: ${message}`;
	}
	return "";
}
