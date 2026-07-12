/**
 * Bounded per-game retries for Xbox SPA metadata that arrives after first paint.
 * One pending timer per product prevents observer/timer storms.
 */
export class MetadataRetryCoordinator {
	private readonly attempts = new Map<string, number>();
	private readonly timers = new Map<string, unknown>();

	constructor(
		private readonly maxAttempts = 3,
		private readonly delayMs = 500,
		// Wrap browser timer host methods so invoking `this.schedule(...)` cannot
		// rebind their receiver to this coordinator and throw Illegal invocation.
		private readonly schedule: (callback: () => void, delayMs: number) => unknown = (
			callback,
			delay,
		) => globalThis.setTimeout(callback, delay),
		private readonly cancel: (timer: unknown) => void = (timer) =>
			globalThis.clearTimeout(timer as number),
	) {}

	/** Schedule another resolve only while title or image metadata remains absent. */
	scheduleRetry(productId: string, metadataMissing: boolean, resolve: () => void): boolean {
		if (!metadataMissing || this.timers.has(productId)) return false;
		const attempt = this.attempts.get(productId) ?? 0;
		if (attempt >= this.maxAttempts) return false;

		this.attempts.set(productId, attempt + 1);
		const timer = this.schedule(() => {
			this.timers.delete(productId);
			resolve();
		}, this.delayMs);
		this.timers.set(productId, timer);
		return true;
	}

	/** Metadata complete: cancel pending work and clear this game's retry budget. */
	complete(productId: string): void {
		const timer = this.timers.get(productId);
		if (timer !== undefined) this.cancel(timer);
		this.timers.delete(productId);
		this.attempts.delete(productId);
	}
}
