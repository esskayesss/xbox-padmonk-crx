import type { GameImageKind } from './game-surfaces';

export const STORE_IMAGE_HOST = 'store-images.s-microsoft.com';

/** Canonical https Microsoft Store catalog image URL, or null when rejected. */
export function normalizeStoreImageUrl(raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	let url: string;
	if (trimmed.startsWith('//')) {
		url = `https:${trimmed}`;
	} else if (trimmed.startsWith('https://')) {
		url = trimmed;
	} else {
		return null;
	}
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== 'https:') return null;
		if (parsed.username || parsed.password) return null;
		if (parsed.port) return null;
		if (parsed.hostname.toLowerCase() !== STORE_IMAGE_HOST) return null;
		return parsed.href;
	} catch {
		return null;
	}
}

/** @deprecated Use normalizeStoreImageUrl */
export const normalizeCatalogImageUrl = normalizeStoreImageUrl;

export function isValidStoreImageUrl(value: unknown): value is string {
	return typeof value === 'string' && normalizeStoreImageUrl(value) !== null;
}

export function isValidImageKind(value: unknown): value is GameImageKind {
	return value === 'poster' || value === 'tile' || value === 'hero';
}

/** Durable art quality order. Higher quality may replace lower, never reverse. */
export function imageKindRank(kind: GameImageKind | undefined): number {
	switch (kind) {
		case 'poster':
			return 3;
		case 'tile':
			return 2;
		case 'hero':
			return 1;
		default:
			return 0;
	}
}

export interface SeenGameImageFields {
	imageUrl?: string;
	imageKind?: GameImageKind;
}

/** Drop imageKind when imageUrl is absent (normalize/import). */
export function coerceSeenGameImageFields(
	imageUrl: unknown,
	imageKind: unknown,
): SeenGameImageFields {
	const normalizedUrl =
		typeof imageUrl === 'string' && imageUrl.trim()
			? (normalizeStoreImageUrl(imageUrl) ?? undefined)
			: undefined;
	const kind = isValidImageKind(imageKind) ? imageKind : undefined;
	if (!normalizedUrl) return {};
	if (!kind) return { imageUrl: normalizedUrl };
	return { imageUrl: normalizedUrl, imageKind: kind };
}

/**
 * Atomic merge for seen-game image observations. Quality is poster > tile > hero.
 * Hero fills missing/legacy art or replaces hero only; tile upgrades hero and
 * poster upgrades everything. URL without kind does not keep an old kind for a
 * different URL. imageKind without imageUrl is ignored.
 */
export function mergeSeenGameImageFields(
	existing: SeenGameImageFields | undefined,
	observation: { imageUrl?: string; imageKind?: GameImageKind },
): SeenGameImageFields {
	const obsUrlRaw = observation.imageUrl?.trim();
	const obsKind = isValidImageKind(observation.imageKind) ? observation.imageKind : undefined;

	if (!obsUrlRaw && obsKind) {
		return {
			...(existing?.imageUrl ? { imageUrl: existing.imageUrl } : {}),
			...(existing?.imageUrl && existing?.imageKind ? { imageKind: existing.imageKind } : {}),
		};
	}

	if (!obsUrlRaw) {
		return {
			...(existing?.imageUrl ? { imageUrl: existing.imageUrl } : {}),
			...(existing?.imageUrl && existing?.imageKind ? { imageKind: existing.imageKind } : {}),
		};
	}

	const obsUrl = normalizeStoreImageUrl(obsUrlRaw);
	if (!obsUrl) {
		return {
			...(existing?.imageUrl ? { imageUrl: existing.imageUrl } : {}),
			...(existing?.imageUrl && existing?.imageKind ? { imageKind: existing.imageKind } : {}),
		};
	}

	const exUrl = existing?.imageUrl;
	const exKind = existing?.imageKind;

	let kind: GameImageKind | undefined;
	if (obsKind) {
		kind = obsKind;
	} else if (exUrl === obsUrl) {
		kind = exKind;
	} else {
		kind = undefined;
	}

	if (!exUrl) {
		return kind ? { imageUrl: obsUrl, imageKind: kind } : { imageUrl: obsUrl };
	}

	if (kind) {
		if (imageKindRank(exKind) > imageKindRank(kind)) {
			return exKind ? { imageUrl: exUrl, imageKind: exKind } : { imageUrl: exUrl };
		}
		return { imageUrl: obsUrl, imageKind: kind };
	}

	if (obsUrl !== exUrl) {
		return { imageUrl: obsUrl };
	}

	return exKind ? { imageUrl: exUrl, imageKind: exKind } : { imageUrl: exUrl };
}

export function seenGameImageImportValid(entry: Record<string, unknown>): boolean {
	if ('imageKind' in entry && entry.imageKind !== undefined) {
		if (!isValidImageKind(entry.imageKind)) return false;
		if (
			!('imageUrl' in entry) ||
			typeof entry.imageUrl !== 'string' ||
			!isValidStoreImageUrl(entry.imageUrl)
		) {
			return false;
		}
	}
	if ('imageUrl' in entry && entry.imageUrl !== undefined) {
		if (!isValidStoreImageUrl(entry.imageUrl)) return false;
	}
	return true;
}

export function seenGameObservationImageValid(value: Record<string, unknown>): boolean {
	if ('imageKind' in value && value.imageKind !== undefined) {
		if (!isValidImageKind(value.imageKind)) return false;
		if (
			!('imageUrl' in value) ||
			typeof value.imageUrl !== 'string' ||
			!normalizeStoreImageUrl(value.imageUrl)
		) {
			return false;
		}
	}
	return true;
}
