// Strict Options ↔ service-worker protocol for background game-metadata refresh.
// Request carries productId only; worker builds every URL from durable seenGames.

import type { GameImageKind, GameSurface } from '../core/game-surfaces';
import { PRODUCT_ID_RE } from '../content/page-match';

export const REFRESH_GAME_METADATA = 'refresh-game-metadata';
export const REFRESH_GAME_METADATA_REPORT = 'refresh-game-metadata-report';
/** Reserved non-secret query hint, captured at content-script document_start. */
export const REFRESH_URL_HINT = 'padmonkRefresh';

export type RefreshChangedField = 'name' | 'slug' | 'cover' | 'surface';

export type RefreshGameMetadataResult =
	| { status: 'updated'; changed: RefreshChangedField[] }
	| { status: 'current' }
	| { status: 'no-cover' }
	| { status: 'timeout'; message: string }
	| { status: 'failed'; message: string };

export type RefreshGameMetadataRequest = {
	__padmonk: typeof REFRESH_GAME_METADATA;
	productId: string;
};

type RefreshGameMetadataReportBase = {
	__padmonk: typeof REFRESH_GAME_METADATA_REPORT;
	jobId: string;
	productId: string;
	surface: GameSurface;
};

/** Strict terminal report. Failed carries no caller-controlled error text. */
export type RefreshGameMetadataReport =
	| (RefreshGameMetadataReportBase & {
			/** Session completed after at least one durable sample. */
			outcome: 'completed';
			changed: RefreshChangedField[];
			/** True when at least one successful sample carried a valid image. */
			hadImage: boolean;
			imageKind?: GameImageKind;
	  })
	| (RefreshGameMetadataReportBase & {
			/** Persistence/authority failure. Worker supplies fixed safe error semantics. */
			outcome: 'failed';
	  });

export type WhoamiRefreshContext = {
	jobId: string;
	productId: string;
	attemptSurface: GameSurface;
};

export type WhoamiResponse = {
	tabId: number | null;
	frameId: number | null;
	refresh?: WhoamiRefreshContext;
};

const CHANGED_FIELDS = new Set<RefreshChangedField>(['name', 'slug', 'cover', 'surface']);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isGameSurface(value: unknown): value is GameSurface {
	return value === 'xbox-play' || value === 'play-preview';
}

function isGameImageKind(value: unknown): value is GameImageKind {
	return value === 'poster' || value === 'tile' || value === 'hero';
}

function parseChangedFields(value: unknown): RefreshChangedField[] | null {
	if (!Array.isArray(value)) return null;
	const out: RefreshChangedField[] = [];
	const seen = new Set<RefreshChangedField>();
	for (const item of value) {
		if (typeof item !== 'string' || !CHANGED_FIELDS.has(item as RefreshChangedField)) return null;
		const field = item as RefreshChangedField;
		if (seen.has(field)) continue;
		seen.add(field);
		out.push(field);
	}
	return out;
}

/** Canonical product id from caller input, or null when invalid. */
export function canonicalizeRefreshProductId(raw: unknown): string | null {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const upper = trimmed.toUpperCase();
	return PRODUCT_ID_RE.test(upper) ? upper : null;
}

export function parseRefreshGameMetadataRequest(value: unknown): RefreshGameMetadataRequest | null {
	if (!isRecord(value) || value.__padmonk !== REFRESH_GAME_METADATA) return null;
	if (Object.keys(value).length !== 2) return null;
	const productId = canonicalizeRefreshProductId(value.productId);
	if (!productId) return null;
	return { __padmonk: REFRESH_GAME_METADATA, productId };
}

export function parseRefreshGameMetadataReport(value: unknown): RefreshGameMetadataReport | null {
	if (!isRecord(value) || value.__padmonk !== REFRESH_GAME_METADATA_REPORT) return null;
	if (typeof value.jobId !== 'string' || value.jobId.length === 0 || value.jobId.length > 128) {
		return null;
	}
	const productId = canonicalizeRefreshProductId(value.productId);
	if (!productId) return null;
	if (!isGameSurface(value.surface)) return null;
	const base = {
		__padmonk: REFRESH_GAME_METADATA_REPORT,
		jobId: value.jobId,
		productId,
		surface: value.surface,
	} as const;
	const keys = Object.keys(value);
	if (value.outcome === 'failed') {
		const allowed = new Set(['__padmonk', 'jobId', 'productId', 'surface', 'outcome']);
		if (keys.some((key) => !allowed.has(key))) return null;
		return { ...base, outcome: 'failed' };
	}
	if (value.outcome !== 'completed') return null;
	const changed = parseChangedFields(value.changed);
	if (!changed || typeof value.hadImage !== 'boolean') return null;
	if ('imageKind' in value && value.imageKind !== undefined && !isGameImageKind(value.imageKind)) {
		return null;
	}
	const allowed = new Set([
		'__padmonk',
		'jobId',
		'productId',
		'surface',
		'outcome',
		'changed',
		'hadImage',
		'imageKind',
	]);
	if (keys.some((key) => !allowed.has(key))) return null;
	return {
		...base,
		outcome: 'completed',
		changed,
		hadImage: value.hadImage,
		...(isGameImageKind(value.imageKind) ? { imageKind: value.imageKind } : {}),
	};
}

export function isRefreshGameMetadataResult(value: unknown): value is RefreshGameMetadataResult {
	if (!isRecord(value) || typeof value.status !== 'string') return false;
	switch (value.status) {
		case 'updated': {
			const changed = parseChangedFields(value.changed);
			return changed !== null && changed.length > 0 && Object.keys(value).length === 2;
		}
		case 'current':
		case 'no-cover':
			return Object.keys(value).length === 1;
		case 'timeout':
		case 'failed':
			return typeof value.message === 'string' && Object.keys(value).length === 2;
		default:
			return false;
	}
}

export function isWhoamiRefreshContext(value: unknown): value is WhoamiRefreshContext {
	if (!isRecord(value)) return false;
	return (
		typeof value.jobId === 'string' &&
		value.jobId.length > 0 &&
		typeof value.productId === 'string' &&
		PRODUCT_ID_RE.test(value.productId) &&
		isGameSurface(value.attemptSurface) &&
		Object.keys(value).length === 3
	);
}

export function refreshGameMetadataRequest(productId: string): RefreshGameMetadataRequest {
	const canonical = canonicalizeRefreshProductId(productId);
	if (!canonical) {
		throw new Error('Invalid product id');
	}
	return { __padmonk: REFRESH_GAME_METADATA, productId: canonical };
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Options-page client. Request body is productId only; worker authorizes sender
 * and builds trusted refresh URLs from durable seenGames.
 */
export async function refreshGameMetadata(productId: string): Promise<RefreshGameMetadataResult> {
	const canonical = canonicalizeRefreshProductId(productId);
	if (!canonical) {
		return { status: 'failed', message: 'Invalid product id' };
	}
	try {
		const response: unknown = await chrome.runtime.sendMessage(
			refreshGameMetadataRequest(canonical),
		);
		return isRefreshGameMetadataResult(response)
			? response
			: { status: 'failed', message: 'Invalid refresh response' };
	} catch (error) {
		return { status: 'failed', message: errorMessage(error) };
	}
}
