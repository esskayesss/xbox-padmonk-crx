/** Locale segment on www.xbox.com paths (e.g. en-US). */
export const PLAY_LOCALE_SEGMENT_RE = /^[a-z]{2}(?:-[A-Z]{2})?$/;

/** Case-insensitive parse + canonicalize (en-us → en-US). */
export function normalizePlayLocale(raw: string): string | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const match = /^([a-z]{2})(?:-([a-z]{2}))?$/i.exec(trimmed);
	if (!match) return undefined;
	const lang = match[1].toLowerCase();
	const region = match[2]?.toUpperCase();
	const normalized = region ? `${lang}-${region}` : lang;
	return PLAY_LOCALE_SEGMENT_RE.test(normalized) ? normalized : undefined;
}

export function playLocaleFromPathname(pathname: string): string | undefined {
	const seg = pathname.split('/').filter(Boolean)[0];
	return seg ? normalizePlayLocale(seg) : undefined;
}

/** Play-preview has no locale path segment; prefer document, then browser language. */
export function resolvePlayPreviewLocale(
	pathLocale?: string,
	documentLanguage?: string | null,
	browserLanguage?: string | null,
): string {
	return (
		normalizePlayLocale(pathLocale ?? '') ??
		normalizePlayLocale(documentLanguage ?? '') ??
		normalizePlayLocale(browserLanguage ?? '') ??
		'en-US'
	);
}

export function seenGameLocaleImportValid(entry: Record<string, unknown>): boolean {
	if (!('locale' in entry) || entry.locale === undefined) return true;
	return typeof entry.locale === 'string' && normalizePlayLocale(entry.locale) !== undefined;
}

export function seenGameObservationLocaleValid(value: Record<string, unknown>): boolean {
	if (!('locale' in value) || value.locale === undefined) return true;
	return typeof value.locale === 'string' && normalizePlayLocale(value.locale) !== undefined;
}
