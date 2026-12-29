import assert from "node:assert/strict";
import test from "node:test";
import { buildSessionUrl } from "../src/sessionUrl.ts";

test("buildSessionUrl points at the bookings dashboard", () => {
	assert.equal(buildSessionUrl(), "https://app.adplist.org/bookings/");
});
