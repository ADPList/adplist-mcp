import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { labelsOf } from "../src/profile.ts";

const indexSource = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
const profileSource = readFileSync(new URL("../src/profile.ts", import.meta.url), "utf8");
const wranglerSource = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
const migrationSource = readFileSync(
	new URL("../migrations/0001_user_mcp_profile.sql", import.meta.url),
	"utf8",
);
const welcomeEmailMigrationSource = readFileSync(
	new URL("../migrations/0002_user_mcp_welcome_email.sql", import.meta.url),
	"utf8",
);

test("M2 registers manage_my_context with explicit-only memory instructions", () => {
	assert.match(indexSource, /registerTool\(\s*"manage_my_context"/);
	assert.match(indexSource, /explicit-only store/);
	assert.match(indexSource, /asked ADPList to remember/);
	assert.match(indexSource, /\.enum\(\["read", "merge", "clear"\]\)/);
});

test("D1 profile schema is bound and migrated", () => {
	assert.match(wranglerSource, /"binding":\s*"PROFILE_DB"/);
	assert.match(wranglerSource, /"database_name":\s*"adplist-mcp-profile"/);
	assert.match(migrationSource, /CREATE TABLE IF NOT EXISTS user_mcp_profile/);
	assert.match(migrationSource, /user_id TEXT PRIMARY KEY NOT NULL/);
	assert.match(migrationSource, /profile_json TEXT NOT NULL/);
	assert.match(migrationSource, /updated_at INTEGER NOT NULL/);
	assert.match(welcomeEmailMigrationSource, /CREATE TABLE IF NOT EXISTS user_mcp_welcome/);
	assert.match(welcomeEmailMigrationSource, /user_id TEXT PRIMARY KEY NOT NULL/);
	assert.match(welcomeEmailMigrationSource, /welcome_email_sent_at INTEGER/);
});

test("manage_my_context implements read, shallow merge, and clear", () => {
	assert.match(profileSource, /action === "clear"/);
	assert.match(profileSource, /DELETE FROM user_mcp_profile WHERE user_id = \?/);
	assert.match(profileSource, /action === "merge"/);
	assert.match(profileSource, /\.\.\.\(existing\?\.profile \?\? \{\}\), \.\.\.updates/);
	assert.match(profileSource, /ON CONFLICT\(user_id\) DO UPDATE/);
	assert.match(profileSource, /action !== "read"/);
});

test("search_mentors description nudges rich who-the-user-is intents (ADPLIST-3202)", () => {
	assert.match(
		indexSource,
		/current role, seniority, company or industry, and what they want to achieve/,
	);
	assert.match(indexSource, /than on topic keywords/);
	assert.match(indexSource, /Include who the user is \(role, seniority, situation\)/);
});

test("labelsOf joins mixed string and object labels and ignores malformed input", () => {
	// Object shapes mirror identity-service UserSchema.
	assert.equal(
		labelsOf([
			" growth ",
			{ legacyId: 1, discipline: "product management" },
			{ expertise: "roadmapping" },
			{ legacyId: 2, motivation: "transition into UX research" },
			{ name: 5, interest: " fintech " },
			"",
			null,
			42,
			{},
			["nested"],
		]),
		"growth, product management, roadmapping, transition into UX research, fintech",
	);
	assert.equal(labelsOf({ seniority: "Senior", years: 8 }), "Senior");
	assert.equal(labelsOf("Senior"), "Senior");
	for (const malformed of [undefined, null, 42, {}, []]) {
		assert.equal(labelsOf(malformed), "");
	}
});
