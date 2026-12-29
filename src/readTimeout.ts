export const READ_TIMEOUT_MS = 10_000;

export class ReadTimeoutError extends Error {
	constructor(label: string) {
		super(`${label} timed out`);
		this.name = "ReadTimeoutError";
	}
}

// Wrap only the fetch and the reading of a successful body. An error response
// whose body stalls must keep its HTTP status, so callers know whether to
// reconnect, stop or retry.
export async function orReadTimeout<T>(
	signal: AbortSignal,
	label: string,
	pending: Promise<T>,
): Promise<T> {
	try {
		return await pending;
	} catch (error) {
		if (signal.aborted) throw new ReadTimeoutError(label);
		throw error;
	}
}
