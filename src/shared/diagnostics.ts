// Local-only diagnostics snapshot protocol & formatting (zero telemetry).
// Used by Popup ("Copy diagnostics") to request runtime state from the active
// matched tab's isolated bridge + MAIN inject coordinator.

/** Local-only pointer-lock counters and ownership for bug reports. */
export interface PointerLockDiagnostics {
	locked: boolean;
	ownsLock: boolean;
	lockTargetTag: string | null;
	lockRequestCount: number;
	lockErrorCount: number;
	lastLockError: string | null;
	keyboardLocked: boolean;
	lastKeyboardLockError: string | null;
}

export const GET_DIAGNOSTICS = 'get-diagnostics';
export const DIAGNOSTICS_SNAPSHOT = 'diagnostics-snapshot';

export interface MainDiagnosticsSnapshot {
	virtualPad: {
		connected: boolean;
		virtualIndex: number | null;
	};
	effectiveEnabled: boolean;
	nativeSuppressed: boolean;
	/** Site owns pointer lock (native mouse & keyboard); padmonk passes input through. */
	yieldingToSite: boolean;
	pointerLock: PointerLockDiagnostics;
	blockingDialogVisible: boolean;
	fullscreenActive: boolean;
	overlayOpen: boolean;
}

export interface TabDiagnosticsSnapshot {
	matchedTab: true;
	extensionVersion: string;
	host: string;
	pathname: string;
	productId: string | null;
	activeProfileName: string;
	durableEnabled: boolean;
	showHud: boolean;
	lockPointerOnClick: boolean;
	locale: string;
	toggleCombo: string;
	helpCombo: string;
	unlockCombo: string;
	main: MainDiagnosticsSnapshot | null;
}

export interface FallbackDiagnosticsSnapshot {
	matchedTab: false;
	extensionVersion: string;
	activeProfileName: string;
	durableEnabled: boolean;
	showHud: boolean;
	lockPointerOnClick: boolean;
	locale: string;
	toggleCombo: string;
	helpCombo: string;
	unlockCombo: string;
	profileCount: number;
	note: string;
}

export type DiagnosticsReport = TabDiagnosticsSnapshot | FallbackDiagnosticsSnapshot;

const MAX_DIAG_STRING_LEN = 120;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isBoundedNullableString(value: unknown): value is string | null {
	return value === null || (typeof value === 'string' && value.length <= MAX_DIAG_STRING_LEN);
}

/**
 * Strip query strings and hashes from host/pathname so diagnostics never carry
 * auth tokens, invite codes, or session parameters.
 */
