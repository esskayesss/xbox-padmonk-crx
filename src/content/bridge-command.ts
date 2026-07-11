// Strict parser for page-world commands received by the isolated bridge.
// This is input validation only, not an origin/authentication boundary: matching
// page scripts can still post these messages. Durable mutations stay narrow and
// worker-owned; profile IDs are revalidated against fresh storage in bridge.ts.

export type MainBridgeCommand =
	| { type: 'hello' }
	| { type: 'set-enabled'; enabled: boolean }
	| { type: 'set-active-profile'; profileId: string }
	| { type: 'save-as-default' }
	| { type: 'open-options' };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
	const actual = Object.keys(value);
	return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

/** Reject malformed, widened, and payload-bearing fixed-action commands. */
export function parseMainBridgeCommand(value: unknown): MainBridgeCommand | null {
	if (!isRecord(value) || typeof value.__padmonk !== 'string') return null;

	switch (value.__padmonk) {
		case 'hello':
			return hasOnlyKeys(value, ['__padmonk']) ? { type: 'hello' } : null;
		case 'set-enabled':
			return hasOnlyKeys(value, ['__padmonk', 'enabled']) && typeof value.enabled === 'boolean'
				? { type: 'set-enabled', enabled: value.enabled }
				: null;
		case 'set-active-profile':
			return hasOnlyKeys(value, ['__padmonk', 'profileId']) &&
				typeof value.profileId === 'string' &&
				value.profileId.trim() !== ''
				? { type: 'set-active-profile', profileId: value.profileId }
				: null;
		case 'save-as-default':
			return hasOnlyKeys(value, ['__padmonk']) ? { type: 'save-as-default' } : null;
		case 'open-options':
			return hasOnlyKeys(value, ['__padmonk']) ? { type: 'open-options' } : null;
		default:
			return null;
	}
}
