// Popup → active-tab bridge query for the live per-document profile context.
// Replaces the old chrome.storage.session tab records: the bridge keeps its
// explicit pick in memory and answers directly (chrome.tabs.sendMessage needs
// no extra manifest permission).

export const TAB_STATE = 'tab-state';

export interface TabState {
	productId: string | null;
	slug: string | null;
	activeProfileId: string | null;
}

function nullableString(value: unknown): value is string | null {
	return value === null || typeof value === 'string';
}

export function parseTabState(value: unknown): TabState | null {
	if (typeof value !== 'object' || value === null) return null;
	const raw = value as Record<string, unknown>;
	return nullableString(raw.productId) &&
		nullableString(raw.slug) &&
		nullableString(raw.activeProfileId)
		? { productId: raw.productId, slug: raw.slug, activeProfileId: raw.activeProfileId }
		: null;
}

/**
 * Ask the active tab's top-frame bridge for its live context; null off matched
 * pages, on error, or when a stalled/paused tab does not answer within `timeoutMs`.
 */
export function queryTabState(tabId: number, timeoutMs = 800): Promise<TabState | null> {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (state: TabState | null): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(state);
		};
		const timer = setTimeout(() => finish(null), timeoutMs);
		try {
			Promise.resolve(
				chrome.tabs.sendMessage(tabId, { __padmonk: TAB_STATE }, { frameId: 0 }),
			).then(
				(response: unknown) => finish(parseTabState(response)),
				() => finish(null), // No receiver: not a matched surface (or still loading).
			);
		} catch {
			finish(null);
		}
	});
}
