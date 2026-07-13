// Bounded real-Chromium smoke for unpacked padmonk.
// Browser-originated keyboard input only; synthetic page events are rejected by production capture.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '..');
const dist = resolve(root, 'dist');
const skipBuild = process.argv.includes('--skip-build');
const fixtureUrl = 'https://gamepad-tester.com/padm0nk-smoke';
const bahnschriftCdn =
	'https://assets.play.xbox.com/playxbox/static/media/Bahnschrift.30b0e116.woff';
const timeout = 15_000;
const settleMs = 500;
const XBOX_ORIGIN = 'https://www.xbox.com';
const mappingProductId = '9N872NBW5XG5';
const mappingGameTitle = 'Padmonk Smoke Game';
const mappingGameSlug = 'padmonk-smoke-game';
const mappingStableUrl = `${XBOX_ORIGIN}/en-US/play/games/${mappingGameSlug}/${mappingProductId}`;
const mappingPreviewDetailsUrl = `https://play.xbox.com/products/${mappingProductId}/${mappingGameSlug}`;
const mappingLaunchUrl = `${XBOX_ORIGIN}/en-US/play/launch/${mappingGameSlug}/${mappingProductId}`;
const mappingLongProductId = '9P1ABCDEF234';
const mappingLongTitle = `Padmonk ${'very-long-game-title '.repeat(24)}`.trim();
const mappingThirdProductId = '9Q2ABCDEF345';
const mappingThirdTitle = 'Padmonk Bulk Queue Game';
const mappingExistingCoverUrl =
	'https://store-images.s-microsoft.com/image/apps.mapping-smoke-existing.png';
const mappingFixturePosterUrl =
	'https://store-images.s-microsoft.com/image/apps.mapping-smoke-poster.png';
const posterSvg =
	'<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450" viewBox="0 0 300 450"><rect width="300" height="450" fill="#107c10"/></svg>';

function assert(condition, message) {
	if (!condition) throw new Error(message);
}

