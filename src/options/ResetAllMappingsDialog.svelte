<script lang="ts">
	import { tick } from 'svelte';
	import { m, type Locale } from '../core/i18n';
	import ModalBackdrop from './ModalBackdrop.svelte';

	interface Props {
		open: boolean;
		locale: Locale;
		count: number;
		pending: boolean;
		error: string | null;
		fallbackFocus?: HTMLElement | null;
		onConfirm: () => void;
		onCancel: () => void;
	}

	let {
		open,
		locale,
		count,
		pending,
		error,
		fallbackFocus = null,
		onConfirm,
		onCancel,
	}: Props = $props();
	const title = $derived(m.opt_mapping_bulk_reset_title({}, { locale }));
	const body = $derived(m.opt_mapping_bulk_reset_body({ count }, { locale }));
	const confirmLabel = $derived(m.opt_mapping_bulk_reset_confirm({}, { locale }));
	const cancelLabel = $derived(m.opt_mapping_bulk_reset_cancel({}, { locale }));
	let cancelButton = $state<HTMLButtonElement | null>(null);
	let dialogPanel = $state<HTMLDivElement | null>(null);
	let previousTrigger = $state<HTMLElement | null>(null);
	let wasOpen = $state(false);

	function trapFocus(event: KeyboardEvent): void {
		if (event.key !== 'Tab' || !dialogPanel) return;
		const focusable = [
			...dialogPanel.querySelectorAll<HTMLElement>(
				'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
			),
		];
		if (focusable.length === 0) {
			event.preventDefault();
			dialogPanel.focus();
			return;
		}
		const currentIndex = focusable.indexOf(document.activeElement as HTMLElement);
		if (event.shiftKey && currentIndex <= 0) {
			event.preventDefault();
			focusable.at(-1)?.focus();
		} else if (!event.shiftKey && currentIndex === focusable.length - 1) {
			event.preventDefault();
			focusable[0]?.focus();
		}
	}

	$effect(() => {
		if (!open) {
			if (wasOpen) {
				wasOpen = false;
				const trigger = previousTrigger;
				previousTrigger = null;
				if (trigger?.isConnected && !trigger.matches(':disabled')) trigger.focus();
				else if (fallbackFocus?.isConnected) fallbackFocus.focus();
			}
			return;
		}
		if (!wasOpen) {
			wasOpen = true;
			previousTrigger =
				document.activeElement instanceof HTMLElement ? document.activeElement : null;
		}
		const focusTarget = pending ? dialogPanel : cancelButton;
		void tick().then(() => {
			if (open) focusTarget?.focus();
		});
	});
</script>

{#if open}
	<ModalBackdrop
		onClose={() => !pending && onCancel()}
		ariaRole="alertdialog"
		ariaLabel={title}
		onKeydown={trapFocus}
	>
		<div
			bind:this={dialogPanel}
			class="text-pad-text pad-panel-bg border-pad-danger-border w-full max-w-sm rounded-lg border p-5 shadow-pad-panel"
			role="document"
			tabindex="-1"
			aria-busy={pending}
		>
			<h2 class="text-pad-danger m-0 mb-2 text-base font-semibold">{title}</h2>
			<p class="text-pad-text/85 mb-4 text-sm leading-relaxed">{body}</p>
			{#if error}
				<p
					class="border-pad-danger-border text-pad-danger mb-4 rounded-md border px-3 py-2 text-sm"
					role="alert"
				>
					{error}
				</p>
			{/if}
			<div class="flex justify-end gap-2.5">
				<button
					bind:this={cancelButton}
					type="button"
					class="bg-pad-chip text-pad-text border-pad-border cursor-pointer rounded-md border px-3.5 py-2 text-sm hover:brightness-125 focus-visible:ring-pad-accent focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-50"
					disabled={pending}
					onclick={onCancel}
				>
					{cancelLabel}
				</button>
				<button
					type="button"
					class="border-pad-danger-border text-pad-danger cursor-pointer rounded-md border bg-transparent px-3.5 py-2 text-sm font-semibold hover:brightness-125 focus-visible:ring-pad-danger focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-50"
					disabled={pending}
					onclick={onConfirm}
				>
					{confirmLabel}
				</button>
			</div>
		</div>
	</ModalBackdrop>
{/if}
