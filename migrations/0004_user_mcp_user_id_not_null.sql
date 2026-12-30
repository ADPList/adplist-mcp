-- SQLite allows NULLs in a non-INTEGER PRIMARY KEY and cannot add NOT NULL in
-- place, so rebuild both tables. Rows with a NULL user_id belong to no user and
-- cannot be reached by the Worker's equality lookups, so they are not copied.
CREATE TABLE user_mcp_profile_new (
	user_id TEXT PRIMARY KEY NOT NULL,
	profile_json TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);
INSERT INTO user_mcp_profile_new (user_id, profile_json, updated_at)
SELECT user_id, profile_json, updated_at
FROM user_mcp_profile
WHERE user_id IS NOT NULL;
DROP TABLE user_mcp_profile;
ALTER TABLE user_mcp_profile_new RENAME TO user_mcp_profile;

CREATE TABLE user_mcp_welcome_new (
	user_id TEXT PRIMARY KEY NOT NULL,
	welcome_email_sent_at INTEGER,
	welcome_email_in_flight_at INTEGER,
	first_connected_at INTEGER,
	last_connected_at INTEGER,
	connected_email TEXT
);
INSERT INTO user_mcp_welcome_new (
	user_id,
	welcome_email_sent_at,
	welcome_email_in_flight_at,
	first_connected_at,
	last_connected_at,
	connected_email
)
SELECT
	user_id,
	welcome_email_sent_at,
	welcome_email_in_flight_at,
	first_connected_at,
	last_connected_at,
	connected_email
FROM user_mcp_welcome
WHERE user_id IS NOT NULL;
DROP TABLE user_mcp_welcome;
ALTER TABLE user_mcp_welcome_new RENAME TO user_mcp_welcome;
