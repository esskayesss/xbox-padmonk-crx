import { describe, expect, it } from 'vitest';
import {
	findStreamReadyButton,
	hasBlockingPageDialog,
	isEditableEventTarget,
	isInteractiveClickTarget,
} from '../src/content/surface-gate';

function makeElement(
	tagName: string,
	opts: {
		attrs?: Record<string, string>;
		type?: string;
		hidden?: boolean;
		isContentEditable?: boolean;
		rect?: { width: number; height: number };
		matches?: (selector: string) => boolean;
		closest?: (selector: string) => unknown;
	} = {},
) {
	const attrs = opts.attrs ?? {};
	return {
		tagName,
		type: opts.type,
		hidden: opts.hidden ?? false,
		isContentEditable: opts.isContentEditable ?? false,
		getAttribute: (name: string) => (name in attrs ? attrs[name]! : null),
		hasAttribute: (name: string) => name in attrs,
		getBoundingClientRect: () => opts.rect ?? { width: 100, height: 40 },
		matches: opts.matches ?? (() => false),
		closest: opts.closest ?? (() => null),
	};
}

describe('isEditableEventTarget', () => {
	it('treats text inputs, textareas, selects, and contentEditable elements as editable', () => {
		expect(isEditableEventTarget({ target: makeElement('INPUT', { type: 'text' }) })).toBe(true);
		expect(isEditableEventTarget({ target: makeElement('INPUT', { type: 'search' }) })).toBe(true);
		expect(isEditableEventTarget({ target: makeElement('INPUT') })).toBe(true);
		expect(isEditableEventTarget({ target: makeElement('TEXTAREA') })).toBe(true);
		expect(isEditableEventTarget({ target: makeElement('SELECT') })).toBe(true);
		expect(isEditableEventTarget({ target: makeElement('DIV', { isContentEditable: true }) })).toBe(
			true,
		);
		expect(
			isEditableEventTarget({
				target: makeElement('DIV', { attrs: { contenteditable: 'plaintext-only' } }),
			}),
		).toBe(true);
		for (const role of ['textbox', 'searchbox', 'combobox']) {
			expect(isEditableEventTarget({ target: makeElement('DIV', { attrs: { role } }) })).toBe(true);
		}
	});

	it('does not treat non-text inputs or normal stream elements as editable', () => {
		for (const type of ['button', 'submit', 'checkbox', 'radio', 'range', 'hidden']) {
			expect(isEditableEventTarget({ target: makeElement('INPUT', { type }) })).toBe(false);
		}
		expect(isEditableEventTarget({ target: makeElement('DIV') })).toBe(false);
		expect(isEditableEventTarget({ target: makeElement('VIDEO') })).toBe(false);
	});

	it('inspects composedPath when shadow DOM retargets event.target', () => {
		const shadowInput = makeElement('INPUT', { type: 'search' });
		const host = makeElement('XBOX-SEARCH');
		expect(
			isEditableEventTarget({
				target: host,
				composedPath: () => [shadowInput, host],
			}),
		).toBe(true);
	});

	it('falls back to document.activeElement when target is absent', () => {
		const active = makeElement('TEXTAREA');
		expect(isEditableEventTarget({}, { activeElement: active as unknown as Element })).toBe(true);
	});
});

describe('hasBlockingPageDialog', () => {
	function docWith(nodes: unknown[]): Pick<Document, 'querySelectorAll'> {
		return {
			querySelectorAll: () => nodes as unknown as NodeListOf<Element>,
		};
	}

	it('returns true for a visible site dialog', () => {
		const dlg = makeElement('DIV', {
			attrs: { role: 'dialog' },
			rect: { width: 400, height: 300 },
		});
		expect(hasBlockingPageDialog(docWith([dlg]))).toBe(true);
	});

	it('ignores Padmonk-owned UI dialogs and hidden/zero-size dialogs', () => {
		const padmonkDlg = makeElement('DIV', { attrs: { role: 'dialog', 'data-padmonk': 'overlay' } });
		const padmonkChild = makeElement('DIV', {
			attrs: { role: 'dialog' },
			closest: (sel) => (sel === '[data-padmonk]' ? padmonkDlg : null),
		});
		const ariaHidden = makeElement('DIV', { attrs: { role: 'dialog', 'aria-hidden': 'true' } });
		const hiddenProp = makeElement('DIV', { attrs: { role: 'dialog' }, hidden: true });
		const inert = makeElement('DIV', { attrs: { role: 'dialog', inert: '' } });
		const zeroRect = makeElement('DIV', {
			attrs: { role: 'dialog' },
			rect: { width: 0, height: 0 },
		});

		expect(
			hasBlockingPageDialog(
				docWith([padmonkDlg, padmonkChild, ariaHidden, hiddenProp, inert, zeroRect]),
			),
		).toBe(false);
	});

	it('finds Xbox stream-ready "Click to start playing" dialog button', () => {
		const btn = {
			...makeElement('BUTTON'),
			textContent: 'Click to start playing',
		};
		const dlg = {
			...makeElement('DIV', {
				attrs: { role: 'dialog', 'aria-label': 'Ready to play?, Your stream is ready.' },
			}),
			textContent: 'Ready to play? Your stream is ready. Click to start playing',
			querySelectorAll: () => [btn],
		};
		const match = findStreamReadyButton(docWith([dlg]));
		expect(match?.dialog).toBe(dlg);
		expect(match?.button).toBe(btn);
	});
});

describe('isInteractiveClickTarget', () => {
	it('returns true when composedPath contains interactive control before body/html', () => {
		const span = makeElement('SPAN');
		const btn = makeElement('BUTTON', { matches: (s) => s.includes('button') });
		const body = makeElement('BODY');
		expect(
			isInteractiveClickTarget({
				target: span,
				composedPath: () => [span, btn, body],
			}),
		).toBe(true);
	});

	it('returns false for play.xbox.com role="application" stream surface and video element', () => {
		const video = makeElement('VIDEO');
		const appDiv = makeElement('DIV', {
			attrs: { role: 'application' },
			matches: () => false,
		});
		const body = makeElement('BODY');
		expect(
			isInteractiveClickTarget({
				target: video,
				composedPath: () => [video, appDiv, body],
			}),
		).toBe(false);
	});

	it('uses target.closest fallback when composedPath is unavailable', () => {
		const icon = makeElement('SVG', {
			closest: (sel) => (sel.includes('[role="button"]') ? makeElement('DIV') : null),
		});
		expect(isInteractiveClickTarget({ target: icon })).toBe(true);
	});
});
