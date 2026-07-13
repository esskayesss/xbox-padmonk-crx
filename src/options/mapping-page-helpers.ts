import { buildGameLaunchUrl, buildRefreshAttemptOrder } from '../content/game-metadata';
import { PRODUCT_ID_RE } from '../content/page-match';
import type { SeenGame } from '../core/profiles';
import type { BulkRefreshResult } from './bulk-refresh-queue';
import type { RefreshGameMetadataResult } from '../shared/game-metadata-refresh-protocol';

export type RefreshUiState =
	| 'idle'
	| 'refreshing'
	| 'updated'
	| 'current'
	| 'no-cover'
	| 'timeout'
	| 'failed';

/** Only canonical Xbox IDs may navigate or start background metadata refresh. */
export function isRefreshableGameId(productId: string): boolean {
	return PRODUCT_ID_RE.test(productId);
}

/** Stable user-facing game detail URL. Never returns a launch route. */
export function gameDetailsUrl(productId: string, game: SeenGame): string | null {
	if (!isRefreshableGameId(productId)) return null;
	return buildRefreshAttemptOrder(productId, game)[0]?.url ?? null;
}

/** Launch always targets stable xbox.com; stored surface remains refresh metadata only. */
export function gameLaunchUrl(productId: string, game: SeenGame): string | null {
	if (!isRefreshableGameId(productId)) return null;
	return buildGameLaunchUrl('xbox-play', productId, game);
}

/** Collapse worker refresh outcomes into compact per-row UI state. */
export function refreshUiStateFromResult(result: RefreshGameMetadataResult): RefreshUiState {
	return result.status;
}

export type BulkRefreshSummary = {
	updated: number;
	current: number;
	noCover: number;
	failed: number;
	cancelled: number;
};

/** Collapse queue terminal states into one localized bulk-refresh summary. */
export function summarizeBulkRefreshResults(
	results: readonly BulkRefreshResult<RefreshGameMetadataResult>[],
): BulkRefreshSummary {
	return results.reduce<BulkRefreshSummary>(
		(summary, result) => {
			if (result.status === 'cancelled') {
				summary.cancelled++;
				return summary;
			}
			if (result.status === 'rejected') {
				summary.failed++;
				return summary;
			}
			switch (result.value.status) {
				case 'updated':
					summary.updated++;
					break;
				case 'current':
					summary.current++;
					break;
				case 'no-cover':
					summary.noCover++;
					break;
				case 'timeout':
				case 'failed':
					summary.failed++;
					break;
			}
			return summary;
		},
		{ updated: 0, current: 0, noCover: 0, failed: 0, cancelled: 0 },
	);
}
