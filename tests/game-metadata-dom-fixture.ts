import { parse, type DefaultTreeAdapterMap } from 'parse5';
import type { GameMetadataDom, GameMetadataDomImage } from '../src/content/game-metadata';

type Element = DefaultTreeAdapterMap['element'];

function walk(node: DefaultTreeAdapterMap['node'], visit: (el: Element) => void): void {
	if (node.nodeName === '#document' || node.nodeName === '#document-fragment') {
		for (const child of node.childNodes) walk(child, visit);
		return;
	}
	if (node.nodeName === '#text' || node.nodeName === '#comment') return;
	const el = node as Element;
	visit(el);
	for (const child of el.childNodes) walk(child, visit);
}

function attr(el: Element, name: string): string {
	return el.attrs.find((a) => a.name === name)?.value ?? '';
}

function parseIntAttr(value: string): number | undefined {
	const n = Number.parseInt(value, 10);
	return Number.isFinite(n) ? n : undefined;
}

/**
 * Build GameMetadataDom from sanitized HTML fixture (no live browser required).
 * data-associated-product-id / data-route-bound / data-title-linked / data-role are
 * fixture adapter evidence only — not assumed live DOM attributes on Xbox pages.
 */
export function domFromHtml(html: string): GameMetadataDom {
	const doc = parse(html);
	let title = '';
	let h1Text = '';
	let ogImage = '';
	const images: GameMetadataDomImage[] = [];

	walk(doc, (el) => {
		const tag = el.tagName;
		if (tag === 'title') {
			title = el.childNodes
				.filter((n) => n.nodeName === '#text')
				.map((n) => (n as DefaultTreeAdapterMap['textNode']).value)
				.join('')
				.trim();
		}
		if (tag === 'h1' && !h1Text) {
			h1Text = el.childNodes
				.filter((n) => n.nodeName === '#text')
				.map((n) => (n as DefaultTreeAdapterMap['textNode']).value)
				.join('')
				.trim();
		}
		if (tag === 'meta' && attr(el, 'property') === 'og:image') {
			ogImage = attr(el, 'content');
		}
		if (tag === 'img') {
			const src = attr(el, 'src');
			if (!src) return;
			const alt = attr(el, 'alt');
			const dataRole = attr(el, 'data-role');
			const linked = attr(el, 'data-title-linked');
			const routeBound = attr(el, 'data-route-bound');
			const associatedProductId = attr(el, 'data-associated-product-id') || undefined;
			const decorativeHint = attr(el, 'data-decorative-hint');
			const currentSrc = attr(el, 'data-current-src');
			images.push({
				src,
				...(currentSrc ? { currentSrc } : {}),
				alt,
				width: parseIntAttr(attr(el, 'width')),
				height: parseIntAttr(attr(el, 'height')),
				naturalWidth: parseIntAttr(attr(el, 'data-natural-width')),
				naturalHeight: parseIntAttr(attr(el, 'data-natural-height')),
				titleLinked: linked === 'true' ? true : linked === 'false' ? false : undefined,
				routeBound: routeBound === 'true' ? true : routeBound === 'false' ? false : undefined,
				associatedProductId,
				posterHint: dataRole === 'poster' || /poster/i.test(alt),
				tileHint: dataRole === 'tile' || /tile/i.test(alt),
				decorativeHint:
					decorativeHint === 'true' ? true : decorativeHint === 'false' ? false : undefined,
			});
		}
	});

	return { title, h1Text, images, ogImage };
}
