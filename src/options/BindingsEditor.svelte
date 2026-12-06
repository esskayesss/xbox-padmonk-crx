<script lang="ts">
	import { actionEq, groupsForOptions } from '../core/controller-actions';
	import { m } from '../core/i18n';
	import { prettyInput } from '../core/labels';
	import type { Locale } from '../core/i18n';
	import type { Action, Bindings } from '../core/types';

	interface Props {
		bindings: Bindings;
		locale: Locale;
		layoutMap?: ReadonlyMap<string, string>;
		disabled: boolean;
		capturingId: string | null;
		onToggleCapture: (action: Action, id: string) => void;
		onUnbind: (inputId: string) => void;
	}

	let { bindings, locale, layoutMap, disabled, capturingId, onToggleCapture, onUnbind }: Props =
		$props();

	const groups = $derived(groupsForOptions(locale));

	function inputsFor(action: Action): string[] {
		return Object.keys(bindings).filter((id) => actionEq(bindings[id], action));
	}

	function iconUrl(icon: string): string {
		try {
			return chrome.runtime?.getURL?.(`assets/bind-icons/${icon}`) ?? '';
		} catch {
			return '';
		}
	}
</script>

{#each groups as group (group.title)}
	<h3
		class="text-pad-muted border-pad-chip mt-7 mb-2.5 border-b pb-1.5 text-sm font-normal tracking-widest uppercase"
	>
		{group.title}
	</h3>
	{#if group.info}
		<div class="text-pad-muted italic">{group.info}</div>
	{/if}
	{#if group.items.length}
		<div class="grid grid-cols-field items-center gap-x-3.5 gap-y-2">
			{#each group.items as item (item.id)}
				<div class="text-pad-text/80 flex items-center gap-2">
					{#if item.icon}
						<img
							src={iconUrl(item.icon)}
							alt=""
							aria-hidden="true"
							class="pad-icon-glow size-5 shrink-0 object-contain"
						/>
					{/if}
					<span>{item.label}</span>
				</div>
				<div class="flex flex-wrap items-center gap-1.5">
					{#each inputsFor(item.action) as id (id)}
						<span
							class="bg-pad-chip border-pad-border inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-sm"
						>
							<b class="text-pad-key font-semibold">{prettyInput(id, locale, layoutMap)}</b>
							<button
								type="button"
								class="chip-x text-pad-danger cursor-pointer font-bold"
								title={m.opt_unbind({}, { locale })}
								aria-label={m.opt_unbind_aria(
									{ input: prettyInput(id, locale, layoutMap) },
									{ locale },
								)}
								{disabled}
								onclick={() => onUnbind(id)}>×</button
							>
						</span>
					{/each}
					<button
						type="button"
						class="cursor-pointer rounded-md border border-dashed px-2.5 py-0.5 text-sm {capturingId ===
						item.id
							? 'border-pad-capture bg-pad-capture-bg text-pad-capture animate-pulse'
							: 'border-pad-accent/40 bg-pad-green/10 text-pad-accent'}"
						{disabled}
						onclick={() => onToggleCapture(item.action, item.id)}
					>
						{capturingId === item.id
							? m.opt_capture_input({}, { locale })
							: m.opt_add({}, { locale })}
					</button>
				</div>
			{/each}
		</div>
	{/if}
{/each}
