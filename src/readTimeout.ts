export const READ_TIMEOUT_MS = 10_000;

export class ReadTimeoutError extends Error {
	constructor(label: string) {
		super(`${label} timed out after ${READ_TIMEOUT_MS / 1000} seconds`);
		this.name = "ReadTimeoutError";
	}
}

// For read-only upstream calls only: after a timed-out write (book, cancel,
// respond, reschedule) nobody knows whether it went through, so writes must not
// be reported as safe to retry. `read` has to consume the body as well as fetch
// it, so a body that stalls after the headers is covered too.
export async function withReadTimeout<T>(
	label: string,
	read: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
	let result: T;
	try {
		result = await read(signal);
	} catch (error) {
		if (signal.aborted) throw new ReadTimeoutError(label);
		throw error;
	}
	// safeJson turns an aborted body into undefined; without this check a timeout
	// would look like an empty result.
	if (signal.aborted) throw new ReadTimeoutError(label);
	return result;
}
