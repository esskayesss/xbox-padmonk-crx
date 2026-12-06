import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
	HOST_ATTR,
	HUD_HOST_SELECTOR,
	HUD_HOST_VALUE,
	OVERLAY_HOST_SELECTOR,
	OVERLAY_HOST_VALUE,
	TOAST_HOST_SELECTOR,
	TOAST_HOST_VALUE,
	attachFullscreenReparenting,
	isPadm0nkUiEvent,
	resolveHostContainer,
	type FullscreenDoc,
} from '../src/ui/shadow-host';

interface FakeNode {
	id: string;
	parentNode: FakeNode | null;
	children: FakeNode[];
	attrs: Record<string, string>;
	appendChild: (child: FakeNode) => FakeNode;
	contains: (other: unknown) => boolean;
	matches: (selector: string) => boolean;
}

function makeFakeElement(
	id: string,
	attrs: Record<string, string> = {},
	tagName = 'DIV',
): FakeNode & { tagName: string } {
	const node: FakeNode & { tagName: string } = {
		id,
		tagName,
		parentNode: null,
		children: [],
		attrs: { ...attrs },
		appendChild(child: FakeNode) {
			if (child.parentNode) {
				child.parentNode.children = child.parentNode.children.filter((c) => c !== child);
			}
			child.parentNode = node;
			node.children.push(child);
			return child;
		},
		contains(other: unknown): boolean {
			if (other === node) return true;
			return node.children.some((c) => c.contains(other));
		},
		matches(selector: string): boolean {
			const m = /^\[([^=\]]+)="([^"]+)"\]$/.exec(selector);
			if (!m) return false;
			return node.attrs[m[1]!] === m[2];
		},
	};
	return node;
}

function makeFakeDoc() {
	const listeners = new Map<string, Set<() => void>>();
	const body = makeFakeElement('body');
	const documentElement = makeFakeElement('html');
	const doc: FullscreenDoc & {
		fullscreenElement: Element | null;
		webkitFullscreenElement: Element | null;
		dispatch: (type: string) => void;
	} = {
		fullscreenElement: null,
		webkitFullscreenElement: null,
		body: body as unknown as HTMLElement,
		documentElement: documentElement as unknown as HTMLElement,
		addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
			if (typeof listener !== 'function') return;
			let set = listeners.get(type);
			if (!set) {
				set = new Set();
				listeners.set(type, set);
			}
			set.add(listener as () => void);
		},
		removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
			if (typeof listener !== 'function') return;
			listeners.get(type)?.delete(listener as () => void);
		},
		dispatch(type: string) {
			for (const fn of listeners.get(type) ?? []) fn();
		},
	};
	return { doc, body, documentElement };
}

