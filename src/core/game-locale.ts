/** Locale segment on Xbox paths (e.g. en-US, es-419, zh-Hans-CN, sr-Latn-RS). */
export const PLAY_LOCALE_SEGMENT_RE = /^[a-z]{2}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?$/;

const PLAY_LOCALE_PARSE_RE = /^([a-z]{2})(?:-([a-z]{4}))?(?:-([a-z]{2}|\d{3}))?$/i;

/** Case-insensitive parse + canonicalize (en-us → en-US, zh-hans-cn → zh-Hans-CN, es-419 → es-419). */
export function normalizePlayLocale(raw: string): string | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const match = PLAY_LOCALE_PARSE_RE.exec(trimmed);
	if (!match) return undefined;
	const lang = match[1].toLowerCase();
	const rawScript = match[2];
	const script = rawScript
		? `${rawScript[0].toUpperCase()}${rawScript.slice(1).toLowerCase()}`
		: undefined;
	const region = match[3]?.toUpperCase();
	const normalized = [lang, ...(script ? [script] : []), ...(region ? [region] : [])].join('-');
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
