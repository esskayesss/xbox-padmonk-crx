import type { RefreshUiState } from './mapping-page-helpers';

/**
 * Advance a refresh generation and discard its visible state.
 *
 * A removed row must not retain `refreshing`: failed removal recovery needs an
 * immediately usable row, while a later re-registration starts from idle.
 */
export function invalidateRefreshEntry(
	refreshGenerations: Readonly<Record<string, number>>,
	refreshStates: Readonly<Record<string, RefreshUiState>>,
	productId: string,
): { refreshGenerations: Record<string, number>; refreshStates: Record<string, RefreshUiState> } {
	const { [productId]: _discardedState, ...nextRefreshStates } = refreshStates;
	return {
		refreshGenerations: {
			...refreshGenerations,
			[productId]: (refreshGenerations[productId] ?? 0) + 1,
		},
		refreshStates: nextRefreshStates,
	};
}
