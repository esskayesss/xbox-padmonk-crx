// Focus hand-off for the binds overlay dialog: capture what was focused before
// opening (piercing open shadow roots), then on close return focus there only
// when focus is still in the overlay or was dropped to <body> by the unmount.

/** Minimal focusable shape (real Elements satisfy it; tests use fakes). */
export interface FocusableLike {
	readonly isConnected: boolean;
	focus(options?: FocusOptions): void;
}

type ActiveRootLike = { readonly activeElement: Element | null };

type FocusDocLike = ActiveRootLike & {
	readonly body: Element | null;
	readonly documentElement: Element | null;
};

/** The innermost focused element, descending through open shadow roots. */
export function deepActiveElement(doc: ActiveRootLike): Element | null {
	let active = doc.activeElement;
	while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
	return active;
}

/**
 * True when closing the overlay should move focus back: focus was lost to
 * body/null, is still inside the panel, or sits on the overlay's shadow host.
 * False when something outside the overlay already took focus.
 */
export function shouldReturnFocus(
	doc: FocusDocLike,
	panel: { contains(other: Node | null): boolean },
	overlayHost: Element | null,
): boolean {
	const active = doc.activeElement;
	if (!active || active === doc.body || active === doc.documentElement) return true;
	if (overlayHost && active === overlayHost) return true;
	return panel.contains(active);
}

/** Return focus to `previous` when it is still connected and the close warrants it. */
export function returnFocus(
	previous: FocusableLike | null,
	doc: FocusDocLike,
	panel: { contains(other: Node | null): boolean },
	overlayHost: Element | null,
): boolean {
	if (!previous || !previous.isConnected) return false;
	if (!shouldReturnFocus(doc, panel, overlayHost)) return false;
	try {
		previous.focus({ preventScroll: true });
		return true;
	} catch {
		return false;
	}
}
