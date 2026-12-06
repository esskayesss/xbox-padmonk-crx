// Pure DOM surface-gate predicates for input capture and pointer-lock yield.
//
// Keeps Xbox UI dialogs, editable text controls, and interactive chrome
// clickable/typable without needing fragile site-specific class names.

const NON_TEXT_INPUT_TYPES = new Set([
	'button',
	'submit',
	'reset',
	'checkbox',
	'radio',
	'range',
	'color',
	'file',
	'image',
	'hidden',
]);

// Intentionally omits `[role="application"]`: play.xbox.com's game stream
// surface itself uses `role="application"`, so clicks there must lock/aim.
const INTERACTIVE_SELECTOR = [
	'button',
	'a[href]',
	'input',
	'select',
	'textarea',
	'summary',
	'label',
	'[role="button"]',
	'[role="link"]',
	'[role="menuitem"]',
	'[role="tab"]',
	'[role="switch"]',
	'[role="checkbox"]',
	'[role="radio"]',
	'[role="option"]',
	'[role="combobox"]',
	'[role="textbox"]',
	'[contenteditable="true"]',
	'[contenteditable=""]',
	'[contenteditable="plaintext-only"]',
].join(', ');

const PADMONK_UI_SELECTOR = '[data-padmonk]';

interface ElementLike {
	tagName?: string;
	type?: string;
	hidden?: boolean;
	isContentEditable?: boolean;
	getAttribute?(name: string): string | null;
	hasAttribute?(name: string): boolean;
	closest?(selector: string): ElementLike | null;
	matches?(selector: string): boolean;
	getBoundingClientRect?(): { width: number; height: number };
}

function isElementLike(node: unknown): node is ElementLike {
	return (
		typeof node === 'object' && node !== null && typeof (node as ElementLike).tagName === 'string'
	);
}

function isEditableElement(el: ElementLike): boolean {
	const tag = el.tagName?.toUpperCase();
	if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
	if (tag === 'INPUT') {
		const inputType = (el.type ?? el.getAttribute?.('type') ?? 'text').toLowerCase();
		return !NON_TEXT_INPUT_TYPES.has(inputType);
	}
	if (el.isContentEditable === true) return true;
	const contentEditable = el.getAttribute?.('contenteditable');
	if (
		contentEditable === '' ||
		contentEditable === 'true' ||
		contentEditable === 'plaintext-only'
	) {
		return true;
	}
	const role = (el.getAttribute?.('role') ?? '').trim().toLowerCase();
	if (role === 'textbox' || role === 'searchbox' || role === 'combobox') return true;
	return false;
}

/**
 * True when keyboard input is targeting an editable field (search bar, chat,
 * form input, contentEditable) so Padmonk must not swallow typing keys.
 */
export function isEditableEventTarget(
	event: { target?: unknown; composedPath?: () => unknown[] },
	doc?: Pick<Document, 'activeElement'> | null,
): boolean {
	const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
	if (path.length > 0) {
		for (const node of path) {
			if (!isElementLike(node)) continue;
			if (isEditableElement(node)) return true;
		}
		return false;
	}

	if (isElementLike(event.target) && isEditableElement(event.target)) return true;
	if (isElementLike(doc?.activeElement) && isEditableElement(doc.activeElement)) return true;
	return false;
}

/**
 * True when the page is currently showing a visible non-Padmonk dialog/modal
 * (e.g. `StreamIsReady`, `Connect a controller`, Guide confirmation).
 */
export function hasBlockingPageDialog(doc: Pick<Document, 'querySelectorAll'>): boolean {
	const dialogs = doc.querySelectorAll('[role="dialog"], [aria-modal="true"], dialog[open]');
	for (const node of dialogs) {
		const el = node as unknown as ElementLike;
		if (el.hasAttribute?.('data-padmonk') || el.closest?.(PADMONK_UI_SELECTOR) != null) continue;
		if (el.getAttribute?.('aria-hidden') === 'true') continue;
		if (el.hidden === true || el.hasAttribute?.('inert')) continue;

		if (typeof globalThis.getComputedStyle === 'function') {
			try {
				const style = globalThis.getComputedStyle(node);
				if (
					style.display === 'none' ||
					style.visibility === 'hidden' ||
					style.pointerEvents === 'none'
				) {
					continue;
				}
			} catch {
				/* ignore detached / non-DOM mock */
			}
		}

		if (typeof el.getBoundingClientRect === 'function') {
			const rect = el.getBoundingClientRect();
			if (rect.width <= 0 || rect.height <= 0) continue;
		}

		return true;
	}
	return false;
}

/**
 * True when an unlocked mouse press targets an interactive page control
 * (buttons, links, inputs, tabs) rather than the stream canvas itself.
 */
export function isInteractiveClickTarget(event: {
	target?: unknown;
	composedPath?: () => unknown[];
}): boolean {
	const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
	if (path.length > 0) {
		for (const node of path) {
			if (!isElementLike(node)) continue;
			const tag = node.tagName?.toUpperCase();
			if (tag === 'BODY' || tag === 'HTML') break;
			if (node.matches?.(INTERACTIVE_SELECTOR)) return true;
		}
		return false;
	}

	if (!isElementLike(event.target)) return false;
	return Boolean(
		event.target.matches?.(INTERACTIVE_SELECTOR) || event.target.closest?.(INTERACTIVE_SELECTOR),
	);
}
