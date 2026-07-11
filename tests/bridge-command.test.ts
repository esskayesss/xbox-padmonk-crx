import { describe, expect, it } from 'vitest';
import { parseMainBridgeCommand } from '../src/content/bridge-command';

describe('parseMainBridgeCommand', () => {
	it.each([
		[{ __padmonk: 'hello' }, { type: 'hello' }],
		[
			{ __padmonk: 'set-enabled', enabled: true },
			{ type: 'set-enabled', enabled: true },
		],
		[
			{ __padmonk: 'set-active-profile', profileId: 'profile-1' },
			{ type: 'set-active-profile', profileId: 'profile-1' },
		],
		[{ __padmonk: 'save-as-default' }, { type: 'save-as-default' }],
		[{ __padmonk: 'open-options' }, { type: 'open-options' }],
	])('accepts exact supported command %#', (input, expected) => {
		expect(parseMainBridgeCommand(input)).toEqual(expected);
	});

	it.each([
		null,
		[],
		{ __padmonk: 'set-enabled', enabled: 'true' },
		{ __padmonk: 'set-enabled' },
		{ __padmonk: 'set-active-profile', profileId: '' },
		{ __padmonk: 'set-active-profile', profileId: '   ' },
		{ __padmonk: 'set-active-profile', profileId: 7 },
		{ __padmonk: 'save-as-default', profileId: 'profile-1' },
		{ __padmonk: 'open-options', url: 'https://attacker.example' },
		{ __padmonk: 'hello', config: {} },
		{ __padmonk: 'unknown' },
	])('rejects malformed, widened, and arbitrary-action input %#', (input) => {
		expect(parseMainBridgeCommand(input)).toBeNull();
	});
});
