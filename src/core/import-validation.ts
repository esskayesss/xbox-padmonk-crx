// Strict JSON-shape validators shared by destructive import boundaries.
// Normalizers recover trusted stored data. These guards reject malformed wire data
// before it can replace durable state.

import { seenGameImageImportValid } from './game-art';
import { seenGameLocaleImportValid } from './game-locale';
import { locales } from './i18n';
import type { Action, Bindings, Combo } from './types';

const UNSAFE_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Reject property keys that can mutate or read Object.prototype on plain records. */
export function isSafeRecordKey(key: string): boolean {
	return !UNSAFE_RECORD_KEYS.has(key);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
	return Object.keys(value).every((key) => allowed.includes(key));
}

export function isNonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.trim().length > 0;
}

export function isFiniteNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}

export function isSupportedLocale(value: unknown): boolean {
	return typeof value === 'string' && (locales as readonly string[]).includes(value);
}

export function isAction(value: unknown): value is Action {
	if (!isRecord(value) || typeof value.t !== 'string') return false;
	if (value.t === 'b') {
		return (
			hasOnlyKeys(value, ['t', 'i']) &&
			typeof value.i === 'number' &&
			Number.isInteger(value.i) &&
			value.i >= 0 &&
			value.i <= 16
		);
	}
	return (
		value.t === 'a' &&
		hasOnlyKeys(value, ['t', 'a', 'v']) &&
		(value.a === 0 || value.a === 1) &&
		(value.v === -1 || value.v === 1)
	);
}

export function isBindings(value: unknown): value is Bindings {
	if (!isRecord(value)) return false;
	const entries = Object.entries(value);
	return (
		entries.length > 0 &&
		entries.every(
			([inputId, action]) =>
				isNonEmptyString(inputId) && isSafeRecordKey(inputId) && isAction(action),
		)
	);
}

export function isCombo(value: unknown): value is Combo {
	return (
		isRecord(value) &&
		hasOnlyKeys(value, ['code', 'ctrl', 'alt', 'shift', 'meta']) &&
		isNonEmptyString(value.code) &&
		typeof value.ctrl === 'boolean' &&
		typeof value.alt === 'boolean' &&
		typeof value.shift === 'boolean' &&
		typeof value.meta === 'boolean'
	);
}

export function isNonEmptyStringMap(value: unknown): value is Record<string, string> {
	return (
		isRecord(value) &&
		Object.entries(value).every(
			([key, entry]) => isNonEmptyString(key) && isSafeRecordKey(key) && isNonEmptyString(entry),
		)
	);
}

export function isSeenGames(value: unknown): boolean {
	return (
		isRecord(value) &&
		Object.entries(value).every(
			([productId, entry]) =>
				isNonEmptyString(productId) &&
				isSafeRecordKey(productId) &&
				isRecord(entry) &&
				hasOnlyKeys(entry, [
					'name',
					'slug',
					'lastSeen',
					'imageUrl',
					'surface',
					'imageKind',
					'locale',
				]) &&
				// Touch-only observations intentionally create a canonical placeholder
				// before title/slug metadata arrives. Preserve empty strings losslessly.
				typeof entry.name === 'string' &&
				typeof entry.slug === 'string' &&
				isFiniteNumber(entry.lastSeen) &&
				(!('imageUrl' in entry) || isNonEmptyString(entry.imageUrl)) &&
				(!('surface' in entry) ||
					entry.surface === 'xbox-play' ||
					entry.surface === 'play-preview') &&
				(!('imageKind' in entry) ||
					entry.imageKind === 'poster' ||
					entry.imageKind === 'tile' ||
					entry.imageKind === 'hero') &&
				seenGameImageImportValid(entry) &&
				seenGameLocaleImportValid(entry),
		)
	);
}
