import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../scripts/verify-public-fields.mjs", import.meta.url));

// Runs the real CLI against a local endpoint that finds no mentors, and counts
// the requests it receives.
async function runVerifier(countArgs) {
	let requests = 0;
	const server = createServer(async (request, response) => {
		requests += 1;
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const { id } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		response.setHeader("Content-Type", "application/json");
		response.end(JSON.stringify({ jsonrpc: "2.0", id, result: { structuredContent: { mentors: [] } } }));
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const endpoint = `http://127.0.0.1:${server.address().port}/public/mcp`;
	try {
		return await new Promise((resolve) => {
			execFile(
				process.execPath,
				[SCRIPT, "--endpoint", endpoint, "--delay-ms", "0", ...countArgs],
				{ timeout: 30_000 },
				(error, _stdout, stderr) => resolve({ code: error ? error.code : 0, stderr, requests }),
			);
		});
	} finally {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
}

for (const countArgs of [
	["--count", "abc"],
	["--count", "0"],
	["--count", "-1"],
	["--count", "1.5"],
	["--count", "9007199254740992"],
	["--count", "Infinity"],
	["--count=1=abc"],
	["--count="],
	["--count"],
]) {
	test(`verify-public-fields rejects "${countArgs.join(" ")}" before any request`, async () => {
		const { code, stderr, requests } = await runVerifier(countArgs);
		assert.equal(code, 1);
		assert.match(stderr, /--count must be a positive safe integer/);
		assert.equal(requests, 0);
	});
}

for (const countArgs of [["--count", "1"], ["--count=1"]]) {
	test(`verify-public-fields accepts "${countArgs.join(" ")}" and still exits 2 when too few mentors are found`, async () => {
		const { code, stderr, requests } = await runVerifier(countArgs);
		assert.equal(code, 2);
		assert.match(stderr, /Only 0 mentors collected; need 1/);
		assert.ok(requests > 0);
	});
}
