import { describe, expect, it, vi } from 'vitest';
import { BULK_REFRESH_CONCURRENCY, runBulkRefreshQueue } from '../src/options/bulk-refresh-queue';

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});
	return { promise, resolve, reject };
}

async function flush(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

describe('runBulkRefreshQueue', () => {
	it('runs exactly two jobs at most', async () => {
		const gates = Array.from({ length: 5 }, () => deferred<number>());
		let active = 0;
		let peak = 0;
		const queue = runBulkRefreshQueue([0, 1, 2, 3, 4], async (item) => {
			active++;
			peak = Math.max(peak, active);
			try {
				return await gates[item].promise;
			} finally {
				active--;
			}
		});

		await flush();
		expect(active).toBe(BULK_REFRESH_CONCURRENCY);
		gates[0].resolve(0);
		await flush();
		expect(peak).toBe(BULK_REFRESH_CONCURRENCY);
		gates[1].resolve(1);
		await flush();
		gates[2].resolve(2);
		gates[3].resolve(3);
		await flush();
		gates[4].resolve(4);

		await expect(queue).resolves.toEqual([
			{ status: 'fulfilled', value: 0 },
			{ status: 'fulfilled', value: 1 },
			{ status: 'fulfilled', value: 2 },
			{ status: 'fulfilled', value: 3 },
			{ status: 'fulfilled', value: 4 },
		]);
		expect(peak).toBe(2);
	});

	it('stops scheduling after cancellation while active jobs settle and reports every terminal item', async () => {
		const first = deferred<string>();
		const second = deferred<string>();
		const progress: Array<{ index: number; completed: number; status: string }> = [];
		let cancelled = false;
		const job = vi.fn((item: number) => (item === 0 ? first.promise : second.promise));
		const queue = runBulkRefreshQueue([0, 1, 2, 3], job, {
			isCancelled: () => cancelled,
			onProgress: ({ index, completed, result }) => {
				progress.push({ index, completed, status: result.status });
			},
		});

		await flush();
		expect(job).toHaveBeenCalledTimes(2);
		cancelled = true;
		first.resolve('first');
		second.resolve('second');

		await expect(queue).resolves.toEqual([
			{ status: 'fulfilled', value: 'first' },
			{ status: 'fulfilled', value: 'second' },
			{ status: 'cancelled' },
			{ status: 'cancelled' },
		]);
		expect(job).toHaveBeenCalledTimes(2);
		expect(progress).toHaveLength(4);
		expect(progress.map(({ index }) => index).sort((left, right) => left - right)).toEqual([
			0, 1, 2, 3,
		]);
		expect(
			progress.flatMap(({ index, status }) => (status === 'cancelled' ? [index] : [])),
		).toEqual([2, 3]);
		expect(progress.at(-1)?.completed).toBe(4);
	});

	it('treats a throwing cancellation predicate as cancellation while active jobs settle', async () => {
		const first = deferred<string>();
		const second = deferred<string>();
		let checks = 0;
		const job = vi.fn((item: number) => (item === 0 ? first.promise : second.promise));
		const queue = runBulkRefreshQueue([0, 1, 2, 3], job, {
			isCancelled: () => {
				checks++;
				if (checks === 3) throw new Error('cancellation observer failed');
				return false;
			},
		});

		await flush();
		expect(job).toHaveBeenCalledTimes(2);
		first.resolve('first');
		await flush();
		expect(job).toHaveBeenCalledTimes(2);
		second.resolve('second');

		await expect(queue).resolves.toEqual([
			{ status: 'fulfilled', value: 'first' },
			{ status: 'fulfilled', value: 'second' },
			{ status: 'cancelled' },
			{ status: 'cancelled' },
		]);
		expect(checks).toBe(3);
	});

	it('captures failures, preserves result order, and isolates synchronous progress callback errors', async () => {
		const progress: number[] = [];
		const results = await runBulkRefreshQueue(
			['first', 'second', 'third'],
			async (item) => {
				if (item === 'second') throw new Error('network');
				return item.toUpperCase();
			},
			{
				onProgress: ({ completed }) => {
					progress.push(completed);
					if (completed === 1) throw new Error('render failed');
				},
			},
		);

		expect(results).toEqual([
			{ status: 'fulfilled', value: 'FIRST' },
			{ status: 'rejected', reason: expect.objectContaining({ message: 'network' }) },
			{ status: 'fulfilled', value: 'THIRD' },
		]);
		expect(progress).toEqual([1, 2, 3]);
	});

	it('isolates asynchronous progress callback rejections', async () => {
		const progress = vi.fn(async () => {
			throw new Error('render failed');
		});

		await expect(
			runBulkRefreshQueue([1, 2], async (item) => item, { onProgress: progress }),
		).resolves.toEqual([
			{ status: 'fulfilled', value: 1 },
			{ status: 'fulfilled', value: 2 },
		]);
		expect(progress).toHaveBeenCalledTimes(2);
		await flush();
	});
});
