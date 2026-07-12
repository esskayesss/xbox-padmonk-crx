<script lang="ts">
	// Bind Profiles tab strip — a horizontally-scrollable row of profile tabs for
	// the Options Settings page. Pure presentational leaf: no chrome.*, no
	// storage, no business logic. The integrator owns every side effect via the
	// callback props; this file only tracks local UI state (which tab is being
	// renamed, the edit buffer, and whether the overflow menu is open).
	//
	// Interaction model:
	//   - click an INACTIVE tab        -> onSelect(id)
	//   - click the ACTIVE tab         -> enter inline rename (native <input>)
	//   - trailing "+"                 -> onAdd()
	//   - "⋮" on the active tab        -> popover with Duplicate / Delete
	//
	// Rename uses a real <input type="text"> (NOT contenteditable), styled to
	// match the tab. Commit on Enter/blur (only when non-empty AND changed),
	// discard on Escape. The parent re-normalizes (dedupe/clamp) so validation
	// here stays light (just trim). The overflow menu closes on outside pointer
	// down (window listener, bound only while open) and on Escape.
	import { m } from '../core/i18n';
	import type { Locale } from '../core/i18n';

	interface Props {
		profiles: { id: string; name: string }[];
		activeProfileId: string;
		locale: Locale;
		onSelect: (id: string) => void;
		onRename: (id: string, name: string) => void; // commit a new name
		onAdd: () => void; // add a blank/new profile
		onDuplicate: (id: string) => void;
		onDelete: (id: string) => void; // parent guards last-profile
		canDelete?: boolean; // false hides the Delete menu item (last profile)
		disabled?: boolean;
	}
	let {
		profiles,
		activeProfileId,
		locale,
		onSelect,
		onRename,
		onAdd,
		onDuplicate,
		onDelete,
		canDelete = true,
		disabled = false,
	}: Props = $props();

	// Swallow on our own subtree so the trailing menu's clicks never bubble up to
	// a tab (which would trip rename) or the page.
	const stop = (e: Event) => e.stopPropagation();

	// Local UI state only.
	let editingId = $state<string | null>(null); // tab currently in rename mode
	let editValue = $state(''); // rename buffer
	let menuOpen = $state(false); // overflow popover open?
	let rootEl: HTMLUListElement | null = $state(null);
	let menuButtonEl: HTMLButtonElement | null = $state(null);
	let menuEl: HTMLDivElement | null = $state(null);
	let inputEl: HTMLInputElement | null = $state(null);

	const MENU_MARGIN = 8;
	const MENU_GAP = 4;

	/** Move the popover outside the horizontally scrolling tab strip. */
	function portal(node: HTMLDivElement): { destroy(): void } {
		menuEl = node;
		node.style.visibility = 'hidden';
		document.body.append(node);
		positionMenu();
		node.style.visibility = '';
		void document.fonts?.ready.then(positionMenu);
		return {
			destroy() {
				if (menuEl === node) menuEl = null;
				node.remove();
			},
		};
	}

	function positionMenu(): void {
		if (!menuButtonEl || !menuEl) return;
		const trigger = menuButtonEl.getBoundingClientRect();
		menuEl.style.maxHeight = `${Math.max(0, window.innerHeight - MENU_MARGIN * 2)}px`;
		menuEl.style.overflowY = 'auto';
		const menu = menuEl.getBoundingClientRect();
		const left = Math.min(
			Math.max(MENU_MARGIN, trigger.right - menu.width),
			Math.max(MENU_MARGIN, window.innerWidth - menu.width - MENU_MARGIN),
		);
		const below = trigger.bottom + MENU_GAP;
		const above = trigger.top - menu.height - MENU_GAP;
		const top =
			below + menu.height <= window.innerHeight - MENU_MARGIN
				? below
				: Math.max(MENU_MARGIN, above);
		menuEl.style.top = `${top}px`;
		menuEl.style.left = `${left}px`;
	}

	function beginRename(profile: { id: string; name: string }): void {
		if (disabled) return;
		menuOpen = false;
		editingId = profile.id;
		editValue = profile.name;
	}

	function commitRename(): void {
		if (disabled) return;
		const id = editingId;
		if (id == null) return;
		const next = editValue.trim();
		const current = profiles.find((p) => p.id === id)?.name ?? '';
		editingId = null;
		// Only commit a real, non-empty change. Parent re-normalizes the rest.
		if (next && next !== current) onRename(id, next);
	}

	function cancelRename(): void {
		if (disabled) return;
		editingId = null;
	}

	function onTabClick(profile: { id: string; name: string }): void {
		if (disabled || editingId === profile.id) return; // already editing this tab
		if (profile.id === activeProfileId) beginRename(profile);
		else onSelect(profile.id);
	}

	function onInputKeydown(e: KeyboardEvent): void {
		e.stopPropagation();
		if (e.key === 'Enter') {
			e.preventDefault();
			commitRename();
		} else if (e.key === 'Escape') {
			e.preventDefault();
			cancelRename();
		}
	}

	// Auto-focus + select-all when the rename input mounts.
	$effect(() => {
		if (disabled) {
			menuOpen = false;
			editingId = null;
			return;
		}
		if (editingId && inputEl) {
			inputEl.focus();
			inputEl.select();
		}
	});

	// Outside-interaction close for the overflow menu. Bound only while open; the
	// $effect cleanup detaches it on close/destroy.
	$effect(() => {
		if (!menuOpen) return;
		const onWindowPointerDown = (e: PointerEvent) => {
			const target = e.target as Node | null;
			if (target && !rootEl?.contains(target) && !menuEl?.contains(target)) {
				menuOpen = false;
			}
		};
		const onWindowKeydown = (e: KeyboardEvent) => {
			if (e.key === 'Escape') menuOpen = false;
		};
		const onViewportChange = () => positionMenu();
		window.addEventListener('pointerdown', onWindowPointerDown, true);
		window.addEventListener('keydown', onWindowKeydown, true);
		window.addEventListener('resize', onViewportChange);
		window.addEventListener('scroll', onViewportChange, true);
		return () => {
			window.removeEventListener('pointerdown', onWindowPointerDown, true);
			window.removeEventListener('keydown', onWindowKeydown, true);
			window.removeEventListener('resize', onViewportChange);
			window.removeEventListener('scroll', onViewportChange, true);
		};
	});

	const addLabel = $derived(m.opt_profile_add({}, { locale }));
	const menuLabel = $derived(m.opt_profile_menu({}, { locale }));
	const duplicateLabel = $derived(m.opt_profile_duplicate({}, { locale }));
	const deleteLabel = $derived(m.opt_profile_delete({}, { locale }));
