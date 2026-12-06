import { describe, expect, it } from 'vitest';
import {
	formatDiagnosticsReport,
	parseMainDiagnosticsSnapshot,
	parseTabDiagnosticsSnapshot,
	sanitizeDiagnosticsPath,
	type FallbackDiagnosticsSnapshot,
	type MainDiagnosticsSnapshot,
	type TabDiagnosticsSnapshot,
} from '../src/shared/diagnostics';

const VALID_MAIN: MainDiagnosticsSnapshot = {
	virtualPad: { connected: true, virtualIndex: 0 },
	effectiveEnabled: true,
	nativeSuppressed: false,
	yieldingToSite: false,
	pointerLock: {
		locked: true,
		ownsLock: false,
		lockTargetTag: 'video',
		lockRequestCount: 1,
		lockErrorCount: 0,
		lastLockError: null,
		keyboardLocked: false,
		lastKeyboardLockError: null,
	},
	blockingDialogVisible: false,
	fullscreenActive: true,
	overlayOpen: false,
};

describe('sanitizeDiagnosticsPath', () => {
	it('strips query parameters and hashes from host and pathname', () => {
		expect(
			sanitizeDiagnosticsPath({
				host: 'play.xbox.com?token=secret#frag',
				pathname: '/stream/9NCJSXWZTP88/halo?code=abc#hash',
			}),
		).toEqual({
			host: 'play.xbox.com',
			pathname: '/stream/9NCJSXWZTP88/halo',
		});
	});
});

describe('parseMainDiagnosticsSnapshot & parseTabDiagnosticsSnapshot', () => {
	it('accepts valid snapshots and rejects malformed/spoofed inputs', () => {
		expect(parseMainDiagnosticsSnapshot(VALID_MAIN)).toEqual(VALID_MAIN);
		expect(parseMainDiagnosticsSnapshot(null)).toBeNull();
		expect(parseMainDiagnosticsSnapshot({ ...VALID_MAIN, effectiveEnabled: 'yes' })).toBeNull();
		expect(
			parseMainDiagnosticsSnapshot({
				...VALID_MAIN,
				virtualPad: { connected: true, virtualIndex: -1 },
			}),
		).toBeNull();
		expect(
			parseMainDiagnosticsSnapshot({
				...VALID_MAIN,
				pointerLock: { ...VALID_MAIN.pointerLock, lockRequestCount: 1.5 },
			}),
		).toBeNull();
		expect(
			parseMainDiagnosticsSnapshot({
				...VALID_MAIN,
				pointerLock: { ...VALID_MAIN.pointerLock, keyboardLocked: 'yes' },
			}),
		).toBeNull();

		const tab: TabDiagnosticsSnapshot = {
			matchedTab: true,
			extensionVersion: '1.0.1',
			host: 'play.xbox.com',
			pathname: '/stream/9NCJSXWZTP88/halo?token=leak',
			productId: '9NCJSXWZTP88',
			activeProfileName: 'Default',
			durableEnabled: true,
			showHud: true,
			lockPointerOnClick: true,
			locale: 'en',
			toggleCombo: 'F8',
			helpCombo: 'Shift+F9',
			unlockCombo: 'Esc',
			main: VALID_MAIN,
		};
		const parsed = parseTabDiagnosticsSnapshot(tab);
		expect(parsed).not.toBeNull();
		expect(parsed?.pathname).toBe('/stream/9NCJSXWZTP88/halo');
		expect(parseTabDiagnosticsSnapshot({ ...tab, matchedTab: false })).toBeNull();
		expect(parseTabDiagnosticsSnapshot({ ...tab, main: { bad: true } })).toBeNull();
	});
});

describe('formatDiagnosticsReport', () => {
	it('formats both matched-tab and fallback reports as clean JSON', () => {
		const fallback: FallbackDiagnosticsSnapshot = {
			matchedTab: false,
			extensionVersion: '1.0.1',
			activeProfileName: 'Default',
			durableEnabled: true,
			showHud: false,
			lockPointerOnClick: true,
			locale: 'en',
			toggleCombo: 'F8',
			helpCombo: 'Shift+F9',
			unlockCombo: 'Shift+F8',
			profileCount: 2,
			note: 'Active tab is not a matched Xbox/tester surface or content bridge did not reply.',
		};
		const parsed = JSON.parse(formatDiagnosticsReport(fallback)) as FallbackDiagnosticsSnapshot;
		expect(parsed).toEqual(fallback);
	});
});
