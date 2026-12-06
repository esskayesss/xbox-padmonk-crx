// Seen-game registry: normalization and the single merge policy for partial
// live metadata observations.

import { coerceSeenGameImageFields, mergeSeenGameImageFields } from './game-art';
import { normalizePlayLocale } from './game-locale';
import { isRecord, isSafeRecordKey } from './import-validation';
import type { SeenGame, SeenGameObservation } from './profiles-types';

function finiteNum(value: unknown, fallback: number): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Coerce one raw registry entry. */
export function normalizeSeenGame(raw: Record<string, unknown>, now: number): SeenGame {
	const surface =
		raw.surface === 'xbox-play' || raw.surface === 'play-preview' ? raw.surface : undefined;
	const image = coerceSeenGameImageFields(raw.imageUrl, raw.imageKind);
	const locale = typeof raw.locale === 'string' ? normalizePlayLocale(raw.locale) : undefined;
	return {
		name: typeof raw.name === 'string' ? raw.name : '',
		slug: typeof raw.slug === 'string' ? raw.slug : '',
		lastSeen: finiteNum(raw.lastSeen, now),
		...(image.imageUrl ? { imageUrl: image.imageUrl } : {}),
		...(image.imageKind ? { imageKind: image.imageKind } : {}),
		...(surface ? { surface } : {}),
		...(locale ? { locale } : {}),
	};
}

/** Coerce a raw registry; keys kept as-is (excluding prototype and blank keys). */
export function normalizeSeenGames(raw: unknown, now: number): Record<string, SeenGame> {
	const seenGames: Record<string, SeenGame> = {};
	if (!isRecord(raw)) return seenGames;
	for (const [key, value] of Object.entries(raw)) {
		if (!isSafeRecordKey(key) || key.trim().length === 0 || !isRecord(value)) continue;
		seenGames[key] = normalizeSeenGame(value, now);
	}
	return seenGames;
}

function richerText(existing: string, incoming: string | undefined): string {
	const candidate = incoming?.trim() ?? '';
	if (!candidate) return existing;
	return candidate.length > existing.trim().length ? candidate : existing;
}

/**
 * Trusted surface observations (identity-bound h1/route) replace the stored
 * text even when shorter; legacy observations keep richer-text behavior.
 */
function mergeText(
	existing: string | undefined,
	incoming: string | undefined,
	trusted: boolean,
): string {
	const value = incoming?.trim() ?? '';
	if (!value) return existing ?? '';
	return trusted ? value : richerText(existing ?? '', value);
}

/**
 * Pure, single-source merge policy for partial live metadata observations.
 * Empty samples never erase trusted name, slug, image, surface, or locale.
 */
export function mergeSeenGameObservation(
	existing: SeenGame | undefined,
	observation: SeenGameObservation,
	now: number,
): SeenGame {
	const trusted = observation.surface !== undefined;
	const image = mergeSeenGameImageFields(existing, {
		imageUrl: observation.imageUrl,
		imageKind: observation.imageKind,
	});
	const surface = observation.surface ?? existing?.surface;
	const locale =
		(observation.locale ? normalizePlayLocale(observation.locale) : undefined) ?? existing?.locale;
	return {
		name: mergeText(existing?.name, observation.name, trusted),
		slug: mergeText(existing?.slug, observation.slug, trusted),
		// Real route visits touch once; later art/title enrichment preserves
		// this timestamp rather than making sort order churn.
		lastSeen: observation.touchLastSeen || !existing ? now : existing.lastSeen,
		...(image.imageUrl ? { imageUrl: image.imageUrl } : {}),
		...(image.imageKind ? { imageKind: image.imageKind } : {}),
		...(surface ? { surface } : {}),
		...(locale ? { locale } : {}),
	};
}
