// Property test for fix c8583c8 (ADPLIST-3201): availability slot dedupe.
// Property: mapAvailabilityResponse leaves no duplicate start time, names the
// session only when a single session type offers the start, covers every input start (up to the
// 20-slot cap, in ascending order), and is idempotent on its own output.
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { mapAvailabilityResponse } from "../src/booking.ts";

const MAX_SLOTS = 20;
const BASE_EPOCH = 1_700_000_000;

// A narrow grid of half-hour starts so session types collide often, and wide
// enough that some runs exceed the cap.
const slotArb = fc.record({
	startEpoch: fc.integer({ min: 0, max: 39 }).map((step) => BASE_EPOCH + step * 1_800),
	minutes: fc.constantFrom(15, 30, 45, 60),
});

const responseArb = fc
	.array(fc.array(slotArb, { maxLength: 30 }), { minLength: 1, maxLength: 4 })
	.map((sessions) => ({
		timezone: "UTC",
		sessions: sessions.map((slots, index) => ({
			sessionId: `session-${index}`,
			slots: slots.map(({ startEpoch, minutes }) => ({
				startEpoch,
				endEpoch: startEpoch + minutes * 60,
			})),
		})),
	}));

function toResponse(output) {
	return {
		timezone: output.timezone,
		sessions: output.slots.map((slot) => {
			const startEpoch = Date.parse(slot.slot_iso) / 1000;
			return {
				sessionId: slot.session_id,
				slots: [{ startEpoch, endEpoch: startEpoch + slot.duration_minutes * 60 }],
			};
		}),
	};
}

test("mapAvailabilityResponse dedupe is idempotent, unambiguous, and complete (property)", () => {
	fc.assert(
		fc.property(responseArb, (response) => {
			const result = mapAvailabilityResponse("mentor-slug", response);

			// A start time has an owner only while one session type offers it.
			const firstSeen = new Map();
			for (const session of response.sessions) {
				for (const slot of session.slots) {
					if (!firstSeen.has(slot.startEpoch)) {
						firstSeen.set(slot.startEpoch, {
							session_id: session.sessionId,
							duration_minutes: (slot.endEpoch - slot.startEpoch) / 60,
						});
					} else if (firstSeen.get(slot.startEpoch).session_id !== session.sessionId) {
						firstSeen.set(slot.startEpoch, {});
					}
				}
			}
			const distinctStarts = [...firstSeen.keys()].sort((a, b) => a - b);

			const isoTimes = result.slots.map((slot) => slot.slot_iso);
			assert.equal(new Set(isoTimes).size, isoTimes.length, "duplicate start time in output");

			// Every input start appears once, ascending, up to the cap.
			assert.deepEqual(
				isoTimes,
				distinctStarts.slice(0, MAX_SLOTS).map((epoch) => new Date(epoch * 1000).toISOString()),
			);
			assert.equal(result.truncated, distinctStarts.length > MAX_SLOTS);

			for (const slot of result.slots) {
				const expected = firstSeen.get(Date.parse(slot.slot_iso) / 1000);
				assert.equal(slot.session_id, expected.session_id);
				assert.equal(slot.duration_minutes, expected.duration_minutes);
			}

			// Shared starts name no session, so only the others can round-trip.
			const owned = result.slots.filter((slot) => slot.session_id);
			const again = mapAvailabilityResponse("mentor-slug", toResponse({ ...result, slots: owned }));
			assert.deepEqual(again.slots, owned);
			assert.equal(again.truncated, false);
		}),
		{ seed: 42, numRuns: 100 },
	);
});
