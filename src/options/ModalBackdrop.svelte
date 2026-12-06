<script lang="ts">
	// Shared modal scrim + dialog semantics + focus management for every Options
	// modal. Mount it only while the dialog is open. On mount it remembers the
	// focused trigger and focuses `[data-autofocus]` (else the first focusable,
	// else the dialog itself); Tab/Shift+Tab stay inside; on unmount focus returns
	// to the trigger, or to `fallbackFocus` when the trigger is gone or disabled.
	import { onMount, tick, type Snippet } from 'svelte';

	interface Props {
		onClose: () => void;
		ariaRole?: 'dialog' | 'alertdialog';
		ariaLabel: string;
		fallbackFocus?: HTMLElement | null;
		children: Snippet;
	}

	let { onClose, ariaRole = 'dialog', ariaLabel, fallbackFocus = null, children }: Props = $props();

	const FOCUSABLE =
		'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

	let root = $state<HTMLDivElement | null>(null);
	const trigger =
		document.activeElement instanceof HTMLElement && document.activeElement !== document.body
			? document.activeElement
			: null;

	function focusables(): HTMLElement[] {
		return root ? [...root.querySelectorAll<HTMLElement>(FOCUSABLE)] : [];
	}

	function trapTab(event: KeyboardEvent): void {
		const items = focusables();
		if (items.length === 0) {
			event.preventDefault();
			root?.focus();
			return;
		}
		const index = items.indexOf(document.activeElement as HTMLElement);
		if (event.shiftKey && index <= 0) {
			event.preventDefault();
			items.at(-1)?.focus();
		} else if (!event.shiftKey && (index === -1 || index === items.length - 1)) {
			event.preventDefault();
			items[0]?.focus();
		}
	}

	onMount(() => {
		void tick().then(() => {
			const initial =
				root?.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)') ?? focusables()[0];
			(initial ?? root)?.focus();
		});
		return () => {
			const fallback = fallbackFocus;
			// Defer past the closing flush so a trigger disabled by it is detected.
			queueMicrotask(() => {
				if (trigger?.isConnected && !trigger.matches(':disabled')) trigger.focus();
				else if (fallback?.isConnected) fallback.focus();
			});
		};
	});
</script>

<!-- Backdrop: click outside the card closes; Escape closes. -->
<div
	bind:this={root}
	class="pad-backdrop fixed inset-0 z-50 grid place-items-center p-4"
	role={ariaRole}
	aria-modal="true"
	aria-label={ariaLabel}
	tabindex="-1"
	onclick={(e) => {
		if (e.target === e.currentTarget) onClose();
	}}
	onkeydown={(e) => {
		if (e.key === 'Tab') trapTab(e);
		else if (e.key === 'Escape') {
			e.preventDefault();
			onClose();
		}
	}}
>
	{@render children()}
</div>
