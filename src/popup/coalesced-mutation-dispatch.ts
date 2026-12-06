export interface CoalescingClock {
	set(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
	clear(handle: ReturnType<typeof setTimeout>): void;
}

const systemClock: CoalescingClock = {
	set: (callback, delayMs) => setTimeout(callback, delayMs),
	clear: (handle) => clearTimeout(handle),
};

interface Pending<Value> {
	value: Value;
	timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Batches high-frequency UI values by caller-provided group, but starts each
 * emitted request immediately. `flush` is idempotent after a timer already sent
 * its latest value, so pointer release/change cannot duplicate terminal writes.
 */
export class CoalescedMutationDispatcher<Key, Value> {
	private readonly pending = new Map<Key, Pending<Value>>();

	constructor(
		private readonly send: (key: Key, value: Value) => void,
		private readonly waitMs = 80,
		private readonly clock: CoalescingClock = systemClock,
	) {}

	schedule(key: Key, value: Value): void {
		const existing = this.pending.get(key);
		if (existing) {
			existing.value = value;
			return;
		}
		const entry: Pending<Value> = { value, timer: null };
		entry.timer = this.clock.set(() => this.flush(key), this.waitMs);
		this.pending.set(key, entry);
	}

	flush(key: Key): void {
		const entry = this.pending.get(key);
		if (!entry) return;
		if (entry.timer !== null) this.clock.clear(entry.timer);
		this.pending.delete(key);
		this.send(key, entry.value);
	}

	cancel(key: Key): void {
		const entry = this.pending.get(key);
		if (!entry) return;
		if (entry.timer !== null) this.clock.clear(entry.timer);
		this.pending.delete(key);
	}

	cancelWhere(predicate: (key: Key, value: Value) => boolean): void {
		for (const [key, entry] of [...this.pending.entries()]) {
			if (predicate(key, entry.value)) this.cancel(key);
		}
	}

	cancelAll(): void {
		for (const key of [...this.pending.keys()]) this.cancel(key);
	}

	flushAll(): void {
		for (const key of [...this.pending.keys()]) this.flush(key);
	}
}
