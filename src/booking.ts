import { SessionChoiceRequiredError, type SessionTypeOption } from "./errors.ts";
import type { McpUserProps } from "./types";

export type ListAvailabilityInput = {
	mentor_slug: string;
	days?: number;
};

export type BookSessionInput = {
	mentor_slug: string;
	slot_iso: string;
	session_type_id?: string;
	user_confirmed: true;
	note: string;
	queryID?: string;
};

type AvailabilitySlot = {
	startEpoch?: number;
	endEpoch?: number;
};

type AvailabilitySession = {
	sessionId?: string;
	legacyId?: string | number;
	callerTimezone?: string;
	slots?: AvailabilitySlot[];
};

type AvailabilityResponse = {
	timezone?: string;
	sessions?: AvailabilitySession[];
};

type SessionDetailsResponse = {
	session?: { title?: unknown; duration?: unknown };
};

type CreateMeetingResponse = {
	meetingId?: string;
	status?: string;
	autoAccepted?: boolean;
	checkoutUrl?: string;
	error?: string;
	message?: string;
};

export type AvailableSlot = {
	mentor_slug: string;
	// Both absent when several session types share the start time: no single
	// type's ID or duration describes the slot.
	session_id?: string;
	duration_minutes?: number;
	slot_iso: string;
	slot_local_display: string;
};

export type ListAvailabilityOutput = {
	slots: AvailableSlot[];
	truncated: boolean;
	timezone: string;
};

export type BookSessionOutput = {
	status: "requested" | "confirmed";
	session_id: string;
	session_url: string;
	expected_confirmation_time: string;
};

const DEFAULT_DAYS = 30;
const MAX_DAYS = 30;
const MAX_SLOTS = 20;
const SESSION_DETAILS_TIMEOUT_MS = 5_000;

export function normalizeAvailabilityDays(days: number | undefined): number {
	if (days === undefined || !Number.isFinite(days)) return DEFAULT_DAYS;
	return Math.min(MAX_DAYS, Math.max(1, Math.trunc(days)));
}

export function buildAvailabilityUrl(baseUrl: string, mentorSlug: string, days?: number): string {
	const url = new URL(`/availability/${encodeURIComponent(mentorSlug)}`, baseUrl);
	const now = new Date();
	const end = new Date(now.getTime() + normalizeAvailabilityDays(days) * 24 * 60 * 60 * 1000);
	url.searchParams.set("startDate", toDateParam(now));
	url.searchParams.set("endDate", toDateParam(end));
	return url.toString();
}

export function buildCreateMeetingUrl(baseUrl: string): string {
	return new URL("/meetings", baseUrl).toString();
}

export function mapAvailabilityResponse(
	mentorSlug: string,
	response: AvailabilityResponse,
): ListAvailabilityOutput {
	const timezone = response.timezone || "UTC";
	const allSlots = (response.sessions ?? [])
		.flatMap((session) => (session.slots ?? []).map((slot) => ({ session, slot })))
		.filter(({ session, slot }) => session.sessionId && isFiniteEpoch(slot.startEpoch))
		.sort((a, b) => Number(a.slot.startEpoch) - Number(b.slot.startEpoch));

	// Every session type repeats the same start times, so without dedupe the
	// widget shows identical unlabeled slot buttons. Dedupe before the
	// MAX_SLOTS slice so the cap applies to distinct times.
	const slotsByEpoch = new Map<number, (typeof allSlots)[number] & { shared: boolean }>();
	for (const { session, slot } of allSlots) {
		const epoch = Number(slot.startEpoch);
		const seen = slotsByEpoch.get(epoch);
		if (!seen) slotsByEpoch.set(epoch, { session, slot, shared: false });
		else if (seen.session.sessionId !== session.sessionId) seen.shared = true;
	}
	const dedupedSlots = [...slotsByEpoch.values()];

	const slots = dedupedSlots.slice(0, MAX_SLOTS).map(({ session, slot, shared }) => {
		const startEpoch = Number(slot.startEpoch);
		const endEpoch = isFiniteEpoch(slot.endEpoch)
			? Number(slot.endEpoch)
			: startEpoch + 30 * 60;
		return {
			mentor_slug: mentorSlug,
			...(shared
				? {}
				: {
						session_id: session.sessionId!,
						duration_minutes: Math.max(1, Math.round((endEpoch - startEpoch) / 60)),
					}),
			slot_iso: new Date(startEpoch * 1000).toISOString(),
			slot_local_display: formatSlotLocalDisplay(
				startEpoch,
				session.callerTimezone || timezone,
			),
		};
	});

	return { slots, truncated: dedupedSlots.length > MAX_SLOTS, timezone };
}

export async function listAvailability(
	env: Env,
	props: McpUserProps | undefined,
	input: ListAvailabilityInput,
): Promise<ListAvailabilityOutput> {
	const response = await fetchAvailability(env, props, input);
	return mapAvailabilityResponse(input.mentor_slug, response);
}