function sleep(milliseconds) {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitFor(check, message) {
	const end = Date.now() + timeout;
	while (Date.now() < end) {
		if (await check()) return;
		await sleep(100);
	}
	throw new Error(message);
}

function fixture(frame = false) {
	return `<!doctype html><html><head><title>padmonk smoke</title></head><body>
		<main id="fixture">${frame ? 'same-origin frame' : '<iframe id="same-origin-frame" src="/padmonk-frame"></iframe>'}</main>
	</body></html>`;
}

function xboxProductFixture(urlString) {
	let routeProductId = '';
	try {
		routeProductId =
			new URL(urlString).pathname
				.split('/')
				.filter(Boolean)
				.find((segment) => /^(?=.*\d)[A-Za-z0-9]{12}$/.test(segment))
				?.toUpperCase() ?? '';
	} catch {
		// Route API always supplies an absolute URL; empty id keeps malformed fixtures inert.
	}
	return `<!doctype html><html><head><title>${mappingGameTitle} | Xbox</title></head><body>
		<main data-product-id="${routeProductId}">
			<h1>${mappingGameTitle}</h1>
			<img data-testid="ProductDetailsHeaderBoxArt" class="fixture-poster" src="${mappingFixturePosterUrl}" alt="${mappingGameTitle}" width="300" height="450">
		</main>
	</body></html>`;
}

if (!skipBuild) execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit' });

const userDataDir = mkdtempSync(resolve(tmpdir(), 'padmonk-extension-smoke-'));
const browserErrors = [];
const failedRequests = [];
const watchedPages = new WeakSet();
const watchedWorkers = new WeakSet();
let context;
let extensionId = '';
let primaryError;

const watchPage = (page) => {
	if (watchedPages.has(page)) return;
	watchedPages.add(page);
	const label = () => page.url() || '<new page>';
	page.on('console', (message) => {
		if (message.type() === 'error') browserErrors.push(`${label()} console: ${message.text()}`);
	});
	page.on('pageerror', (error) => browserErrors.push(`${label()} pageerror: ${error.message}`));
};

const watchWorker = (worker) => {
	if (watchedWorkers.has(worker)) return;
	watchedWorkers.add(worker);
	worker.on('console', (message) => {
		if (message.type() === 'error') {
			browserErrors.push(`service worker ${worker.url()} console: ${message.text()}`);
		}
	});
};

try {
	context = await chromium.launchPersistentContext(userDataDir, {
		headless: false,
		args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
	});

	// Attach observers before routes, pages, or scenario work. Shutdown events count too.
	context.on('page', watchPage);
	context.on('serviceworker', watchWorker);
	context.on('weberror', (error) =>
		browserErrors.push(`browser weberror: ${error.error().message}`),
	);
	context.on('requestfailed', (request) => {
		const url = request.url();
		const errorText = request.failure()?.errorText ?? 'unknown failure';
		if (
			url === bahnschriftCdn ||
			(new URL(url).searchParams.get('padmonkRefresh') === '1' && errorText === 'net::ERR_ABORTED')
		)
			return;
		failedRequests.push(`${url} (${errorText})`);
	});
	for (const page of context.pages()) watchPage(page);
	for (const worker of context.serviceWorkers()) watchWorker(worker);

	const worker =
		context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker', { timeout }));
	watchWorker(worker);
	extensionId = new URL(worker.url()).host;
	assert(extensionId, `could not derive extension ID from service worker ${worker.url()}`);
	const extensionPrefix = `chrome-extension://${extensionId}/`;
	const durableEnabled = () =>
		worker.evaluate(async () => {
			const stored = await chrome.storage.local.get('profiles');
			return stored.profiles?.globals?.enabled;
		});

	// CDN font is optional. Force only its known failure; every other failed request is fatal.
	await context.route(bahnschriftCdn, (route) => route.abort('failed'));
	await context.route('https://gamepad-tester.com/**', async (route) => {
		await route.fulfill({
			contentType: 'text/html',
			body: fixture(new URL(route.request().url()).pathname === '/padmonk-frame'),
		});
	});
	// Stable Xbox routes power Mapping refresh and normal visit re-registration.
	// Delay refresh-hinted pages only, making visible `Refreshing` deterministic.
	await context.route(/^https:\/\/(?:www\.xbox\.com|play\.xbox\.com)\//, async (route) => {
		const url = new URL(route.request().url());
		if (url.searchParams.get('padmonkRefresh') === '1') await sleep(250);
		await route.fulfill({ contentType: 'text/html', body: xboxProductFixture(url.href) });
	});
	// Both existing and refreshed Store covers must load successfully in headed Chromium.
	await context.route('https://store-images.s-microsoft.com/**', async (route) => {
		await route.fulfill({ contentType: 'image/svg+xml', body: posterSvg });
	});

	for (const path of [
		'src/popup/index.html',
		'src/options/index.html',
		'src/whatsnew/index.html',
	]) {
		const page = await context.newPage();
		if (path === 'src/options/index.html') {
			await page.setViewportSize({ width: 900, height: 500 });
		}
		await page.goto(`${extensionPrefix}${path}`);
		await page.locator('#app > *').first().waitFor({ state: 'attached', timeout });
		if (path === 'src/options/index.html') {
			await page.getByRole('button', { name: 'Game mapping' }).click();
			await page.waitForURL('**#/mapping');
			await page.getByRole('button', { name: 'Settings' }).click();
			await page.waitForURL('**#/settings');

			const profileActions = page.getByRole('button', { name: 'Profile actions' });
			await profileActions.waitFor({ state: 'visible', timeout });
			const tabRow = profileActions.locator('xpath=ancestor::ul[1]');
			await profileActions.evaluate((button) => button.scrollIntoView({ block: 'end' }));
			const triggerBox = await profileActions.boundingBox();
			assert(triggerBox, 'profile actions trigger has no visible bounds');
			await profileActions.click();
			const actionsMenu = page.getByRole('group', { name: 'Profile actions' });
			await actionsMenu.waitFor({ state: 'visible', timeout });
			const menuBox = await actionsMenu.boundingBox();
			assert(menuBox, 'profile actions menu has no visible bounds');
			assert(
				menuBox.y >= 0 && menuBox.y + menuBox.height <= (await page.evaluate(() => innerHeight)),
				'profile actions menu is clipped outside the viewport',
			);
			assert(
				menuBox.y < triggerBox.y,
				'profile actions menu did not flip above near viewport edge',
			);
			const rowOverflowedVertically = await tabRow.evaluate(
				(row) => row.scrollHeight > row.clientHeight + 2,
			);
			assert(!rowOverflowedVertically, 'profile tab row became vertically scrollable');
			await page.keyboard.press('Escape');
		}
		await sleep(settleMs);
		await page.close();
	}

	const tester = await context.newPage();
	await tester.goto(fixtureUrl);
	await tester.locator('[data-padmonk="hud"]').waitFor({ state: 'attached', timeout });
	await waitFor(
		() => tester.evaluate(() => window.__padmonkInstalled === true),
		'MAIN-world runtime did not install',
	);

	const frame = tester.frameLocator('#same-origin-frame');
	await frame.locator('[data-padmonk="hud"]').waitFor({ state: 'attached', timeout });
	await waitFor(
		() =>
			tester.evaluate(() =>
				Array.from(document.querySelectorAll('iframe')).every(
					(iframe) => iframe.contentWindow?.__padmonkInstalled === true,
				),
			),
		'same-origin matched iframe did not receive MAIN-world runtime',
	);
	await waitFor(async () => {
		const keys = await worker.evaluate(async () =>
			Object.keys(await chrome.storage.session.get(null)),
		);
		const frames = keys
			.map((key) => /^tab:(\d+):frame:(\d+)$/.exec(key))
			.filter(Boolean)
			.map((match) => ({ tabId: match[1], frameId: match[2] }));
		return (
			frames.some(({ frameId }) => frameId === '0') &&
			frames.some(
				({ tabId, frameId }) =>
					frameId !== '0' && frames.some((top) => top.tabId === tabId && top.frameId === '0'),
			)
		);
	}, 'top and matched iframe did not retain independent tab+frame session records');
	await waitFor(
		() => durableEnabled().then((enabled) => enabled === true),
		'extension did not finish initial durable configuration',
	);

	// Freeze popup realm timers before navigation. Slider input must remain queued;
	// closing this realm, not ordinary 80 ms coalescing, must trigger persistence.
	const popup = await context.newPage();
	await popup.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
	await popup.goto(`${extensionPrefix}src/popup/index.html`);
	const sensitivity = popup.locator('#popup-sensitivity-range');
	await sensitivity.waitFor({ state: 'visible', timeout });
	await popup.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
	await popup.evaluate(() => {
		window.__padmonkSmokeFrozenClock = false;
		setTimeout(() => {
			window.__padmonkSmokeFrozenClock = true;
		}, 0);
	});
	await sleep(120);
	assert(
		(await popup.evaluate(() => window.__padmonkSmokeFrozenClock)) === false,
		'popup fake clock advanced before slider interaction',
	);
	await waitFor(() => sensitivity.isEnabled(), 'popup sensitivity slider did not become enabled');
	const sliderBox = await sensitivity.boundingBox();
	assert(sliderBox, 'could not measure popup sensitivity slider');
	await popup.mouse.move(sliderBox.x + sliderBox.width * 0.2, sliderBox.y + sliderBox.height / 2);
	await popup.mouse.down();
	await popup.mouse.move(sliderBox.x + sliderBox.width * 0.7, sliderBox.y + sliderBox.height / 2, {
		steps: 4,
	});
	const finalDisplayValue = Number(await sensitivity.inputValue());
	assert(Number.isFinite(finalDisplayValue), 'real popup slider input did not produce a value');
	const expectedSensitivity = (finalDisplayValue / 100) * 0.018;
	await sleep(120); // Greater than coalescer delay; frozen popup timer still cannot fire.
	const beforeLifecycleFlush = await worker.evaluate(async () => {
		const stored = await chrome.storage.local.get('profiles');
		return stored.profiles?.profiles?.[0]?.sensitivity;
	});
	assert(
		Math.abs(beforeLifecycleFlush - expectedSensitivity) >= 0.000_001,
		'popup slider persisted through ordinary timer while fake clock was frozen',
	);
	await popup.close(); // pagehide/beforeunload flushes queued slider mutation synchronously.

	// Read from a separate extension document, not worker, after popup realm dies.
	const inspector = await context.newPage();
	await inspector.goto(`${extensionPrefix}src/whatsnew/index.html`);
	await inspector.locator('#app > *').first().waitFor({ state: 'attached', timeout });
	await waitFor(async () => {
		const storedSensitivity = await inspector.evaluate(async () => {
			const stored = await chrome.storage.local.get('profiles');
			return stored.profiles?.profiles?.[0]?.sensitivity;
		});
		return Math.abs(storedSensitivity - expectedSensitivity) < 0.000_001;
	}, 'popup lifecycle flush did not persist final slider value before teardown');
	await inspector.close();

	const fontStack = await tester.evaluate(() => {
		const host = document.querySelector('[data-padmonk="hud"]');
		const target = host?.shadowRoot?.querySelector('.padmonk-ui');
		return target ? getComputedStyle(target).fontFamily : '';
	});
	assert(
		fontStack.includes('Bahnschrift') && fontStack.includes('Segoe UI'),
		`built shadow font fallback stack missing: ${fontStack}`,
	);

	await tester.keyboard.down('Space');
	await waitFor(
		() =>
			tester.evaluate(() =>
				Array.from(navigator.getGamepads()).some((gamepad) =>
					gamepad?.id.startsWith('padmonk Virtual Xbox 360 Controller'),
				),
			),
		'real keyboard input did not connect virtual gamepad',
	);
	await tester.keyboard.up('Space');

	await tester.keyboard.press('F8');
	await waitFor(
		() =>
			tester.evaluate(
				() =>
					!Array.from(navigator.getGamepads()).some((gamepad) =>
						gamepad?.id.startsWith('padmonk '),
					),
			),
		'durable toggle shortcut did not disable virtual gamepad',
	);
	await waitFor(
		() => durableEnabled().then((enabled) => enabled === false),
		'F8 did not persist enabled=false',
	);
	await tester.keyboard.press('Space');
	await sleep(settleMs);
	assert(
		!(await tester.evaluate(() =>
			Array.from(navigator.getGamepads()).some((gamepad) => gamepad?.id.startsWith('padmonk ')),
		)),
		'disabled runtime reconnected virtual gamepad after Space',
	);

	await tester.keyboard.press('F8');
	await waitFor(
		() => durableEnabled().then((enabled) => enabled === true),
		'F8 did not persist enabled=true',
	);
	await waitFor(
		() =>
			tester.evaluate(() =>
				document
					.querySelector('[data-padmonk="hud"]')
					?.shadowRoot?.querySelector('[role="status"]')
					?.classList.contains('border-pad-accent'),
			),
		're-enabled runtime did not apply configured HUD state',
	);
	await sleep(settleMs);
	await tester.keyboard.down('Space');
	await waitFor(
		() =>
			tester.evaluate(() =>
				Array.from(navigator.getGamepads()).some((gamepad) =>
					gamepad?.id.startsWith('padmonk Virtual Xbox 360 Controller'),
				),
			),
		're-enabled runtime did not connect after fresh Space',
	);
	await tester.keyboard.up('Space');
	await sleep(settleMs);

	// Temporary mouse→LStick: configure activation via durable store, verify HUD pill
	// and trusted hold/toggle latching. Pointer-lock mouse routing + lock-loss zeroing
	// are unit-tested (Playwright pointer-lock deltas are flaky); smoke covers reliable
	// keyboard activation, whole-stick keyboard override, RStick centering while active,
	// and profile-switch latch reset.
	const altProfileId = await worker.evaluate(async () => {
		const stored = await chrome.storage.local.get('profiles');
		const profiles = stored.profiles;
		if (!profiles?.profiles?.[0]) throw new Error('no profile for mouse LStick smoke');
		const base = profiles.profiles[0];
		base.mouseLStickInput = 'KeyV';
		base.mouseLStickMode = 'hold';
		const altId = 'smoke-alt-profile';
		profiles.profiles = [
			base,
			{
				...structuredClone(base),
				id: altId,
				name: 'Smoke Alt',
				mouseLStickInput: 'KeyB',
				mouseLStickMode: 'toggle',
			},
		];
		profiles.revision = (profiles.revision ?? 0) + 1;
		await chrome.storage.local.set({ profiles });
		return altId;
	});
	await tester.reload({ waitUntil: 'domcontentloaded' });
	await tester.locator('[data-padmonk="hud"]').waitFor({ state: 'attached', timeout });
	await waitFor(
		() =>
			tester.evaluate(() => {
				const host = document.querySelector('[data-padmonk="hud"]');
				const pill = host?.shadowRoot?.querySelector('[data-padmonk-mouse-lstick]');
				return pill?.getAttribute('data-padmonk-mouse-lstick') === 'inactive';
			}),
		'mouse LStick pill did not appear inactive after bind configure',
	);
	// Connect pad + hold-activate + keyboard LStick override (no pointer lock needed).
	await tester.keyboard.down('Space');
	await waitFor(
		() =>
			tester.evaluate(() =>
				Array.from(navigator.getGamepads()).some((gamepad) =>
					gamepad?.id.startsWith('padmonk Virtual Xbox 360 Controller'),
				),
			),
		'mouse LStick smoke did not reconnect virtual pad',
	);
	await tester.keyboard.up('Space');
	await tester.keyboard.down('KeyV');
	await waitFor(
		() =>
			tester.evaluate(() => {
				const host = document.querySelector('[data-padmonk="hud"]');
				const pill = host?.shadowRoot?.querySelector('[data-padmonk-mouse-lstick]');
				return pill?.getAttribute('data-padmonk-mouse-lstick') === 'active';
			}),
		'hold activation did not mark mouse LStick pill active',
	);
	// While active, RStick stays centered (no mouse) and keyboard LStick wholly owns axes.
	await tester.keyboard.down('KeyW');
	await waitFor(
		() =>
			tester.evaluate(() => {
				const pad = Array.from(navigator.getGamepads()).find((gamepad) =>
					gamepad?.id.startsWith('padmonk Virtual Xbox 360 Controller'),
				);
				if (!pad) return false;
				const [lx, ly, rx, ry] = pad.axes;
				return Math.abs(lx) < 0.05 && ly < -0.9 && Math.abs(rx) < 0.05 && Math.abs(ry) < 0.05;
			}),
		'keyboard LStick override while hold-active did not center RStick / own LY',
	);
	await tester.keyboard.up('KeyW');
	await tester.keyboard.up('KeyV');
	await waitFor(
		() =>
			tester.evaluate(() => {
				const host = document.querySelector('[data-padmonk="hud"]');
				const pill = host?.shadowRoot?.querySelector('[data-padmonk-mouse-lstick]');
				return pill?.getAttribute('data-padmonk-mouse-lstick') === 'inactive';
			}),
		'hold release did not mark mouse LStick pill inactive',
	);

	await worker.evaluate(async () => {
		const stored = await chrome.storage.local.get('profiles');
		const profiles = stored.profiles;
		profiles.profiles[0].mouseLStickMode = 'toggle';
		profiles.revision = (profiles.revision ?? 0) + 1;
		await chrome.storage.local.set({ profiles });
	});
	await tester.reload({ waitUntil: 'domcontentloaded' });
	await tester.locator('[data-padmonk="hud"]').waitFor({ state: 'attached', timeout });
	await waitFor(
		() =>
			tester.evaluate(() => {
				const host = document.querySelector('[data-padmonk="hud"]');
				return (
					host?.shadowRoot
						?.querySelector('[data-padmonk-mouse-lstick]')
						?.getAttribute('data-padmonk-mouse-lstick') === 'inactive'
				);
			}),
		'toggle mode reload did not reset mouse LStick pill',
	);
	await tester.keyboard.press('KeyV');
	await waitFor(
		() =>
			tester.evaluate(() => {
				const host = document.querySelector('[data-padmonk="hud"]');
				return (
					host?.shadowRoot
						?.querySelector('[data-padmonk-mouse-lstick]')
						?.getAttribute('data-padmonk-mouse-lstick') === 'active'
				);
			}),
		'toggle press did not latch mouse LStick pill active',
	);
	// Profile switch must clear Toggle latch even when both profiles have activation.
	// Alt uses KeyB; primary KeyV must not re-activate after switch (proves latch reset
	// and active profile change, not merely a HUD flicker).
	await tester.evaluate((profileId) => {
		window.postMessage({ __padmonk: 'set-active-profile', profileId }, '*');
	}, altProfileId);
	await waitFor(
		() =>
			tester.evaluate(() => {
				const host = document.querySelector('[data-padmonk="hud"]');
				return (
					host?.shadowRoot
						?.querySelector('[data-padmonk-mouse-lstick]')
						?.getAttribute('data-padmonk-mouse-lstick') === 'inactive'
				);
			}),
		'profile switch did not clear mouse LStick toggle latch',
	);
	await sleep(settleMs);
	await tester.keyboard.press('KeyV');
	await sleep(settleMs);
	assert(
		(await tester.evaluate(() => {
			const host = document.querySelector('[data-padmonk="hud"]');
			return (
				host?.shadowRoot
					?.querySelector('[data-padmonk-mouse-lstick]')
					?.getAttribute('data-padmonk-mouse-lstick') === 'inactive'
			);
		})) === true,
		'primary KeyV still activated mouse LStick after switch to alt profile',
	);
	// Alt profile activation (KeyB) still toggles on the new profile.
	await tester.keyboard.press('KeyB');
	await waitFor(
		() =>
			tester.evaluate(() => {
				const host = document.querySelector('[data-padmonk="hud"]');
				return (
					host?.shadowRoot
						?.querySelector('[data-padmonk-mouse-lstick]')
						?.getAttribute('data-padmonk-mouse-lstick') === 'active'
				);
			}),
		'alt profile KeyB did not latch mouse LStick pill after profile switch',
	);
	await tester.keyboard.press('KeyB');
	await waitFor(
		() =>
			tester.evaluate(() => {
				const host = document.querySelector('[data-padmonk="hud"]');
				return (
					host?.shadowRoot
						?.querySelector('[data-padmonk-mouse-lstick]')
						?.getAttribute('data-padmonk-mouse-lstick') === 'inactive'
				);
			}),
		'second alt toggle press did not clear mouse LStick pill',
	);

	// Mapping: seed one canonical row through durable storage, then exercise reset,
	// worker-owned metadata refresh, removal dialog, and normal-page re-registration.
	const mappingSeed = await worker.evaluate(
		async ({
			productId,
			name,
			slug,
			coverUrl,
			longProductId,
			longTitle,
			thirdProductId,
			thirdTitle,
		}) => {
			const stored = await chrome.storage.local.get('profiles');
			const profiles = stored.profiles;
			if (!profiles?.profiles?.[0]) throw new Error('no profile for Mapping smoke');
			const profileId = profiles.profiles[0].id;
			const lastSeen = 1_700_000_000_000;
			profiles.seenGames = {
				...profiles.seenGames,
				[productId]: {
					name,
					slug,
					lastSeen,
					imageUrl: coverUrl,
					imageKind: 'poster',
					surface: 'play-preview',
					locale: 'en-US',
				},
			};
			profiles.seenGames[longProductId] = {
				name: longTitle,
				slug: 'long-title',
				lastSeen: lastSeen - 1,
				surface: 'xbox-play',
				locale: 'en-US',
			};
			profiles.seenGames[thirdProductId] = {
				name: thirdTitle,
				slug: 'bulk-queue-game',
				lastSeen: lastSeen - 2,
				surface: 'xbox-play',
				locale: 'en-US',
			};
			profiles.gameDefaults = { ...profiles.gameDefaults, [productId]: profileId };
			profiles.revision = (profiles.revision ?? 0) + 1;
			await chrome.storage.local.set({ profiles });
			return { profileId, lastSeen };
		},
		{
			productId: mappingProductId,
			name: mappingGameTitle,
			slug: mappingGameSlug,
			coverUrl: mappingExistingCoverUrl,
			longProductId: mappingLongProductId,
			longTitle: mappingLongTitle,
			thirdProductId: mappingThirdProductId,
			thirdTitle: mappingThirdTitle,
		},
	);

	const mapping = await context.newPage();
	await mapping.setViewportSize({ width: 1280, height: 500 });
	await mapping.goto(`${extensionPrefix}src/options/index.html#/mapping`);
	await mapping.getByRole('heading', { name: 'Game → Profile mapping' }).waitFor({
		state: 'visible',
		timeout,
	});
	await mapping
		.getByText(
			'Games are added automatically when you open Xbox Cloud Gaming or launch a game. Standard xbox.com/play and preview play.xbox.com are supported. Refresh gets the latest name and cover.',
		)
		.waitFor({ state: 'visible', timeout });
	const mappingRow = mapping.locator(`[data-mapping-row="${mappingProductId}"]`);
	const mappingLink = mappingRow.getByRole('link', { name: `Open ${mappingGameTitle}` });
	const mappingPlayLink = mappingRow.getByRole('link', { name: `Play ${mappingGameTitle}` });
	await Promise.all([
		mappingLink.waitFor({ state: 'visible', timeout }),
		mappingPlayLink.waitFor({ state: 'visible', timeout }),
	]);
	const optionsContent = mapping.locator('div.max-w-5xl').first();
	const optionsBox = await optionsContent.boundingBox();
	assert(
		optionsBox && optionsBox.width >= 1023 && optionsBox.width <= 1025,
		'Options content was not max-w-5xl',
	);
	const mappingTable = mapping.locator('[data-mapping-table]');
	assert(
		await mappingTable.evaluate((table) => table.scrollWidth <= table.clientWidth),
		'Mapping section horizontal-overflowed at wide viewport',
	);
	await mapping.setViewportSize({ width: 375, height: 500 });
	const narrowTableMetrics = await mappingTable.evaluate((table) => ({
		scrollWidth: table.scrollWidth,
		clientWidth: table.clientWidth,
		tableScrollWidth: table.querySelector('table')?.scrollWidth,
		tableClientWidth: table.querySelector('table')?.clientWidth,
	}));
	assert(
		narrowTableMetrics.scrollWidth <= narrowTableMetrics.clientWidth,
		`Mapping section horizontal-overflowed at narrow viewport: ${JSON.stringify(narrowTableMetrics)}`,
	);
	assert(
		await mapping.evaluate(
			() => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
		),
		'Options document horizontal-overflowed at 375px',
	);
	assert(
		(await mappingPlayLink.textContent())?.trim() === 'Play',
		'Mapping Play control did not expose concise visible label',
	);
	const longTitleLink = mapping.getByRole('link', { name: `Open ${mappingLongTitle}` });
	await longTitleLink.waitFor({ state: 'visible', timeout });
	assert(
		(await longTitleLink.getAttribute('title')) === mappingLongTitle,
		'long Mapping title missing title attribute',
	);
	assert(
		await longTitleLink.evaluate((link) => link.scrollWidth > link.clientWidth),
		'long Mapping title did not ellipsize',
	);
	assert(
		(await mappingLink.getAttribute('href')) === mappingPreviewDetailsUrl,
		'Mapping preview-stored game link did not retain preview details route',
	);
	assert(
		(await mappingPlayLink.getAttribute('href')) === mappingLaunchUrl,
		'Mapping Play link was not canonical launch URL',
	);
	await mappingRow.locator(`img[src="${mappingExistingCoverUrl}"]`).waitFor({
		state: 'visible',
		timeout,
	});
	const resetMapping = mappingRow.getByRole('button', {
		name: `Reset ${mappingGameTitle} to the global default`,
	});
	const refreshMapping = mappingRow.getByRole('button', { name: `Refresh ${mappingGameTitle}` });
	const refreshMorphIcon = refreshMapping.locator('[data-refresh-morph-icon]');
	const iconEndpoints = await refreshMorphIcon.evaluate((icon) => ({
		refresh: [...icon.querySelectorAll('[data-refresh-glyph] path')].map((path) =>
			path.getAttribute('d'),
		),
		circleRadius: icon.querySelector('[data-check-circle]').getAttribute('r'),
		check: icon.querySelector('[data-check-mark]').getAttribute('d'),
	}));
	const removeMapping = mappingRow.getByRole('button', { name: `Remove ${mappingGameTitle}` });
	await Promise.all([
		resetMapping.waitFor({ state: 'visible', timeout }),
		refreshMapping.waitFor({ state: 'visible', timeout }),
		removeMapping.waitFor({ state: 'visible', timeout }),
	]);
	const overrideResetSlot = await mappingRow.locator('[data-reset-slot]').boundingBox();
	const actionsCell = await mappingRow.locator('[data-actions-cell]').boundingBox();
	const actionsSlots = await mappingRow.locator('[data-actions-slots]').boundingBox();
	const actionSlotControls = await mappingRow.locator('[data-actions-slots] > button').count();
	const actionInset =
		actionsCell && actionsSlots
			? actionsCell.x + actionsCell.width - (actionsSlots.x + actionsSlots.width)
			: null;
	assert(
		actionsCell &&
			actionsSlots &&
			actionSlotControls === 2 &&
			actionInset !== null &&
			Math.abs(actionInset - 8) <= 1,
		`Mapping action slots did not retain two controls or intended 8px right inset (controls ${actionSlotControls}, inset ${actionInset}px)`,
	);
	const bulkReset = mapping.getByRole('button', { name: 'Reset all to Global' });
	await bulkReset.click();
	const bulkResetDialog = mapping.getByRole('alertdialog', { name: 'Reset all game mappings?' });
	await bulkResetDialog.waitFor({ state: 'visible', timeout });
	const confirmBulkReset = bulkResetDialog.getByRole('button', { name: 'Reset mappings' });
	await confirmBulkReset.click();
	await waitFor(
		() =>
			worker.evaluate(
				async ({ productId, coverUrl }) => {
					const { profiles } = await chrome.storage.local.get('profiles');
					return (
						Boolean(profiles?.seenGames?.[productId]) &&
						profiles.seenGames[productId]?.imageUrl === coverUrl &&
						Object.keys(profiles?.gameDefaults ?? {}).length === 0
					);
				},
				{ productId: mappingProductId, coverUrl: mappingExistingCoverUrl },
			),
		'Bulk reset did not clear assignments while retaining Mapping rows and covers',
	);
	await resetMapping.waitFor({ state: 'detached', timeout });
	await waitFor(
		() =>
			mapping.evaluate(
				() => document.activeElement === document.querySelector('h1[tabindex="-1"]'),
			),
		'Bulk reset did not restore focus to Mapping heading after its trigger became disabled',
	);
	const globalResetSlot = await mappingRow.locator('[data-reset-slot]').boundingBox();
	assert(
		overrideResetSlot &&
			globalResetSlot &&
			overrideResetSlot.width === globalResetSlot.width &&
			overrideResetSlot.x === globalResetSlot.x,
		'Mapping profile reset slot geometry changed for global assignment',
	);
	const profileSelect = mappingRow.getByRole('combobox', {
		name: `Default profile for ${mappingGameTitle}`,
	});
	await profileSelect.selectOption(mappingSeed.profileId);
	await resetMapping.waitFor({ state: 'visible', timeout });

	await resetMapping.click();
	await waitFor(
		() =>
			worker.evaluate(async (productId) => {
				const { profiles } = await chrome.storage.local.get('profiles');
				return (
					Boolean(profiles?.seenGames?.[productId]) &&
					!Object.hasOwn(profiles.gameDefaults, productId)
				);
			}, mappingProductId),
		'Reset mapping did not clear game default while retaining seen game',
	);
	await mappingLink.waitFor({ state: 'visible', timeout });
	await resetMapping.waitFor({ state: 'detached', timeout });

	const pagesBeforeRefresh = new Set(context.pages());
	let refreshTab = null;
	const captureRefreshTab = (page) => {
		if (!pagesBeforeRefresh.has(page) && refreshTab === null) refreshTab = page;
	};
	context.on('page', captureRefreshTab);
	try {
		await refreshMapping.click();
		await waitFor(
			() => mappingRow.getAttribute('data-refresh-state').then((state) => state === 'refreshing'),
			'Mapping refresh row did not enter transient refreshing state',
		);
		assert(
			(await mappingRow.getAttribute('class'))?.includes('pad-mapping-row-refreshing'),
			'Mapping refreshing row lacked transient visual class',
		);
		assert(
			await refreshMorphIcon.evaluate((icon) => {
				const style = getComputedStyle(icon);
				return (
					icon.getAttribute('data-state') === 'refreshing' &&
					style.animationName.includes('pad-refresh-spin') &&
					style.animationIterationCount.includes('infinite')
				);
			}),
			'Mapping refresh icon did not spin while metadata refresh was active',
		);
		await waitFor(() => refreshTab !== null, 'worker did not create refresh-owned temporary tab');
		await waitFor(
			() => mappingRow.getAttribute('data-refresh-state').then((state) => state === 'updated'),
			'Mapping refresh did not enter success state',
		);
		const successAnnouncement = mappingRow.locator('[data-refresh-status]');
		assert(
			(await successAnnouncement.getAttribute('class'))?.split(/\s+/).includes('sr-only') &&
				(await successAnnouncement.textContent())?.trim() === 'Updated',
			'Mapping refresh success announcement was not sr-only and localized',
		);
		for (const label of ['Updated', 'Up to date']) {
			assert(
				await mapping
					.getByText(label, { exact: true })
					.evaluateAll((nodes) => nodes.every((node) => node.classList.contains('sr-only'))),
				`Mapping refresh result leaked visible ${label} status text`,
			);
		}
		assert(
			await mappingRow.evaluate((element) => getComputedStyle(element).animationName === 'none'),
			'Mapping success still animated the full row instead of its refresh action',
		);
		const morphSamples = await refreshMorphIcon.evaluate((icon) => {
			const refresh = icon.querySelector('[data-refresh-glyph]');
			const check = icon.querySelector('[data-check-glyph]');
			const circle = icon.querySelector('[data-check-circle]');
			const mark = icon.querySelector('[data-check-mark]');
			const animations = icon.getAnimations({ subtree: true });
			const sampleAt = (time) => {
				for (const animation of animations) {
					animation.pause();
					animation.currentTime = time;
				}
				return {
					refreshOpacity: getComputedStyle(refresh).opacity,
					checkOpacity: getComputedStyle(check).opacity,
					circleOffset: getComputedStyle(circle).strokeDashoffset,
					markOffset: getComputedStyle(mark).strokeDashoffset,
					color: getComputedStyle(icon).color,
				};
			};
			return {
				state: icon.getAttribute('data-state'),
				animationNames: animations.map((animation) => animation.animationName),
				animationDurations: animations.map((animation) => animation.effect?.getTiming().duration),
				refreshAtStart: sampleAt(0),
				midMorph: sampleAt(200),
				circleCheck: sampleAt(500),
				heldCircleCheck: sampleAt(5_200),
				returnedRefresh: sampleAt(5_800),
			};
		});
		await mapping.mouse.move(0, 0);
		const returnedIdleColor = await refreshMorphIcon.evaluate(
			(icon) => getComputedStyle(icon).color,
		);
		assert(
			iconEndpoints.refresh.join('|') ===
				'M3 12a9 9 0 0 1 9-9a9.75 9.75 0 0 1 6.74 2.74L21 8|M21 3v5h-5m5 4a9 9 0 0 1-9 9a9.75 9.75 0 0 1-6.74-2.74L3 16|M8 16H3v5' &&
				iconEndpoints.circleRadius === '10' &&
				iconEndpoints.check === 'm9 12l2 2l4-4' &&
				morphSamples.state === 'success' &&
				morphSamples.animationNames.some((name) => name.includes('pad-refresh-glyph-out')) &&
				morphSamples.animationNames.some((name) => name.includes('pad-refresh-circle-draw')) &&
				morphSamples.animationNames.some((name) => name.includes('pad-refresh-check-draw')) &&
				morphSamples.animationDurations.every((duration) => duration === 5_800) &&
				morphSamples.refreshAtStart.refreshOpacity === '1' &&
				morphSamples.refreshAtStart.checkOpacity === '0' &&
				morphSamples.midMorph.refreshOpacity !== morphSamples.refreshAtStart.refreshOpacity &&
				morphSamples.midMorph.checkOpacity !== morphSamples.refreshAtStart.checkOpacity &&
				morphSamples.circleCheck.refreshOpacity === '0' &&
				morphSamples.circleCheck.checkOpacity === '1' &&
				morphSamples.circleCheck.circleOffset === '0px' &&
				morphSamples.circleCheck.markOffset === '0px' &&
				morphSamples.circleCheck.color !== morphSamples.refreshAtStart.color &&
				morphSamples.heldCircleCheck.checkOpacity === '1' &&
				morphSamples.heldCircleCheck.circleOffset === '0px' &&
				morphSamples.returnedRefresh.refreshOpacity === '1' &&
				morphSamples.returnedRefresh.checkOpacity === '0' &&
				returnedIdleColor === morphSamples.refreshAtStart.color,
			'Mapping success icon did not animate exact refresh-cw into exact circle-check and back',
		);

		await mapping.emulateMedia({ reducedMotion: 'reduce' });
		try {
			await sleep(50);
			const reducedMorphSamples = await refreshMorphIcon.evaluate((icon) => {
				const refresh = icon.querySelector('[data-refresh-glyph]');
				const check = icon.querySelector('[data-check-glyph]');
				const circle = icon.querySelector('[data-check-circle]');
				const mark = icon.querySelector('[data-check-mark]');
				const animations = icon.getAnimations({ subtree: true });
				const sampleAt = (time) => {
					for (const animation of animations) {
						animation.pause();
						animation.currentTime = time;
					}
					return {
						refreshOpacity: getComputedStyle(refresh).opacity,
						checkOpacity: getComputedStyle(check).opacity,
						circleOffset: getComputedStyle(circle).strokeDashoffset,
						markOffset: getComputedStyle(mark).strokeDashoffset,
					};
				};
				return {
					animationNames: animations.map((animation) => animation.animationName),
					animationDurations: animations.map((animation) => animation.effect?.getTiming().duration),
					circleCheck: sampleAt(1),
					heldCircleCheck: sampleAt(4_999),
					returnedRefresh: sampleAt(5_000),
				};
			});
			assert(
				reducedMorphSamples.animationNames.some((name) =>
					name.includes('pad-refresh-check-glyph-in-static'),
				) &&
					reducedMorphSamples.animationNames.some((name) =>
						name.includes('pad-refresh-circle-draw-static'),
					) &&
					reducedMorphSamples.animationDurations.every((duration) => duration === 5_000) &&
					reducedMorphSamples.circleCheck.refreshOpacity === '0' &&
					reducedMorphSamples.circleCheck.checkOpacity === '1' &&
					reducedMorphSamples.circleCheck.circleOffset === '0px' &&
					reducedMorphSamples.circleCheck.markOffset === '0px' &&
					reducedMorphSamples.heldCircleCheck.checkOpacity === '1' &&
					reducedMorphSamples.returnedRefresh.refreshOpacity === '1' &&
					reducedMorphSamples.returnedRefresh.checkOpacity === '0',
				'Mapping reduced-motion success did not swap to exact circle-check and back',
			);
		} finally {
			await mapping.emulateMedia({ reducedMotion: 'no-preference' });
		}
		await waitFor(
			() =>
				worker.evaluate(
					async ({ productId, posterUrl, lastSeen }) => {
						const { profiles } = await chrome.storage.local.get('profiles');
						const game = profiles?.seenGames?.[productId];
						return (
							game?.imageUrl === posterUrl &&
							game.imageKind === 'poster' &&
							game.surface === 'play-preview' &&
							game.locale === 'en-US' &&
							game.lastSeen === lastSeen
						);
					},
					{
						productId: mappingProductId,
						posterUrl: mappingFixturePosterUrl,
						lastSeen: mappingSeed.lastSeen,
					},
				),
			'Mapping refresh did not preserve lastSeen and write trusted fixture poster metadata',
		);
		await waitFor(
			() => refreshTab?.isClosed() === true,
			'worker-owned refresh temporary tab did not close',
		);
	} finally {
		context.off('page', captureRefreshTab);
	}

	// Closing an owned refresh tab yields one-shot error feedback while terminal state remains sr-only.
	const pagesBeforeFailedRefresh = new Set(context.pages());
	let failedRefreshTab = null;
	const captureFailedRefreshTab = (page) => {
		if (!pagesBeforeFailedRefresh.has(page) && failedRefreshTab === null) failedRefreshTab = page;
	};
	context.on('page', captureFailedRefreshTab);
	await mapping.emulateMedia({ reducedMotion: 'reduce' });
	try {
		await refreshMapping.click();
		await waitFor(
			() => mappingRow.getAttribute('data-refresh-state').then((state) => state === 'refreshing'),
			'Mapping failed refresh row did not enter refreshing state',
		);
		assert(
			await mappingRow.evaluate((element) => {
				const style = getComputedStyle(element);
				return style.animationName === 'none' && style.boxShadow !== 'none';
			}),
			'Mapping refreshing row did not retain static ring with reduced motion',
		);
		await waitFor(
			() => failedRefreshTab !== null,
			'worker did not create temporary tab for failed Mapping refresh',
		);
		await failedRefreshTab.close();
		await waitFor(
			() => mappingRow.getAttribute('data-refresh-state').then((state) => state === 'failed'),
			'Mapping refresh did not enter failure state after owned tab closed',
		);
		assert(
			(await mappingRow.getAttribute('class'))?.includes('pad-mapping-row-error'),
			'Mapping failed row lacked transient error visual class',
		);
		const failureAnnouncement = mappingRow.locator('[data-refresh-status]');
		assert(
			(await failureAnnouncement.getAttribute('class'))?.split(/\s+/).includes('sr-only') &&
				(await failureAnnouncement.textContent())?.trim() === 'Refresh failed',
			'Mapping refresh failure announcement was not sr-only and localized',
		);
		assert(
			await mappingRow.evaluate((element) => {
				const style = getComputedStyle(element);
				return (
					style.animationName.includes('pad-mapping-row-error-static') &&
					style.animationDuration.includes('3s') &&
					style.animationTimingFunction.includes('steps(1)') &&
					style.animationIterationCount.includes('1') &&
					style.animationFillMode === 'none' &&
					style.boxShadow !== 'none'
				);
			}),
			'Mapping reduced-motion failure lacked static one-shot 3s feedback animation',
		);
		await sleep(3_100);
		assert(
			await mappingRow.evaluate((element) => {
				const style = getComputedStyle(element);
				return style.boxShadow === 'none' && style.backgroundColor === 'rgba(0, 0, 0, 0)';
			}),
			'Mapping reduced-motion failure did not return neutral background and box-shadow after 3s',
		);
	} finally {
		context.off('page', captureFailedRefreshTab);
		await mapping.emulateMedia({ reducedMotion: 'no-preference' });
	}

	// Refresh-all queues product IDs and starts only two worker-owned temp tabs.
	// Cancel after two start: third remains unscheduled, active jobs settle, and UI
	// reports every terminal result without leaving a row stuck refreshing.
	const thirdMappingRow = mapping.locator(`[data-mapping-row="${mappingThirdProductId}"]`);
	const refreshAll = mapping.getByRole('button', { name: 'Refresh all metadata' });
	const cancelRefreshAll = mapping.getByRole('button', { name: 'Cancel' });
	await refreshAll.click();
	await waitFor(
		() =>
			mapping.locator('[data-mapping-row][data-refresh-state="refreshing"]').count().then(Boolean),
		'Mapping bulk refresh did not mark active rows refreshing',
	);
	await waitFor(
		() => context.pages().filter((page) => page.url().includes('padmonkRefresh=1')).length === 2,
		'Refresh-all did not hold exactly two worker-owned temporary tabs before cancellation',
	);
	assert(
		context.pages().filter((page) => page.url().includes('padmonkRefresh=1')).length <= 2,
		'Refresh-all exceeded two concurrent worker-owned temporary tabs',
	);
	await cancelRefreshAll.click();
	try {
		await waitFor(
			() => context.pages().every((page) => !page.url().includes('padmonkRefresh=1')),
			'Refresh-all active temporary tabs did not settle after cancellation',
		);
	} catch (error) {
		const activeUrls = context
			.pages()
			.filter((page) => page.url().includes('padmonkRefresh=1'))
			.map((page) => page.url());
		throw new Error(
			`${error instanceof Error ? error.message : String(error)}: ${activeUrls.join(', ')}`,
		);
	}
	await mapping.getByText('1 cancelled.', { exact: false }).waitFor({ state: 'visible', timeout });
	await waitFor(
		async () =>
			(await mapping.locator('[data-mapping-row]').filter({ hasText: 'Refreshing' }).count()) === 0,
		'Refresh-all left a row in refreshing state after terminal summary',
	);
	assert(
		(await thirdMappingRow.locator('[aria-live="polite"]').textContent())?.trim() === '',
		'Cancelled unscheduled third refresh did not retain its prior row state',
	);

	// A second unchanged individual refresh reaches `current` and restarts its completed morph.
	const pagesBeforeCurrentRefresh = new Set(context.pages());
	let currentRefreshTab = null;
	const captureCurrentRefreshTab = (page) => {
		if (!pagesBeforeCurrentRefresh.has(page) && currentRefreshTab === null)
			currentRefreshTab = page;
	};
	context.on('page', captureCurrentRefreshTab);
	try {
		await refreshMapping.click();
		await waitFor(
			() => refreshMorphIcon.getAttribute('data-state').then((state) => state === 'refreshing'),
			'Mapping repeated refresh did not replace completed success icon with spinner',
		);
		await waitFor(
			() => currentRefreshTab !== null,
			'worker did not create temporary tab for repeated Mapping refresh',
		);
		await waitFor(
			() => mappingRow.getAttribute('data-refresh-state').then((state) => state === 'current'),
			'Mapping repeated unchanged refresh did not enter current state',
		);
		const repeatedMorph = await refreshMorphIcon.evaluate((icon) => {
			const refresh = icon.querySelector('[data-refresh-glyph]');
			const check = icon.querySelector('[data-check-glyph]');
			const circle = icon.querySelector('[data-check-circle]');
			const mark = icon.querySelector('[data-check-mark]');
			const animations = icon.getAnimations({ subtree: true });
			for (const animation of animations) {
				animation.pause();
				animation.currentTime = 500;
			}
			return {
				animationNames: animations.map((animation) => animation.animationName),
				refreshOpacity: getComputedStyle(refresh).opacity,
				checkOpacity: getComputedStyle(check).opacity,
				circleOffset: getComputedStyle(circle).strokeDashoffset,
				markOffset: getComputedStyle(mark).strokeDashoffset,
			};
		});
		assert(
			repeatedMorph.animationNames.some((name) => name.includes('pad-refresh-glyph-out')) &&
				repeatedMorph.animationNames.some((name) => name.includes('pad-refresh-circle-draw')) &&
				repeatedMorph.refreshOpacity === '0' &&
				repeatedMorph.checkOpacity === '1' &&
				repeatedMorph.circleOffset === '0px' &&
				repeatedMorph.markOffset === '0px',
			'Mapping current-state success did not restart exact refresh-to-check animation',
		);
		await waitFor(
			() => currentRefreshTab?.isClosed() === true,
			'worker-owned repeated refresh temporary tab did not close',
		);
	} finally {
		context.off('page', captureCurrentRefreshTab);
	}

	await removeMapping.click();
	const removeDialog = mapping.getByRole('alertdialog', { name: `Remove ${mappingGameTitle}?` });
	await removeDialog.waitFor({ state: 'visible', timeout });
	const cancelRemoval = removeDialog.getByRole('button', { name: 'Cancel' });
	const confirmRemoval = removeDialog.getByRole('button', { name: 'Remove game' });
	await waitFor(
		() => cancelRemoval.evaluate((button) => document.activeElement === button),
		'Remove dialog did not focus safe Cancel action initially',
	);
	await mapping.keyboard.press('Tab');
	await waitFor(
		() => confirmRemoval.evaluate((button) => document.activeElement === button),
		'Remove dialog Tab did not advance to confirm action',
	);
	await mapping.keyboard.press('Tab');
	await waitFor(
		() => cancelRemoval.evaluate((button) => document.activeElement === button),
		'Remove dialog did not trap Tab focus',
	);
	await confirmRemoval.click();
	await mappingLink.waitFor({ state: 'detached', timeout });
	await waitFor(
		() =>
			worker.evaluate(async (productId) => {
				const { profiles } = await chrome.storage.local.get('profiles');
				return (
					!profiles?.seenGames?.[productId] &&
					!Object.hasOwn(profiles?.gameDefaults ?? {}, productId)
				);
			}, mappingProductId),
		'Remove game did not clear seenGames and gameDefaults entries',
	);

	const normalGamePage = await context.newPage();
	await normalGamePage.goto(mappingStableUrl);
	assert(
		!normalGamePage.url().includes('padmonkRefresh'),
		'normal game detail unexpectedly carried refresh hint',
	);
	await normalGamePage.getByRole('heading', { name: mappingGameTitle }).waitFor({
		state: 'visible',
		timeout,
	});
	await waitFor(
		() =>
			worker.evaluate(async (productId) => {
				const { profiles } = await chrome.storage.local.get('profiles');
				return (
					Boolean(profiles?.seenGames?.[productId]) &&
					!Object.hasOwn(profiles.gameDefaults, productId)
				);
			}, mappingProductId),
		'normal stable game page did not re-register game without game default',
	);
	await mappingLink.waitFor({ state: 'visible', timeout });
	await normalGamePage.close();
	await mapping.close();
} catch (error) {
	primaryError = error;
}

const cleanup = [];
try {
	if (context) await context.close();
} catch (error) {
	cleanup.push(error);
}
// Chromium can still own profile files until close resolves. Delete only after it
// has released process resources; concurrent close/remove flakes with ENOTEMPTY.
try {
	rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch (error) {
	cleanup.push(error);
}
await new Promise((resolve) => setImmediate(resolve));

const failures = [];
if (primaryError)
	failures.push(
		new Error(`functional smoke failure: ${primaryError.message}`, { cause: primaryError }),
	);
if (browserErrors.length > 0)
	failures.push(new Error(`browser errors:\n${browserErrors.join('\n')}`));
if (failedRequests.length > 0)
	failures.push(new Error(`failed requests:\n${failedRequests.join('\n')}`));
for (const error of cleanup) failures.push(new Error(`cleanup failure: ${error}`));
if (failures.length > 0) throw new AggregateError(failures, 'extension smoke failed');

process.stdout.write(`extension smoke passed (${extensionId})\n`);
