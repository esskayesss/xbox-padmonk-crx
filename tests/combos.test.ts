import { describe, expect, it } from 'vitest';
import { comboFromEvent, comboLabel, comboMatches, isModifierCode } from '../src/core/combos';
import type { Combo } from '../src/core/types';

/** Minimal KeyboardEvent stand-in; the helpers only read these fields. */
function ev(
	code: string,
	mods: Partial<{ ctrl: boolean; alt: boolean; shift: boolean; meta: boolean }> = {},
): KeyboardEvent {
	return {
		code,
		ctrlKey: !!mods.ctrl,
		altKey: !!mods.alt,
		shiftKey: !!mods.shift,
		metaKey: !!mods.meta,
	} as KeyboardEvent;
}

describe('comboFromEvent', () => {
	it('captures a plain key with no modifiers', () => {
		expect(comboFromEvent(ev('F8'))).toEqual({
			code: 'F8',
			ctrl: false,
			alt: false,
			shift: false,
			meta: false,
		});
	});

	it('captures a modified key', () => {
		expect(comboFromEvent(ev('KeyP', { ctrl: true, shift: true }))).toEqual({
			code: 'KeyP',
			ctrl: true,
			alt: false,
			shift: true,
			meta: false,
		});
	});

	it('excludes the modifier when the key IS the modifier (alone)', () => {
		expect(comboFromEvent(ev('ShiftLeft', { shift: true }))).toEqual({
			code: 'ShiftLeft',
			ctrl: false,
			alt: false,
			shift: false,
			meta: false,
		});
		expect(comboFromEvent(ev('ControlRight', { ctrl: true }))).toEqual({
			code: 'ControlRight',
			ctrl: false,
			alt: false,
			shift: false,
			meta: false,
		});
	});
});

describe('comboLabel', () => {
	it('orders modifiers Ctrl+Alt+Shift+Meta then the key', () => {
		const combo: Combo = { code: 'KeyP', ctrl: true, alt: true, shift: true, meta: true };
		expect(comboLabel(combo)).toBe('Ctrl+Alt+Shift+Meta+P');
	});

	it('labels a plain function key', () => {
		expect(comboLabel({ code: 'F9', ctrl: false, alt: false, shift: false, meta: false })).toBe(
			'F9',
		);
	});
	it('labels a modified combo using layoutMap when provided', () => {
		const azerty = new Map<string, string>([['KeyW', 'z']]);
		expect(
			comboLabel({ code: 'KeyW', ctrl: true, alt: false, shift: false, meta: false }, 'en', azerty),
		).toBe('Ctrl+Z');
	});
});

describe('comboMatches', () => {
	it('round-trips a plain key', () => {
		const combo = comboFromEvent(ev('F8'));
		expect(comboMatches(combo, ev('F8'))).toBe(true);
		expect(comboMatches(combo, ev('F9'))).toBe(false);
	});

	it('round-trips a modified key and rejects modifier mismatch', () => {
		const combo = comboFromEvent(ev('KeyP', { ctrl: true }));
		expect(comboMatches(combo, ev('KeyP', { ctrl: true }))).toBe(true);
		expect(comboMatches(combo, ev('KeyP'))).toBe(false);
		expect(comboMatches(combo, ev('KeyP', { ctrl: true, shift: true }))).toBe(false);
	});

	it('round-trips bare modifier hotkeys (Shift/Ctrl/Alt/Meta) while rejecting extra modifiers', () => {
		const pairs: Array<[string, 'ctrl' | 'alt' | 'shift' | 'meta']> = [
			['ShiftLeft', 'shift'],
			['ShiftRight', 'shift'],
			['ControlLeft', 'ctrl'],
			['ControlRight', 'ctrl'],
			['AltLeft', 'alt'],
			['AltRight', 'alt'],
			['MetaLeft', 'meta'],
			['MetaRight', 'meta'],
		];
		for (const [code, mod] of pairs) {
			const combo = comboFromEvent(ev(code, { [mod]: true }));
			expect(combo[mod]).toBe(false);
			expect(comboMatches(combo, ev(code, { [mod]: true }))).toBe(true);
			expect(comboMatches(combo, ev(code))).toBe(true);
			const other = mod === 'ctrl' ? 'alt' : 'ctrl';
			expect(comboMatches(combo, ev(code, { [mod]: true, [other]: true }))).toBe(false);
		}
	});

	it('matches modified modifier combos such as Ctrl+ShiftLeft', () => {
		const combo = comboFromEvent(ev('ShiftLeft', { shift: true, ctrl: true }));
		expect(combo).toEqual({
			code: 'ShiftLeft',
			ctrl: true,
			alt: false,
			shift: false,
			meta: false,
		});
		expect(comboMatches(combo, ev('ShiftLeft', { shift: true, ctrl: true }))).toBe(true);
		expect(comboMatches(combo, ev('ShiftLeft', { shift: true }))).toBe(false);
	});

	it('identifies standalone modifier codes accurately', () => {
		for (const mod of [
			'ControlLeft',
			'ControlRight',
			'AltLeft',
			'AltRight',
			'ShiftLeft',
			'ShiftRight',
			'MetaLeft',
			'MetaRight',
		]) {
			expect(isModifierCode(mod)).toBe(true);
		}
		expect(isModifierCode('F9')).toBe(false);
		expect(isModifierCode('KeyW')).toBe(false);
		expect(isModifierCode('Escape')).toBe(false);
	});
});
