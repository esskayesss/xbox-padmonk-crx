import { describe, expect, it } from 'vitest';
import {
	PLAY_LOCALE_SEGMENT_RE,
	normalizePlayLocale,
	playLocaleFromPathname,
	resolvePlayPreviewLocale,
	seenGameLocaleImportValid,
	seenGameObservationLocaleValid,
} from '../src/core/game-locale';

describe('Xbox BCP-47 locale support', () => {
	it('accepts and canonicalizes language, script+region, and numeric region subtags', () => {
		expect(normalizePlayLocale('en-us')).toBe('en-US');
		expect(normalizePlayLocale('es-419')).toBe('es-419');
		expect(normalizePlayLocale('zh-hans-cn')).toBe('zh-Hans-CN');
		expect(normalizePlayLocale('SR-latn-rs')).toBe('sr-Latn-RS');
		expect(normalizePlayLocale('ja')).toBe('ja');
		expect(normalizePlayLocale('zh-Hant')).toBe('zh-Hant');

		for (const canonical of ['en-US', 'es-419', 'zh-Hans-CN', 'sr-Latn-RS', 'ja', 'zh-Hant']) {
			expect(PLAY_LOCALE_SEGMENT_RE.test(canonical), canonical).toBe(true);
		}
	});

	it('rejects malformed or non-BCP-47 locale strings', () => {
		for (const bad of [
			'',
			' ',
			'english',
			'en_US',
			'e-US',
			'en-USA',
			'en-41',
			'zh-Ha-CN',
			'zh-Hans-41',
			'zh-Hans-CN-extra',
			'12-US',
		]) {
			expect(normalizePlayLocale(bad), bad).toBeUndefined();
			expect(PLAY_LOCALE_SEGMENT_RE.test(bad), bad).toBe(false);
		}
	});

	it('extracts and resolves BCP-47 locales from pathnames and fallback languages', () => {
		expect(playLocaleFromPathname('/zh-hans-cn/game-hub/9N872NBW5XG5/halo')).toBe('zh-Hans-CN');
		expect(playLocaleFromPathname('/es-419/stream/9N872NBW5XG5/halo')).toBe('es-419');
		expect(playLocaleFromPathname('/stream/9N872NBW5XG5/halo')).toBeUndefined();
		expect(resolvePlayPreviewLocale('es-419', 'en-US', 'fr-FR')).toBe('es-419');
		expect(resolvePlayPreviewLocale(undefined, 'sr-latn-rs', 'en-US')).toBe('sr-Latn-RS');
	});

	it('keeps import and observation locale validators aligned', () => {
		for (const valid of ['es-419', 'zh-Hans-CN', 'zh-hans-cn', 'sr-Latn-RS']) {
			expect(seenGameLocaleImportValid({ locale: valid }), valid).toBe(true);
			expect(seenGameObservationLocaleValid({ locale: valid }), valid).toBe(true);
		}
		for (const invalid of ['en_US', 'english', 'en-USA', 'zh-Hans-CN-extra']) {
			expect(seenGameLocaleImportValid({ locale: invalid }), invalid).toBe(false);
			expect(seenGameObservationLocaleValid({ locale: invalid }), invalid).toBe(false);
		}
	});
});
