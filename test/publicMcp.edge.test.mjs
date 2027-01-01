import assert from "node:assert/strict";
import test from "node:test";
import { handlePublicRequest } from "../src/public/mcp.ts";

function post(message) {
	return handlePublicRequest(
		new Request("https://mcp.adplist.org/public/mcp", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(message),
		}),
		{},
		{ waitUntil() {} },
	);
}

test("a non-string method gets Invalid Request; client responses still get 202", async () => {
	const error = { code: -32600, message: "Invalid Request" };
	for (const [message, id] of [
		[{ jsonrpc: "2.0", id: 7, method: 42 }, 7],
		[{ jsonrpc: "2.0", id: "a", method: null }, "a"],
		[{ jsonrpc: "2.0", id: {}, method: {} }, null],
		[{ jsonrpc: "2.0", method: 42 }, null],
	]) {
		const response = await post(message);
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), { jsonrpc: "2.0", id, error });
	}

	const clientResponse = await post({ jsonrpc: "2.0", id: 7, result: {} });
	assert.equal(clientResponse.status, 202);
	assert.equal(await clientResponse.text(), "");
});
