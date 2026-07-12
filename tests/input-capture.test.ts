import { describe, expect, it } from 'vitest';
import {
	createEventDeduper,
	createInputEventCoordinator,
	isTrustedHardwareEvent,
} from '../src/content/input-capture';

describe('input capture event gates', () => {
	it('rejects synthetic hardware events before input state handling', () => {
		expect(isTrustedHardwareEvent({ isTrusted: false })).toBe(false);
		expect(isTrustedHardwareEvent({ isTrusted: true })).toBe(true);
	});

	it('claims same DOM event once across window/document/html/body capture listeners', () => {
		const claim = createEventDeduper();
		const release = {} as Event;
		expect(claim(release)).toBe(true); // window
		expect(claim(release)).toBe(false); // document
		expect(claim(release)).toBe(false); // html
		expect(claim(release)).toBe(false); // body
		expect(claim({} as Event)).toBe(true);
	});

	it('runs trusted key, mouse, wheel, and release handlers once via production coordinator', () => {
		const coordinator = createInputEventCoordinator();
		const handled: string[] = [];
		const route = (name: string, event: Event) =>
			coordinator.handle(event, () => handled.push(name));

		expect(route('keydown', { isTrusted: true } as Event)).toBe(true);
		expect(route('mousedown', { isTrusted: true } as Event)).toBe(true);
		expect(route('wheel', { isTrusted: true } as Event)).toBe(true);
		const keyup = { isTrusted: true } as Event;
		expect(route('keyup', keyup)).toBe(true);
		expect(route('duplicate-keyup', keyup)).toBe(false);
		expect(route('synthetic-mouseup', { isTrusted: false } as Event)).toBe(false);
		expect(handled).toEqual(['keydown', 'mousedown', 'wheel', 'keyup']);
	});
});
