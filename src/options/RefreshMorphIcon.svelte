<script lang="ts">
	import type { RefreshUiState } from './mapping-page-helpers';

	let { state }: { state: RefreshUiState } = $props();

	const visualState = $derived(
		state === 'refreshing'
			? 'refreshing'
			: state === 'updated' || state === 'current'
				? 'success'
				: 'idle',
	);
</script>

<svg
	data-refresh-morph-icon
	data-state={visualState}
	viewBox="0 0 24 24"
	fill="none"
	stroke="currentColor"
	stroke-width="2"
	stroke-linecap="round"
	stroke-linejoin="round"
	class="pad-refresh-morph-icon h-4 w-4"
	aria-hidden="true"
>
	<!-- Exact Lucide refresh-cw geometry. -->
	<g data-refresh-glyph>
		<path d="M3 12a9 9 0 0 1 9-9a9.75 9.75 0 0 1 6.74 2.74L21 8" />
		<path d="M21 3v5h-5m5 4a9 9 0 0 1-9 9a9.75 9.75 0 0 1-6.74-2.74L3 16" />
		<path d="M8 16H3v5" />
	</g>
	<!-- Exact Lucide circle-check geometry. -->
	<g data-check-glyph>
		<circle data-check-circle cx="12" cy="12" r="10" />
		<path data-check-mark d="m9 12l2 2l4-4" />
	</g>
</svg>
