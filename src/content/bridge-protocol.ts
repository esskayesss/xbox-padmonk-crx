// window.postMessage channel between the ISOLATED bridge and the MAIN driver.
//
// The page shares this channel and can forge any message, so the protocol is
// deliberately powerless in both directions:
//   - ISOLATED → MAIN carries only resolved runtime inputs (config, overlay
//     visibility, diagnostics requests, teardown). Forging them can only affect
//     the page's own environment, which page script already controls.
//   - MAIN → ISOLATED carries only read-only status and diagnostics replies.
//     Nothing here can mutate durable settings, open Options, or change
//     defaults: those stay behind trusted ISOLATED UI and trusted key events.
//
// Messages are scoped by a fixed tag plus a per-document channel id announced
// by MAIN, which filters cross-talk from stale documents/extension instances.

import type { MainDiagnosticsSnapshot } from '../shared/diagnostics';
import type { NativeSuppressionStatus } from './native-pad';

export const CHANNEL_TAG = '__padmonk';

/** Read-only MAIN runtime status mirrored into ISOLATED UI. */
export interface MainStatus {
	effectiveEnabled: boolean;
	nativeSuppressed: boolean;
	inNativeEpoch: boolean;
	overrideActive: boolean;
	mouseLStickActive: boolean;
	pointerLocked: boolean;
	/** Site owns pointer lock: padmonk yields to native mouse & keyboard. */
	yieldingToSite: boolean;
	padConnected: boolean;
}

export type ToMainMessage =
	| { kind: 'config'; config: unknown; enableAnyway: boolean }
	| { kind: 'overlay'; open: boolean }
	| { kind: 'release-pointer-lock' }
	| { kind: 'get-diagnostics'; requestId: string }
	| { kind: 'teardown' };

export type FromMainMessage =
	| { kind: 'ready'; channel: string }
	| { kind: 'status'; channel: string; status: MainStatus }
	| {
			kind: 'diagnostics';
			channel: string;
			requestId: string;
			snapshot: MainDiagnosticsSnapshot;
	  };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRequestId(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= 64;
}

function envelope(
	data: unknown,
	direction: 'to-main' | 'from-main',
): Record<string, unknown> | null {
	if (!isRecord(data) || data[CHANNEL_TAG] !== direction || !isRecord(data.message)) return null;
	return data.message;
}

/** Wrap a message for the shared window channel. */
export function wrapToMain(message: ToMainMessage): Record<string, unknown> {
	return { [CHANNEL_TAG]: 'to-main', message };
}

export function wrapFromMain(message: FromMainMessage): Record<string, unknown> {
	return { [CHANNEL_TAG]: 'from-main', message };
}

/** MAIN-side parser. Config stays `unknown`: MAIN always re-normalizes it. */
export function parseToMain(data: unknown): ToMainMessage | null {
	const message = envelope(data, 'to-main');
	if (!message) return null;
	switch (message.kind) {
		case 'config':
			return isRecord(message.config)
				? { kind: 'config', config: message.config, enableAnyway: message.enableAnyway === true }
				: null;
		case 'overlay':
			return typeof message.open === 'boolean' ? { kind: 'overlay', open: message.open } : null;
		case 'release-pointer-lock':
			return { kind: 'release-pointer-lock' };
		case 'get-diagnostics':
			return isRequestId(message.requestId)
				? { kind: 'get-diagnostics', requestId: message.requestId }
				: null;
		case 'teardown':
			return { kind: 'teardown' };
		default:
			return null;
	}
}

const STATUS_KEYS: readonly (keyof MainStatus)[] = [
	'effectiveEnabled',
	'nativeSuppressed',
	'inNativeEpoch',
	'overrideActive',
	'mouseLStickActive',
	'pointerLocked',
	'yieldingToSite',
	'padConnected',
];

function parseStatus(value: unknown): MainStatus | null {
	if (!isRecord(value) || !STATUS_KEYS.every((key) => typeof value[key] === 'boolean')) return null;
	return Object.fromEntries(STATUS_KEYS.map((key) => [key, value[key]])) as unknown as MainStatus;
}

/** ISOLATED-side parser. Diagnostics snapshots are validated separately. */
export function parseFromMain(data: unknown): FromMainMessage | null {
	const message = envelope(data, 'from-main');
	if (!message || !isRequestId(message.channel)) return null;
	const channel = message.channel;
	switch (message.kind) {
		case 'ready':
			return { kind: 'ready', channel };
		case 'status': {
			const status = parseStatus(message.status);
			return status ? { kind: 'status', channel, status } : null;
		}
		case 'diagnostics':
			return isRequestId(message.requestId)
				? {
						kind: 'diagnostics',
						channel,
						requestId: message.requestId,
						snapshot: message.snapshot as MainDiagnosticsSnapshot,
					}
				: null;
		default:
			return null;
	}
}

/** Fold native epoch status into the mirrored MAIN status shape. */
export function epochFields(
	status: NativeSuppressionStatus,
): Pick<MainStatus, 'effectiveEnabled' | 'nativeSuppressed' | 'inNativeEpoch' | 'overrideActive'> {
	return {
		effectiveEnabled: status.effectiveEnabled,
		nativeSuppressed: status.autoSuppressed,
		inNativeEpoch: status.inNativeEpoch,
		overrideActive: status.overrideActive,
	};
}

/**
 * The first MAIN channel seen wins for the document's lifetime. Returns the
 * channel to keep, or null when `incoming` must be ignored (a page script
 * replaying or forging `ready`/`status` with another channel id).
 */
export function acceptMainChannel(established: string | null, incoming: string): string | null {
	return established === null || established === incoming ? incoming : null;
}
