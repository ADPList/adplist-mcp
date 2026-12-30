import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const migrationsDir = new URL("../migrations/", import.meta.url);
const migrationFiles = readdirSync(migrationsDir)
	.filter((name) => name.endsWith(".sql"))
	.sort();

// 0001 and 0002 as they were first applied to existing databases.
const LEGACY_SCHEMA = `
	CREATE TABLE user_mcp_profile (
		user_id TEXT PRIMARY KEY,
		profile_json TEXT NOT NULL,
		updated_at INTEGER NOT NULL
	);
	CREATE TABLE user_mcp_welcome (
		user_id TEXT PRIMARY KEY,
		welcome_email_sent_at INTEGER,
		welcome_email_in_flight_at INTEGER
	);
`;

const INSERT_PROFILE =
	"INSERT INTO user_mcp_profile (user_id, profile_json, updated_at) VALUES (?, ?, ?)";
const INSERT_WELCOME = `INSERT INTO user_mcp_welcome (
	user_id, welcome_email_sent_at, welcome_email_in_flight_at,
	first_connected_at, last_connected_at, connected_email
) VALUES (?, ?, ?, ?, ?, ?)`;

function applyMigrations(db, files) {
	for (const file of files) db.exec(readFileSync(new URL(file, migrationsDir), "utf8"));
}

function allRows(db, table) {
	return db
		.prepare(`SELECT * FROM ${table} ORDER BY user_id`)
		.all()
		.map((row) => ({ ...row }));
}

function assertUserIdConstraints(db) {
	assert.throws(() => db.prepare(INSERT_PROFILE).run(null, "{}", 1), {
		message: "NOT NULL constraint failed: user_mcp_profile.user_id",
	});
	assert.throws(() => db.prepare(INSERT_WELCOME).run(null, 1, 2, 3, 4, "x@example.com"), {
		message: "NOT NULL constraint failed: user_mcp_welcome.user_id",
	});

	db.prepare(INSERT_PROFILE).run("dup", "{}", 1);
	assert.throws(() => db.prepare(INSERT_PROFILE).run("dup", "{}", 1), /UNIQUE constraint failed/);
	db.prepare(INSERT_WELCOME).run("dup", 1, 2, 3, 4, "x@example.com");
	assert.throws(
		() => db.prepare(INSERT_WELCOME).run("dup", 1, 2, 3, 4, "x@example.com"),
		/UNIQUE constraint failed/,
	);
}

test("fresh database rejects NULL user_id in both user_mcp tables", () => {
	const db = new DatabaseSync(":memory:");
	applyMigrations(db, migrationFiles);
	assertUserIdConstraints(db);
});

test("upgraded database rejects NULL user_id and keeps every valid row", () => {
	const db = new DatabaseSync(":memory:");
	db.exec(LEGACY_SCHEMA);
	applyMigrations(
		db,
		migrationFiles.filter((name) => name.startsWith("0003")),
	);
	db.prepare(INSERT_PROFILE).run("u1", '{"career_stage":"senior"}', 10);
	db.prepare(INSERT_PROFILE).run("u2", "{}", 20);
	db.prepare(INSERT_WELCOME).run("u1", 1, 2, 3, 4, "u1@example.com");
	db.prepare(INSERT_WELCOME).run("u2", null, null, null, null, null);
	const profiles = allRows(db, "user_mcp_profile");
	const welcomes = allRows(db, "user_mcp_welcome");
	for (let i = 0; i < 2; i += 1) {
		db.prepare(INSERT_PROFILE).run(null, "{}", 30);
		db.prepare(INSERT_WELCOME).run(null, 5, 6, 7, 8, "orphan@example.com");
	}

	applyMigrations(
		db,
		migrationFiles.filter((name) => name > "0004"),
	);

	assert.deepEqual(allRows(db, "user_mcp_profile"), profiles);
	assert.deepEqual(allRows(db, "user_mcp_welcome"), welcomes);
	assertUserIdConstraints(db);
});
