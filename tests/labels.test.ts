import { describe, expect, it } from 'vitest';
import { formatLeftStickLabel, prettyInput } from '../src/core/labels';
import type { Bindings } from '../src/core/types';

describe('prettyInput', () => {
	it('labels all mouse buttons (incl. Mouse3/4 — the legacy drift fix)', () => {
		expect(prettyInput('Mouse0')).toBe('Left Click');
		expect(prettyInput('Mouse1')).toBe('Middle Click');
		expect(prettyInput('Mouse2')).toBe('Right Click');
		expect(prettyInput('Mouse3')).toBe('Mouse 4');
		expect(prettyInput('Mouse4')).toBe('Mouse 5');
	});

	it('labels wheel directions', () => {
		expect(prettyInput('WheelUp')).toBe('Wheel ↑');
		expect(prettyInput('WheelDown')).toBe('Wheel ↓');
	});

	it('strips Key / Digit prefixes', () => {
		expect(prettyInput('KeyW')).toBe('W');
		expect(prettyInput('Digit1')).toBe('1');
	});

	it('expands Arrow codes', () => {
		expect(prettyInput('ArrowUp')).toBe('Up Arrow');
		expect(prettyInput('ArrowDown')).toBe('Down Arrow');
		expect(prettyInput('ArrowLeft')).toBe('Left Arrow');
		expect(prettyInput('ArrowRight')).toBe('Right Arrow');
	});

	it('labels modifier keys including MetaLeft/MetaRight and Backquote', () => {
		expect(prettyInput('ControlLeft')).toBe('L-Ctrl');
		expect(prettyInput('ControlRight')).toBe('R-Ctrl');
		expect(prettyInput('ShiftLeft')).toBe('L-Shift');
		expect(prettyInput('ShiftRight')).toBe('R-Shift');
		expect(prettyInput('AltLeft')).toBe('L-Alt');
		expect(prettyInput('AltRight')).toBe('R-Alt');
		expect(prettyInput('MetaLeft')).toBe('L-Meta');
		expect(prettyInput('MetaRight')).toBe('R-Meta');
		expect(prettyInput('Backquote')).toBe('` (tilde)');
	});

	it('formats punctuation, numpad, and editing fallback codes cleanly', () => {
		expect(prettyInput('Minus')).toBe('-');
		expect(prettyInput('Slash')).toBe('/');
		expect(prettyInput('Numpad4')).toBe('Num 4');
		expect(prettyInput('NumpadEnter')).toBe('Num Enter');
		expect(prettyInput('PageUp')).toBe('PgUp');
	});

	it('resolves non-QWERTY layout labels via optional layoutMap while ignoring non-layout codes', () => {
		const azerty = new Map<string, string>([
			['KeyW', 'z'],
			['KeyA', 'q'],
			['KeyS', 's'],
			['KeyD', 'd'],
			['Backquote', '²'],
			['Minus', 'ß'],
			['Space', ' '],
		]);
		expect(prettyInput('KeyW', 'fr', azerty)).toBe('Z');
		expect(prettyInput('KeyA', 'fr', azerty)).toBe('Q');
		expect(prettyInput('Backquote', 'fr', azerty)).toBe('²');
		expect(prettyInput('Minus', 'de', azerty)).toBe('ß');
		expect(prettyInput('Space', 'en', azerty)).toBe('Space');
		expect(prettyInput('Mouse0', 'en', azerty)).toBe('Left Click');

		const us = new Map<string, string>([['Backquote', '`']]);
		expect(prettyInput('Backquote', 'en', us)).toBe('` (tilde)');
	});

	it('passes unknown ids through unchanged', () => {
		expect(prettyInput('F8')).toBe('F8');
		expect(prettyInput('Space')).toBe('Space');
	});

	it('does not read Object.prototype properties such as toString/valueOf on NAMED lookup', () => {
		expect(prettyInput('toString')).toBe('toString');
		expect(prettyInput('valueOf')).toBe('valueOf');
		expect(prettyInput('hasOwnProperty')).toBe('hasOwnProperty');
	});
});

describe('formatLeftStickLabel', () => {
	it('formats default WASD compactly and remaps to ZQSD under AZERTY', () => {
		const bindings: Bindings = {
			KeyW: { t: 'a', a: 1, v: -1 },
			KeyA: { t: 'a', a: 0, v: -1 },
			KeyS: { t: 'a', a: 1, v: 1 },
			KeyD: { t: 'a', a: 0, v: 1 },
		};
		expect(formatLeftStickLabel(bindings)).toBe('WASD');

		const azerty = new Map<string, string>([
			['KeyW', 'z'],
			['KeyA', 'q'],
			['KeyS', 's'],
			['KeyD', 'd'],
		]);
		expect(formatLeftStickLabel(bindings, 'fr', azerty)).toBe('ZQSD');
	});

	it('formats remapped IJKL, Arrow keys, multi-bind directions, partial, and unbound sticks', () => {
		const ijkl: Bindings = {
			KeyI: { t: 'a', a: 1, v: -1 },
			KeyJ: { t: 'a', a: 0, v: -1 },
			KeyK: { t: 'a', a: 1, v: 1 },
			KeyL: { t: 'a', a: 0, v: 1 },
		};
		expect(formatLeftStickLabel(ijkl)).toBe('IJKL');

		const arrows: Bindings = {
			ArrowUp: { t: 'a', a: 1, v: -1 },
			ArrowLeft: { t: 'a', a: 0, v: -1 },
			ArrowDown: { t: 'a', a: 1, v: 1 },
			ArrowRight: { t: 'a', a: 0, v: 1 },
		};
		expect(formatLeftStickLabel(arrows)).toBe('Up Arrow / Left Arrow / Down Arrow / Right Arrow');

		const partial: Bindings = {
			KeyW: { t: 'a', a: 1, v: -1 },
			KeyS: { t: 'a', a: 1, v: 1 },
			KeyD: { t: 'a', a: 0, v: 1 },
		};
		expect(formatLeftStickLabel(partial)).toBe('W / – / S / D');

		const multi: Bindings = {
			KeyW: { t: 'a', a: 1, v: -1 },
			ArrowUp: { t: 'a', a: 1, v: -1 },
			KeyA: { t: 'a', a: 0, v: -1 },
			KeyS: { t: 'a', a: 1, v: 1 },
			KeyD: { t: 'a', a: 0, v: 1 },
		};
		expect(formatLeftStickLabel(multi)).toBe('W/Up Arrow / A / S / D');

		expect(formatLeftStickLabel({ Space: { t: 'b', i: 0 } })).toBeNull();
	});
});