export function sanitizeDiagnosticsPath(input: { host: string; pathname: string }): {
	host: string;
	pathname: string;
} {
	const host = input.host.trim().split(/[/?#]/, 1)[0] ?? '';
	const pathname = (input.pathname.split(/[?#]/, 1)[0] ?? '/').trim() || '/';
	return { host, pathname };
}

/**
 * Strictly validate an untrusted MAIN-world diagnostics snapshot before the
 * isolated bridge forwards it to Popup.
 */
export function parseMainDiagnosticsSnapshot(raw: unknown): MainDiagnosticsSnapshot | null {
	if (!isRecord(raw)) return null;
	if (
		!isRecord(raw.virtualPad) ||
		typeof raw.virtualPad.connected !== 'boolean' ||
		(raw.virtualPad.virtualIndex !== null && !isNonNegativeInt(raw.virtualPad.virtualIndex)) ||
		typeof raw.effectiveEnabled !== 'boolean' ||
		typeof raw.nativeSuppressed !== 'boolean' ||
		typeof raw.yieldingToSite !== 'boolean' ||
		!isRecord(raw.pointerLock) ||
		typeof raw.pointerLock.locked !== 'boolean' ||
		typeof raw.pointerLock.ownsLock !== 'boolean' ||
		!isBoundedNullableString(raw.pointerLock.lockTargetTag) ||
		!isNonNegativeInt(raw.pointerLock.lockRequestCount) ||
		!isNonNegativeInt(raw.pointerLock.lockErrorCount) ||
		!isBoundedNullableString(raw.pointerLock.lastLockError) ||
		typeof raw.pointerLock.keyboardLocked !== 'boolean' ||
		!isBoundedNullableString(raw.pointerLock.lastKeyboardLockError) ||
		typeof raw.blockingDialogVisible !== 'boolean' ||
		typeof raw.fullscreenActive !== 'boolean' ||
		typeof raw.overlayOpen !== 'boolean'
	) {
		return null;
	}
	return {
		virtualPad: {
			connected: raw.virtualPad.connected,
			virtualIndex: raw.virtualPad.virtualIndex,
		},
		effectiveEnabled: raw.effectiveEnabled,
		nativeSuppressed: raw.nativeSuppressed,
		yieldingToSite: raw.yieldingToSite,
		pointerLock: {
			locked: raw.pointerLock.locked,
			ownsLock: raw.pointerLock.ownsLock,
			lockTargetTag: raw.pointerLock.lockTargetTag,
			lockRequestCount: raw.pointerLock.lockRequestCount,
			lockErrorCount: raw.pointerLock.lockErrorCount,
			lastLockError: raw.pointerLock.lastLockError,
			keyboardLocked: raw.pointerLock.keyboardLocked,
			lastKeyboardLockError: raw.pointerLock.lastKeyboardLockError,
		},
		blockingDialogVisible: raw.blockingDialogVisible,
		fullscreenActive: raw.fullscreenActive,
		overlayOpen: raw.overlayOpen,
	};
}

/** Strictly validate a TabDiagnosticsSnapshot returned from an active tab bridge. */
export function parseTabDiagnosticsSnapshot(raw: unknown): TabDiagnosticsSnapshot | null {
	if (!isRecord(raw) || raw.matchedTab !== true) return null;
	if (
		typeof raw.extensionVersion !== 'string' ||
		typeof raw.host !== 'string' ||
		typeof raw.pathname !== 'string' ||
		!isBoundedNullableString(raw.productId) ||
		typeof raw.activeProfileName !== 'string' ||
		typeof raw.durableEnabled !== 'boolean' ||
		typeof raw.showHud !== 'boolean' ||
		typeof raw.lockPointerOnClick !== 'boolean' ||
		typeof raw.locale !== 'string' ||
		typeof raw.toggleCombo !== 'string' ||
		typeof raw.helpCombo !== 'string' ||
		typeof raw.unlockCombo !== 'string'
	) {
		return null;
	}
	const main = raw.main === null ? null : parseMainDiagnosticsSnapshot(raw.main);
	if (raw.main !== null && main === null) return null;
	const { host, pathname } = sanitizeDiagnosticsPath({
		host: raw.host,
		pathname: raw.pathname,
	});
	return {
		matchedTab: true,
		extensionVersion: raw.extensionVersion.slice(0, MAX_DIAG_STRING_LEN),
		host,
		pathname,
		productId: raw.productId,
		activeProfileName: raw.activeProfileName.slice(0, MAX_DIAG_STRING_LEN),
		durableEnabled: raw.durableEnabled,
		showHud: raw.showHud,
		lockPointerOnClick: raw.lockPointerOnClick,
		locale: raw.locale.slice(0, 32),
		toggleCombo: raw.toggleCombo.slice(0, MAX_DIAG_STRING_LEN),
		helpCombo: raw.helpCombo.slice(0, MAX_DIAG_STRING_LEN),
		unlockCombo: raw.unlockCombo.slice(0, MAX_DIAG_STRING_LEN),
		main,
	};
}

/** Format a diagnostics report as readable indented JSON for bug reports. */
export function formatDiagnosticsReport(report: DiagnosticsReport): string {
	return JSON.stringify(report, null, 2);
}
