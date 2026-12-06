import { describe, expect, it } from 'vitest';
import { detectGameSurface } from '../src/content/game-metadata';
import {
	CONTENT_SCRIPT_MATCHES,
	isDeclaredContentSurface,
	matchesChromeMatchPattern,
} from '../src/shared/surface-authorization';

function urlOf(value: string): URL | null {
	try {
		return new URL(value);
	} catch {
		return null;
	}
}

const declared = (value: string) => {
	const url = urlOf(value);
	return url ? isDeclaredContentSurface(url) : false;
};

const matches = (value: string, pattern: string) => {
	const url = urlOf(value);
	return url ? matchesChromeMatchPattern(url, pattern) : false;
};

describe('content surface authorization', () => {
	it('derives every decision from CONTENT_SCRIPT_MATCHES', () => {
		for (const value of [
			'https://www.xbox.com/play',
			'https://www.xbox.com/en-US/play',
			'https://www.xbox.com/en-US/xbox/cloud/play/launch/9N872NBW5XG5/game',
			'https://play.xbox.com/stream/9N872NBW5XG5/game',
			'https://gamepad-tester.com/',
			'https://www.gamepad-tester.com/padm0nk-smoke',
			'https://hardwaretester.com/gamepad',
		]) {
			const url = urlOf(value);
			expect(url, value).not.toBeNull();
			if (!url) continue;
			expect(isDeclaredContentSurface(url), value).toBe(
				CONTENT_SCRIPT_MATCHES.some((pattern) => matchesChromeMatchPattern(url, pattern)),
			);
		}
	});

	it('allows Xbox zero, one, and multiple path segments before play', () => {
		expect(declared('https://www.xbox.com/play')).toBe(true);
		expect(declared('https://www.xbox.com/en-US/play')).toBe(true);
		expect(declared('https://www.xbox.com/en-US/xbox/cloud/play/launch/game')).toBe(true);
	});

	it('keeps tester and undeclared-host boundaries exact', () => {
		expect(declared('https://hardwaretester.com/gamepad-pro')).toBe(true);
		expect(declared('https://hardwaretester.com/not-gamepad')).toBe(false);
		expect(declared('https://www.gamepad-tester.com.evil.test/')).toBe(false);
		expect(declared('https://evil.xbox.com/play')).toBe(false);
		expect(declared('http://www.xbox.com/play')).toBe(false);
		expect(declared('https://www.xbox.com/en-US/play?from=smoke#hud')).toBe(true);
		expect(declared('https://xbox.com/en-US/play')).toBe(false);
	});

	it('aligns detectGameSurface strictly with declared Xbox content surfaces', () => {
		for (const url of [
			'https://www.xbox.com/play',
			'https://www.xbox.com/en-US/play/launch/9N872NBW5XG5/cod',
			'https://play.xbox.com/stream/9N872NBW5XG5/cod',
			'https://play.xbox.com/en-US/game-hub/9N872NBW5XG5/cod',
		]) {
			expect(declared(url), url).toBe(true);
			expect(detectGameSurface(url), url).not.toBeNull();
		}
		for (const url of [
			'https://xbox.com/en-US/play',
			'http://www.xbox.com/en-US/play',
			'http://play.xbox.com/stream/9N872NBW5XG5/cod',
			'https://evil.xbox.com/play',
		]) {
			expect(declared(url), url).toBe(false);
			expect(detectGameSurface(url), url).toBeNull();
		}
	});

	it('has Chrome path wildcard semantics across path separators', () => {
		expect(
			matches('https://www.xbox.com/en-US/x/y/play/launch/game', 'https://www.xbox.com/*/play*'),
		).toBe(true);
	});

	it('matches wildcard hosts at bare host and subdomains', () => {
		const pattern = 'https://*.example.com/*';
		expect(matches('https://example.com/path', pattern)).toBe(true);
		expect(matches('https://app.example.com/path', pattern)).toBe(true);
		expect(matches('https://deep.app.example.com/path', pattern)).toBe(true);
		expect(matches('https://example.com.evil.test/path', pattern)).toBe(false);
	});
});
