// The bookings dashboard, not /meetings/{id} — that route expects a meeting
// SLUG, so the meetingId form landed users on the wrong page / 404
// (Felix QA 2026-06-12).
export function buildSessionUrl(): string {
	return "https://app.adplist.org/bookings/";
}
