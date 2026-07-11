import type { TabProfile } from '../core/profiles';

/** Explicit picks are sticky only within content-script document lifetime. */
export function explicitOverrideForDocument(
	tab: TabProfile | null,
	documentToken: string,
	productId: string | null,
): string | null {
	return tab?.explicit === true &&
		tab.documentToken === documentToken &&
		tab.productId === productId
		? tab.profileId
		: null;
}
