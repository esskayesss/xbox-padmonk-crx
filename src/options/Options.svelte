<script lang="ts">
	// Two-page Advanced Settings shell: sponsor banner, hash-routed tabs, footer,
	// and ownership of the single shared OptionsStore (one authority read, one
	// storage subscription, one pending flag, one locale for every page).
	import { onMount } from 'svelte';
	import { m } from '../core/i18n';
	import { OptionsStore } from './options-store.svelte';
	import SettingsPage from './SettingsPage.svelte';
	import MappingPage from './MappingPage.svelte';

	const GITHUB_SPONSORS_URL =
		'https://redirects.esskayesss.dev/sponsor-github?utm_source=padmonk-ext&utm_medium=options&utm_campaign=support';
	const BUY_ME_COFFEE_URL =
		'https://redirects.esskayesss.dev/sponsor-coffee?utm_source=padmonk-ext&utm_medium=options&utm_campaign=support';
	const GITHUB_REPO_URL =
		'https://redirects.esskayesss.dev/padmonk-repo?utm_source=padmonk-ext&utm_medium=options&utm_campaign=repo';
	const BUG_REPORT_URL =
		'https://redirects.esskayesss.dev/padmonk-issues?utm_source=padmonk-ext&utm_medium=options&utm_campaign=bug-report';
	const WEBSITE_URL =
		'https://redirects.esskayesss.dev/padmonk-web?utm_source=padmonk-ext&utm_medium=options&utm_campaign=docs';
	const WHATS_NEW_PATH = 'src/whatsnew/index.html';

	type Page = 'settings' | 'mapping';

	/** Map the URL hash to a page (default = settings). */
	function pageFromHash(): Page {
		return location.hash.replace(/^#\/?/, '') === 'mapping' ? 'mapping' : 'settings';
	}

	const store = new OptionsStore();
	let page = $state<Page>('settings');
	const locale = $derived(store.locale);

	function go(next: Page): void {
		if (store.pending) return;
		location.hash = `#/${next}`;
	}

	function openWhatsNew(): void {
		const url = chrome?.runtime?.getURL
			? chrome.runtime.getURL(WHATS_NEW_PATH)
			: `/${WHATS_NEW_PATH}`;
		if (chrome?.tabs?.create) {
			void chrome.tabs.create({ url });
			return;
		}
		window.open(url, '_blank', 'noreferrer');
	}

	onMount(() => {
		page = pageFromHash();
		const onHash = (): void => {
			// Never switch pages under an in-flight authority action.
			if (store.pending) location.hash = `#/${page}`;
			else page = pageFromHash();
		};
		window.addEventListener('hashchange', onHash);
		const stop = store.start();
		return () => {
			window.removeEventListener('hashchange', onHash);
			stop();
		};
	});

	const tabClass = (active: boolean): string =>
		`cursor-pointer rounded-md px-4 py-2 text-sm font-semibold ${
			active
				? 'bg-pad-chip text-pad-accent border border-pad-accent'
				: 'text-pad-muted border border-transparent hover:text-pad-accent'
		}`;
</script>

<div
	class="text-pad-text mx-auto min-h-screen max-w-5xl px-5 pt-7 pb-16 font-sans text-sm leading-relaxed"
>
	<section
		class="bg-pad-sponsor text-pad-sponsor-soft border-pad-sponsor-strong mb-4 flex flex-col gap-3 rounded-md border px-4 py-3 shadow-pad-hud sm:flex-row sm:items-center sm:justify-between"
	>
		<div>
			<div class="text-sm font-black tracking-wide uppercase">
				❤ {m.opt_support_title({}, { locale })}
			</div>
			<div class="text-pad-sponsor-soft/85 text-xs">
				{m.opt_support_subtitle({}, { locale })}
			</div>
		</div>
		<div class="flex gap-2">
			<a
				href={GITHUB_SPONSORS_URL}
				target="_blank"
				rel="noreferrer"
				class="bg-pad-sponsor-soft text-pad-sponsor-strong rounded-sm px-3 py-1 text-xs font-black uppercase hover:brightness-95"
			>
				{m.opt_support_github_sponsors({}, { locale })}
			</a>
			<a
				href={BUY_ME_COFFEE_URL}
				target="_blank"
				rel="noreferrer"
				class="border-pad-coffee-border bg-pad-coffee text-pad-coffee-text hover:bg-pad-coffee-hover rounded-sm border px-3 py-1 text-xs font-black uppercase"
			>
				{m.opt_support_coffee({}, { locale })}
			</a>
		</div>
	</section>

	<!-- Top-level page tabs (hash-routed). -->
	<nav
		class="border-pad-border mb-6 flex gap-2 border-b pb-3"
		aria-label={m.opt_settings_pages_aria({}, { locale })}
	>
		<button
			type="button"
			class={tabClass(page === 'settings')}
			aria-current={page === 'settings' ? 'page' : undefined}
			disabled={store.pending}
			onclick={() => go('settings')}
		>
			{m.opt_tab_settings({}, { locale })}
		</button>
		<button
			type="button"
			class={tabClass(page === 'mapping')}
			aria-current={page === 'mapping' ? 'page' : undefined}
			disabled={store.pending}
			onclick={() => go('mapping')}
		>
			{m.opt_tab_mapping({}, { locale })}
		</button>
		<button
			type="button"
			class="text-pad-muted border-pad-border hover:border-pad-accent hover:text-pad-accent ml-auto cursor-pointer rounded-md border px-3 py-2 text-xs font-semibold"
			onclick={openWhatsNew}
		>
			{m.whatsnew_changes_heading({}, { locale })} ↗
		</button>
	</nav>

	<!-- Both pages stay MOUNTED; only visibility toggles. This preserves
	     SettingsPage's unsaved draft across tab switches (unmounting would silently
	     discard it — the beforeunload guard only fires on real unload). -->
	<div class:hidden={page !== 'settings'}>
		<SettingsPage {store} active={page === 'settings'} />
	</div>
	<div class:hidden={page !== 'mapping'}>
		<MappingPage {store} active={page === 'mapping'} />
	</div>

	<footer
		class="border-pad-border text-pad-muted mt-10 flex flex-wrap items-center gap-4 border-t pt-4 text-xs"
	>
		<a
			href={GITHUB_REPO_URL}
			target="_blank"
			rel="noreferrer"
			class="text-pad-accent hover:underline"
		>
			{m.opt_footer_repo({}, { locale })}
		</a>
		<a href={WEBSITE_URL} target="_blank" rel="noreferrer" class="text-pad-accent hover:underline">
			{m.opt_footer_web({}, { locale })}
		</a>
		<a
			href={BUG_REPORT_URL}
			target="_blank"
			rel="noreferrer"
			class="text-pad-accent hover:underline"
		>
			{m.opt_footer_bug({}, { locale })}
		</a>
	</footer>
</div>