describe('resolveHostContainer & attachFullscreenReparenting', () => {
	it('mounts initially into body (or documentElement) and reparents across fullscreenchange', () => {
		const { doc, body } = makeFakeDoc();
		const player = makeFakeElement('player');
		const host = makeFakeElement('hud', { [HOST_ATTR]: HUD_HOST_VALUE });

		const detach = attachFullscreenReparenting(host as unknown as HTMLElement, doc);
		expect(host.parentNode).toBe(body);

		// Enter element fullscreen
		doc.fullscreenElement = player as unknown as Element;
		doc.dispatch('fullscreenchange');
		expect(host.parentNode).toBe(player);
		expect(body.children).toHaveLength(0);

		// Exit element fullscreen -> restored to body
		doc.fullscreenElement = null;
		doc.dispatch('fullscreenchange');
		expect(host.parentNode).toBe(body);

		// webkitfullscreenchange fallback also reparents
		const streamBox = makeFakeElement('stream-box');
		doc.webkitFullscreenElement = streamBox as unknown as Element;
		doc.dispatch('webkitfullscreenchange');
		expect(host.parentNode).toBe(streamBox);

		// Teardown stops listening
		detach();
		doc.webkitFullscreenElement = null;
		doc.dispatch('webkitfullscreenchange');
		expect(host.parentNode).toBe(streamBox);
	});

	it('mounts directly into active fullscreenElement when already fullscreen', () => {
		const { doc } = makeFakeDoc();
		const player = makeFakeElement('player');
		doc.fullscreenElement = player as unknown as Element;
		const host = makeFakeElement('overlay', { [HOST_ATTR]: OVERLAY_HOST_VALUE });

		const detach = attachFullscreenReparenting(host as unknown as HTMLElement, doc);
		expect(host.parentNode).toBe(player);
		detach();
	});

	it('is a no-op when already attached to the resolved container and avoids self-containment', () => {
		const { doc, body, documentElement } = makeFakeDoc();
		const host = makeFakeElement('hud', { [HOST_ATTR]: HUD_HOST_VALUE });
		const appendSpy = vi.spyOn(body, 'appendChild');

		const detach = attachFullscreenReparenting(host as unknown as HTMLElement, doc);
		expect(appendSpy).toHaveBeenCalledTimes(1);

		// Firing fullscreenchange with same target does not re-append
		doc.dispatch('fullscreenchange');
		expect(appendSpy).toHaveBeenCalledTimes(1);

		// Guard against target === host
		doc.fullscreenElement = host as unknown as Element;
		doc.dispatch('fullscreenchange');
		expect(host.parentNode).toBe(body);

		// Resolves documentElement when body is null
		expect(
			resolveHostContainer({
				fullscreenElement: null,
				webkitFullscreenElement: null,
				body: null,
				documentElement: documentElement as unknown as HTMLElement,
			}),
		).toBe(documentElement);

		detach();
	});

	it('falls back to body when fullscreenElement is a replaced element (video/canvas/img/iframe)', () => {
		const { doc, body } = makeFakeDoc();
		const host = makeFakeElement('hud', { [HOST_ATTR]: HUD_HOST_VALUE });
		const detach = attachFullscreenReparenting(host as unknown as HTMLElement, doc);

		for (const tag of ['VIDEO', 'CANVAS', 'IMG', 'IFRAME']) {
			const el = makeFakeElement(tag.toLowerCase(), {}, tag);
			doc.fullscreenElement = el as unknown as Element;
			doc.dispatch('fullscreenchange');
			expect(host.parentNode).toBe(body);
		}

		detach();
	});
});

describe('isPadm0nkUiEvent', () => {
	it('matches HUD, Overlay, and Toast hosts in composedPath', () => {
		const hud = makeFakeElement('hud', { [HOST_ATTR]: HUD_HOST_VALUE });
		const overlay = makeFakeElement('overlay', { [HOST_ATTR]: OVERLAY_HOST_VALUE });
		const toast = makeFakeElement('toast', { [HOST_ATTR]: TOAST_HOST_VALUE });
		const page = makeFakeElement('page');

		expect(HUD_HOST_SELECTOR).toBe('[data-padmonk="hud"]');
		expect(OVERLAY_HOST_SELECTOR).toBe('[data-padmonk="overlay"]');
		expect(TOAST_HOST_SELECTOR).toBe('[data-padmonk="toast"]');

		expect(isPadm0nkUiEvent({ composedPath: () => [hud] } as unknown as Event)).toBe(true);
		expect(isPadm0nkUiEvent({ composedPath: () => [overlay] } as unknown as Event)).toBe(true);
		expect(isPadm0nkUiEvent({ composedPath: () => [toast] } as unknown as Event)).toBe(true);
		expect(isPadm0nkUiEvent({ composedPath: () => [page] } as unknown as Event)).toBe(false);
	});
});

describe('shadow font & property hygiene', () => {
	it('contains no hardcoded external Xbox CDN font URL and seeds Tailwind shadow/translate defaults', () => {
		const shadowPath = fileURLToPath(new URL('../src/ui/shadow.ts', import.meta.url));
		const source = readFileSync(shadowPath, 'utf8');
		expect(source).not.toContain('assets.play.xbox.com');
		expect(source).not.toContain('Bahnschrift.30b0e116.woff');
		expect(source).toContain('--tw-border-style:solid');
		expect(source).toContain('--tw-translate-x:0');
		expect(source).toContain('--tw-shadow:0 0 #0000');
	});
});
