<script lang="ts">
	// Import/export UX: owns text box, file selection, reading, and parsing.
	// The page only receives parsed results to stage (profile) or commit (bundle).
	import { m } from '../core/i18n';
	import { bundleFromImport, profileToConfig } from '../core/profile';
	import type { Locale } from '../core/i18n';
	import type { ProfilesState } from '../core/profiles';
	import type { Config } from '../core/types';

	interface Props {
		locale: Locale;
		ready: boolean;
		locked: boolean;
		/** Full-setup import lock: only an in-flight action, so it can recover an unreadable authority. */
		importLocked: boolean;
		/** Changes whenever the draft does; a file read that outlives it is dropped. */
		draftStamp: () => unknown;
		profileExport: () => unknown;
		bundleExport: () => unknown;
		onProfileConfig: (config: Config) => void;
		onBundle: (state: ProfilesState) => void;
		onBundleError: (message: string) => void;
	}

	let {
		locale,
		ready,
		locked,
		importLocked,
		draftStamp,
		profileExport,
		bundleExport,
		onProfileConfig,
		onBundle,
		onBundleError,
	}: Props = $props();

	const errorText = (error: unknown): string =>
		error instanceof Error ? error.message : String(error);

	let jsonText = $state('');
	let profileFileInput = $state<HTMLInputElement | null>(null);
	let bundleFileInput = $state<HTMLInputElement | null>(null);
	/** A file read is in flight; a second upload must not race it. */
	let reading = $state(false);
	const profileLocked = $derived(locked || reading);
	const bundleLocked = $derived(importLocked || reading);

	function downloadJson(filename: string, data: unknown): void {
		const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
		const url = URL.createObjectURL(blob);
		const anchor = document.createElement('a');
		anchor.href = url;
		anchor.download = filename;
		anchor.click();
		URL.revokeObjectURL(url);
	}

	function exportToBox(): void {
		if (!ready) return;
		jsonText = JSON.stringify(profileExport(), null, 2);
	}

	function importFromBox(): void {
		if (locked) return;
		try {
			onProfileConfig(profileToConfig(JSON.parse(jsonText)));
		} catch (error) {
			alert(m.opt_invalid_json({ error: errorText(error) }, { locale }));
		}
	}

	function selectedFile(event: Event): File | null {
		const input = event.currentTarget as HTMLInputElement;
		const file = input.files?.[0] ?? null;
		input.value = '';
		return file;
	}

	async function onProfileUpload(event: Event): Promise<void> {
		const file = selectedFile(event);
		if (profileLocked || !file) return;
		const stamp = draftStamp();
		reading = true;
		try {
			const config = profileToConfig(JSON.parse(await file.text()));
			if (stamp === draftStamp() && !locked) onProfileConfig(config);
		} catch (error) {
			if (stamp === draftStamp())
				alert(m.opt_invalid_file({ error: errorText(error) }, { locale }));
		} finally {
			reading = false;
		}
	}

	function onBundleUpload(event: Event): void {
		// Reset selection before confirmation so cancellation can choose same file again.
		const file = selectedFile(event);
		if (!file || bundleLocked) return;
		const message = `${m.opt_full_setup_import_confirm({}, { locale })}\n\n${m.opt_full_setup_replace_warning({}, { locale })}`;
		if (!window.confirm(message)) return;
		reading = true;
		void file
			.text()
			.then(
				(text) => {
					let state: ProfilesState;
					try {
						state = bundleFromImport(JSON.parse(text));
					} catch (error) {
						const code = (error as { code?: unknown } | null)?.code;
						return onBundleError(
							code === 'newer-version'
								? m.opt_bundle_newer({}, { locale })
								: m.opt_bundle_invalid_document({}, { locale }),
						);
					}
					// The page's import takes the store's pending lock synchronously.
					onBundle(state);
				},
				() => onBundleError(m.opt_bundle_invalid_document({}, { locale })),
			)
			.finally(() => (reading = false));
	}
