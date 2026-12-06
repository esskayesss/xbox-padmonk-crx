<script lang="ts">
	// Generic destructive confirmation (remove game, reset all mappings, delete
	// profile). ModalBackdrop owns focus trap/restore; the safe Cancel action
	// gets initial focus. While `pending`, both actions are disabled and focus
	// parks on the panel so it never falls out of the dialog.
	import { tick } from 'svelte';
	import ModalBackdrop from './ModalBackdrop.svelte';

	interface Props {
		open: boolean;
		title: string;
		body: string;
		confirmLabel: string;
		cancelLabel: string;
		pending?: boolean;
		error?: string | null;
		fallbackFocus?: HTMLElement | null;
		onConfirm: () => void;
		onCancel: () => void;
	}

	let {
		open,
		title,
		body,
		confirmLabel,
		cancelLabel,
		pending = false,
		error = null,
		fallbackFocus = null,
		onConfirm,
		onCancel,
	}: Props = $props();

	const BUTTON =
		'cursor-pointer rounded-md border px-3.5 py-2 text-sm hover:brightness-125 focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-50';

	let panel = $state<HTMLDivElement | null>(null);
	let cancelButton = $state<HTMLButtonElement | null>(null);
	let lastPending: boolean | null = null;

	$effect(() => {
		const busy = open && pending;
		if (!open) return void (lastPending = null);
		if (lastPending !== null && lastPending !== busy) {
			void tick().then(() => (busy ? panel : cancelButton)?.focus());
		}
		lastPending = busy;
	});
</script>

{#if open}
	<ModalBackdrop
		onClose={() => !pending && onCancel()}
		ariaRole="alertdialog"
		ariaLabel={title}
		{fallbackFocus}
	>
		<div
			bind:this={panel}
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
					data-autofocus
					type="button"
					class="{BUTTON} bg-pad-chip text-pad-text border-pad-border focus-visible:ring-pad-accent"
					disabled={pending}
					onclick={onCancel}
				>
					{cancelLabel}
				</button>
				<button
					type="button"
					class="{BUTTON} border-pad-danger-border text-pad-danger bg-transparent font-semibold focus-visible:ring-pad-danger"
					disabled={pending}
					onclick={onConfirm}
				>
					{confirmLabel}
				</button>
			</div>
		</div>
	</ModalBackdrop>
{/if}
