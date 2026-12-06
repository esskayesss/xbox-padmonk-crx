import type { GameImageKind } from './game-surfaces';

export const STORE_IMAGE_HOST = 'store-images.s-microsoft.com';
const ALLOWED_STORE_IMAGE_HOSTS = new Set([STORE_IMAGE_HOST, 'images-eds-ssl.xboxlive.com']);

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
		if (!ALLOWED_STORE_IMAGE_HOSTS.has(parsed.hostname.toLowerCase())) return null;
		return parsed.href;
	} catch {
		return null;
	}
}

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
 * Atomic merge for seen-game image observations. Quality is poster > tile > hero
 * > unclassified. An observation replaces existing art only when its quality is
 * at least as high; a URL without kind never keeps an unrelated old kind and
 * never displaces classified art. imageKind without imageUrl is ignored.
 */
export function mergeSeenGameImageFields(
	existing: SeenGameImageFields | undefined,
	observation: { imageUrl?: string; imageKind?: GameImageKind },
): SeenGameImageFields {
	const keep = (): SeenGameImageFields =>
		existing?.imageUrl
			? {
					imageUrl: existing.imageUrl,
					...(existing.imageKind ? { imageKind: existing.imageKind } : {}),
				}
			: {};
	const obsUrl = normalizeStoreImageUrl(observation.imageUrl ?? '');
	if (!obsUrl) return keep();

	const exUrl = existing?.imageUrl;
	const exKind = existing?.imageKind;
	const obsKind = isValidImageKind(observation.imageKind)
		? observation.imageKind
		: obsUrl === exUrl
			? exKind
			: undefined;

	if (exUrl && imageKindRank(exKind) > imageKindRank(obsKind)) return keep();
	return obsKind ? { imageUrl: obsUrl, imageKind: obsKind } : { imageUrl: obsUrl };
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
