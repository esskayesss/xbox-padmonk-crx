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
		if (url === bahnschriftCdn) return;
		failedRequests.push(`${url} (${request.failure()?.errorText ?? 'unknown failure'})`);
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