</script>

<details class="mt-5">
	<summary class="text-pad-muted cursor-pointer">{m.opt_importexport({}, { locale })}</summary>
	<textarea
		class="bg-pad-bg-3 text-pad-text/80 border-pad-border mt-2 h-36 w-full rounded-md border p-2.5 font-mono text-xs leading-relaxed"
		aria-label={m.opt_importexport_textarea_aria({}, { locale })}
		spellcheck="false"
		disabled={locked}
		bind:value={jsonText}
	></textarea>
	<div class="mt-3 flex flex-wrap gap-2.5">
		<button
			type="button"
			class="bg-pad-chip text-pad-text border-pad-border cursor-pointer rounded-md border px-3.5 py-2 text-sm hover:brightness-125"
			disabled={!ready}
			onclick={exportToBox}
		>
			{m.opt_copy_to_box({}, { locale })}
		</button>
		<button
			type="button"
			class="bg-pad-chip text-pad-text border-pad-border cursor-pointer rounded-md border px-3.5 py-2 text-sm hover:brightness-125"
			disabled={locked}
			onclick={importFromBox}
		>
			{m.opt_apply_from_box({}, { locale })}
		</button>
		<!-- Export stays read-only during import: parent defers authority adoption, so this
			reads stable pre-import snapshot while all mutating controls remain locked. -->
		<button
			type="button"
			class="bg-pad-chip text-pad-text border-pad-border cursor-pointer rounded-md border px-3.5 py-2 text-sm hover:brightness-125"
			disabled={!ready}
			onclick={() => ready && downloadJson('padmonk-profile.json', profileExport())}
		>
			{m.opt_download({}, { locale })}
		</button>
		<button
			type="button"
			class="bg-pad-chip text-pad-text border-pad-border cursor-pointer rounded-md border px-3.5 py-2 text-sm hover:brightness-125"
			disabled={profileLocked}
			onclick={() => profileFileInput?.click()}
		>
			{m.opt_upload({}, { locale })}
		</button>
		<input
			bind:this={profileFileInput}
			type="file"
			accept="application/json,.json"
			disabled={profileLocked}
			class="hidden"
			onchange={onProfileUpload}
		/>
	</div>

	<section
		class="border-pad-border bg-pad-bg-3/40 mt-4 rounded-md border p-3"
		aria-label={m.opt_full_setup_title({}, { locale })}
	>
		<h3 class="text-pad-text text-sm font-medium">{m.opt_full_setup_title({}, { locale })}</h3>
		<p class="text-pad-muted mt-1 text-xs leading-relaxed">
			{m.opt_full_setup_desc({}, { locale })}
		</p>
		<p class="text-pad-text mt-2 text-xs font-medium leading-relaxed" role="alert">
			{m.opt_full_setup_replace_warning({}, { locale })}
		</p>
		<div class="mt-3 flex flex-wrap gap-2.5">
			<button
				type="button"
				class="bg-pad-chip text-pad-text border-pad-border cursor-pointer rounded-md border px-3.5 py-2 text-sm hover:brightness-125"
				disabled={!ready}
				onclick={() => ready && downloadJson('padmonk-full-setup.json', bundleExport())}
			>
				{m.opt_export_all({}, { locale })}
			</button>
			<button
				type="button"
				class="bg-pad-chip text-pad-text border-pad-border cursor-pointer rounded-md border px-3.5 py-2 text-sm hover:brightness-125"
				disabled={bundleLocked}
				onclick={() => bundleFileInput?.click()}
			>
				{m.opt_import_all({}, { locale })}
			</button>
			<input
				bind:this={bundleFileInput}
				type="file"
				accept="application/json,.json"
				disabled={bundleLocked}
				class="hidden"
				onchange={onBundleUpload}
			/>
		</div>
	</section>
</details>