</script>

<ul bind:this={rootEl} class="flex items-stretch gap-1 overflow-x-auto pad-thin-scrollbar">
	{#each profiles as profile (profile.id)}
		{@const isActive = profile.id === activeProfileId}
		{@const isEditing = editingId === profile.id}
		<li class="relative flex shrink-0 items-stretch">
			{#if isEditing}
				<!-- Inline rename: a native <input> styled to match the tab. -->
				<input
					bind:this={inputEl}
					type="text"
					class="border-pad-accent text-pad-accent bg-pad-chip min-w-24 max-w-44 rounded-sm border px-3 py-1.5 text-sm outline-none"
					value={editValue}
					aria-label={m.opt_profile_rename_aria({ name: profile.name }, { locale })}
					{disabled}
					oninput={(e) => (editValue = e.currentTarget.value)}
					onkeydown={onInputKeydown}
					onblur={commitRename}
					onpointerdown={stop}
					onclick={stop}
				/>
			{:else}
				<button
					type="button"
					class="flex max-w-44 cursor-pointer items-center rounded-sm border px-3 py-1.5 text-sm
						{isActive
						? 'border-pad-accent text-pad-accent bg-pad-chip'
						: 'border-pad-border text-pad-text hover:bg-pad-key/10'}"
					aria-pressed={isActive}
					aria-current={isActive ? 'page' : undefined}
					aria-label={m.opt_profile_tab_aria({ name: profile.name }, { locale })}
					{disabled}
					onclick={() => onTabClick(profile)}
				>
					<span class="min-w-0 truncate">{profile.name}</span>
				</button>
				{#if isActive}
					<button
						bind:this={menuButtonEl}
						type="button"
						class="border-pad-accent text-pad-muted hover:text-pad-accent bg-pad-chip -ml-1 cursor-pointer rounded-sm border px-2 text-base leading-none"
						aria-expanded={menuOpen}
						aria-controls={`profile-actions-${profile.id}`}
						aria-label={menuLabel}
						title={menuLabel}
						{disabled}
						onclick={() => (menuOpen = !menuOpen)}
					>
						⋮
					</button>
				{/if}

				{#if isActive && menuOpen}
					<div
						use:portal
						id={`profile-actions-${profile.id}`}
						class="pad-panel-bg border-pad-accent/40 fixed z-50 min-w-32 rounded-sm border p-1 shadow-pad-panel"
						role="group"
						aria-label={menuLabel}
						onpointerdown={stop}
					>
						<button
							type="button"
							class="text-pad-text hover:bg-pad-chip flex w-full cursor-pointer items-center rounded-sm px-2 py-1.5 text-left text-sm"
							{disabled}
							onclick={(e) => {
								stop(e);
								menuOpen = false;
								onDuplicate(activeProfileId);
							}}
						>
							{duplicateLabel}
						</button>
						{#if canDelete}
							<button
								type="button"
								class="text-pad-danger hover:bg-pad-chip flex w-full cursor-pointer items-center rounded-sm px-2 py-1.5 text-left text-sm"
								{disabled}
								onclick={(e) => {
									stop(e);
									menuOpen = false;
									onDelete(activeProfileId);
								}}
							>
								{deleteLabel}
							</button>
						{/if}
					</div>
				{/if}
			{/if}
		</li>
	{/each}

	<!-- Trailing add button: always visible at the strip end. -->
	<li class="flex shrink-0">
		<button
			type="button"
			class="border-pad-border text-pad-muted hover:text-pad-accent hover:bg-pad-key/10 flex shrink-0 cursor-pointer items-center rounded-sm border px-3 py-1.5 text-base leading-none"
			aria-label={addLabel}
			title={addLabel}
			{disabled}
			onclick={onAdd}
		>
			+
		</button>
	</li>
</ul>