export async function bookSession(
	env: Env,
	props: McpUserProps | undefined,
	input: BookSessionInput,
): Promise<BookSessionOutput> {
	const baseUrl = env.MEETINGS_SERVICE_URL;
	if (!baseUrl) throw new Error("MEETINGS_SERVICE_URL is not configured");
	if (!props?.cognitoAccessToken)
		throw new Error("book_session requires an authenticated ADPList user");

	const slotIso = normalizeSlotIso(input.slot_iso);
	const sessionId = await findSessionIdForSlot(
		env,
		props,
		input.mentor_slug,
		slotIso,
		input.session_type_id,
	);
	const createResponse = await fetch(buildCreateMeetingUrl(baseUrl), {
		method: "POST",
		headers: { ...buildHeaders(props), "Content-Type": "application/json" },
		body: JSON.stringify({
			sessionId,
			startDateTime: Math.floor(new Date(slotIso).getTime() / 1000),
			message: input.note.trim(),
			source: "mcp",
			...(input.queryID ? { queryID: input.queryID } : {}),
		}),
	});

	if (!createResponse.ok) {
		const errorBody = await safeJson<CreateMeetingResponse>(createResponse);
		throw new Error(
			`meetings-service booking returned HTTP ${createResponse.status}${errorBody?.error ? `: ${errorBody.error}` : ""}`,
		);
	}

	const created = (await createResponse.json()) as CreateMeetingResponse;
	if (!created.meetingId)
		throw new Error("meetings-service booking response did not include meetingId");
	if (created.checkoutUrl) throw new Error("Paid sessions are out of scope for ADPList MCP v1");

	const status =
		created.autoAccepted || created.status === "CONFIRMED" ? "confirmed" : "requested";
	return {
		status,
		session_id: created.meetingId,
		// Bookings dashboard — see sessions.ts session_url note.
		session_url: "https://app.adplist.org/bookings/",
		expected_confirmation_time:
			status === "confirmed"
				? "confirmed immediately"
				: "You'll be notified when the mentor confirms.",
	};
}

// Returns only a session type the caller named. Without one it always throws,
// even if a single type is left: the user may have picked a time for a type that
// has since gone.
async function findSessionIdForSlot(
	env: Env,
	props: McpUserProps,
	mentorSlug: string,
	slotIso: string,
	sessionTypeId?: string,
): Promise<string> {
	const targetEpoch = Math.floor(new Date(slotIso).getTime() / 1000);
	const availability = await fetchAvailability(env, props, {
		mentor_slug: mentorSlug,
		days: MAX_DAYS,
	});
	const offered = new Set<string>();
	for (const { sessionId, slots } of availability.sessions ?? []) {
		if (sessionId && slots?.some(({ startEpoch }) => startEpoch === targetEpoch)) {
			offered.add(sessionId);
		}
	}
	if (offered.size === 0 || (sessionTypeId && !offered.has(sessionTypeId))) {
		throw new Error(
			"Selected slot is no longer available. Ask the user to choose a fresh slot from list_availability.",
		);
	}
	if (!sessionTypeId) {
		throw new SessionChoiceRequiredError(
			await Promise.all([...offered].map((id) => describeSessionType(env, props, id))),
		);
	}
	return sessionTypeId;
}

// Availability has no titles, and its slots are fixed 15-minute cells rather than
// the session's length, so both come from the session type itself. Anything that
// cannot be loaded is left out, not guessed.
async function describeSessionType(
	env: Env,
	props: McpUserProps,
	sessionTypeId: string,
): Promise<SessionTypeOption> {
	const option: SessionTypeOption = { session_type_id: sessionTypeId };
	try {
		const url = new URL(
			`/sessions/${encodeURIComponent(sessionTypeId)}`,
			env.MEETINGS_SERVICE_URL,
		);
		const response = await fetch(url.toString(), {
			headers: buildHeaders(props),
			signal: AbortSignal.timeout(SESSION_DETAILS_TIMEOUT_MS),
		});
		if (!response.ok) return option;
		const { session } = (await response.json()) as SessionDetailsResponse;
		if (typeof session?.title === "string" && session.title.trim()) {
			option.title = session.title.trim();
		}
		if (typeof session?.duration === "number" && session.duration > 0) {
			option.duration_minutes = session.duration;
		}
	} catch {
		// The choice error still goes out, without these details.
	}
	return option;
}

async function fetchAvailability(
	env: Env,
	props: McpUserProps | undefined,
	input: ListAvailabilityInput,
): Promise<AvailabilityResponse> {
	const baseUrl = env.MEETINGS_SERVICE_URL;
	if (!baseUrl) throw new Error("MEETINGS_SERVICE_URL is not configured");

	const response = await fetch(buildAvailabilityUrl(baseUrl, input.mentor_slug, input.days), {
		headers: buildHeaders(props),
	});

	if (!response.ok) {
		throw new Error(`meetings-service availability returned HTTP ${response.status}`);
	}

	return (await response.json()) as AvailabilityResponse;
}

function buildHeaders(props: McpUserProps | undefined): HeadersInit {
	return {
		Accept: "application/json",
		...(props?.cognitoAccessToken
			? { Authorization: `Bearer ${props.cognitoAccessToken}` }
			: {}),
	};
}

function normalizeSlotIso(slotIso: string): string {
	const date = new Date(slotIso);
	if (Number.isNaN(date.getTime())) throw new Error("slot_iso must be a valid ISO 8601 datetime");
	return date.toISOString();
}

function formatSlotLocalDisplay(epochSeconds: number, timezone: string): string {
	try {
		return new Intl.DateTimeFormat("en-US", {
			timeZone: timezone,
			weekday: "short",
			month: "short",
			day: "numeric",
			hour: "numeric",
			minute: "2-digit",
			timeZoneName: "short",
		}).format(new Date(epochSeconds * 1000));
	} catch {
		return new Intl.DateTimeFormat("en-US", {
			timeZone: "UTC",
			weekday: "short",
			month: "short",
			day: "numeric",
			hour: "numeric",
			minute: "2-digit",
			timeZoneName: "short",
		}).format(new Date(epochSeconds * 1000));
	}
}

function toDateParam(date: Date): string {
	return date.toISOString().slice(0, 10);
}

function isFiniteEpoch(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

async function safeJson<T>(response: Response): Promise<T | null> {
	try {
		return (await response.json()) as T;
	} catch {
		return null;
	}
}
