/** UI-agnostic bounded queue for Mapping bulk refresh. */
export const BULK_REFRESH_CONCURRENCY = 2;

export type BulkRefreshResult<T> =
	| { status: 'fulfilled'; value: T }
	| { status: 'rejected'; reason: unknown }
	| { status: 'cancelled' };

export interface BulkRefreshProgress<T> {
	index: number;
	completed: number;
	total: number;
	result: BulkRefreshResult<T>;
}

export interface BulkRefreshQueueOptions<T> {
	/** Checked immediately before each new job starts; active jobs always settle. */
	isCancelled?: () => boolean;
	/** Observer errors are swallowed so UI state cannot abort durable queue work. */
	onProgress?: (progress: BulkRefreshProgress<T>) => void | Promise<void>;
}

/**
 * Execute at most two jobs at once. Results retain input index order; failures
 * and cancelled unstarted jobs are captured instead of rejecting the queue.
 */
export async function runBulkRefreshQueue<TInput, TOutput>(
	items: readonly TInput[],
	job: (item: TInput, index: number) => Promise<TOutput>,
	options: BulkRefreshQueueOptions<TOutput> = {},
): Promise<BulkRefreshResult<TOutput>[]> {
	const results: BulkRefreshResult<TOutput>[] = Array.from(items, () => ({ status: 'cancelled' }));
	let nextIndex = 0;
	let completed = 0;

	const report = (index: number): void => {
		try {
			void Promise.resolve(
				options.onProgress?.({ index, completed, total: items.length, result: results[index] }),
			).catch(() => {
				// Progress is observational only.
			});
		} catch {
			// Progress is observational only.
		}
	};

	const cancelRemaining = (): void => {
		const firstIndex = nextIndex;
		nextIndex = items.length;
		for (const [offset] of items.slice(firstIndex).entries()) {
			const index = firstIndex + offset;
			results[index] = { status: 'cancelled' };
			completed++;
			report(index);
		}
	};

	const shouldCancel = (): boolean => {
		try {
			return options.isCancelled?.() ?? false;
		} catch {
			return true;
		}
	};

	const runNext = async (): Promise<void> => {
		if (nextIndex >= items.length) return;
		if (shouldCancel()) {
			cancelRemaining();
			return;
		}
		const index = nextIndex++;
		try {
			results[index] = { status: 'fulfilled', value: await job(items[index], index) };
		} catch (reason) {
			results[index] = { status: 'rejected', reason };
		}
		completed++;
		report(index);
		return runNext();
	};

	await Promise.all(
		Array.from({ length: Math.min(BULK_REFRESH_CONCURRENCY, items.length) }, runNext),
	);
	return results;
}
