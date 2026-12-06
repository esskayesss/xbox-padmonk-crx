// Wire-format profile and bundle import/export. Wire migrations never use
// ProfilesState.version: they advance explicit wire envelopes, then decode once.

import { AIM_CONTROLS, type AimSettingKey, aimControlFor } from './aim-settings';
import { isValidMouseLStickInput, normalizeConfig } from './config';
import { normalizeStoreImageUrl } from './game-art';
import {
	hasOnlyKeys,
	isBindings,
	isCombo,
	isFiniteNumber,
	isNonEmptyString,
	isNonEmptyStringMap,
	isRecord,
	isSafeRecordKey,
	isSeenGames,
	isSupportedLocale,
} from './import-validation';
import {
	type Globals,
	type ProfilesState,
	type SeenGame,
	globalCollision,
	normalizeProfilesState,
	profileInputSet,
} from './profiles';
import type { Bindings, Config } from './types';

/** Current marked single-profile format. This is independent of bundle version. */
export const PROFILE_VERSION = 2;
/** Current multi-profile bundle wire version. This is independent of SCHEMA_VERSION. */
export const BUNDLE_VERSION = 2;

const AIM_KEYS: readonly AimSettingKey[] = AIM_CONTROLS.map((control) => control.key);
const REQUIRED_AIM_KEYS: readonly AimSettingKey[] = [
	'sensitivity',
	'smoothing',
	'aimMin',
	'aimCurve',
];
/** Keys always required on marked single-profile exports. */
const REQUIRED_CONFIG_KEYS = [
	'enabled',
	'locale',
	'sensitivity',
	'smoothing',
	'aimMin',
	'aimCurve',
	'invertY',
	'lockPointerOnClick',
	'toggleCombo',
	'helpCombo',
	'bindings',
] as const;
/** Optional keys accepted on historical + current single-profile documents. */
const OPTIONAL_CONFIG_KEYS = [
	'verticalScale',
	'rawMouseInput',
	'showHud',
	'unlockCombo',
	'mouseLStickInput',
	'mouseLStickMode',
] as const;
const CONFIG_KEYS = [...REQUIRED_CONFIG_KEYS, ...OPTIONAL_CONFIG_KEYS] as const;
const LEGACY_CONFIG_KEYS = [...CONFIG_KEYS, 'toggleKey'] as const;
const HISTORICAL_PROFILE_V2_KEYS = [...CONFIG_KEYS, 'version', 'toggleKey'] as const;

function isMouseLStickInputValue(value: unknown): boolean {
	return value === null || (typeof value === 'string' && isValidMouseLStickInput(value));
}

function isMouseLStickModeValue(value: unknown): boolean {
	return value === 'hold' || value === 'toggle';
}

export type ProfileExport = Omit<
	Config,
	'sensitivity' | 'verticalScale' | 'smoothing' | 'aimMin' | 'aimCurve' | 'rawMouseInput'
> & {
	version: number;
	sensitivity: number;
	verticalScale?: number;
	smoothing: number;
	aimMin: number;
	aimCurve: number;
	rawMouseInput?: boolean;
};

export interface BundleProfile {
	id: string;
	name: string;
	bindings: Bindings;
	sensitivity: number;
	verticalScale?: number;
	smoothing: number;
	aimMin: number;
	aimCurve: number;
	invertY: boolean;
	lockPointerOnClick: boolean;
	rawMouseInput?: boolean;
	mouseLStickInput: string | null;
	mouseLStickMode: 'hold' | 'toggle';
}

export interface ProfileBundle {
	version: number;
	kind: 'padmonk-bundle';
	profiles: BundleProfile[];
	globals: Globals;
	globalDefaultProfileId: string;
	gameDefaults: Record<string, string>;
	seenGames: Record<string, SeenGame>;
	appVersion?: string;
}

/** Import errors carry stable codes for UI localization. */
export class BundleImportError extends Error {
	constructor(
		readonly code: 'invalid' | 'newer-version' | 'is-bundle',
		message: string,
	) {
		super(message);
		this.name = 'BundleImportError';
	}
}

function invalidBundle(message = 'Invalid profiles bundle'): never {
	throw new BundleImportError('invalid', message);
}

/** A finite numeric version above `current` is a future document, whatever its shape. */
function isFutureVersion(version: unknown, current: number): boolean {
	return typeof version === 'number' && Number.isFinite(version) && version > current;
}

function newerVersion(): never {
	throw new BundleImportError(
		'newer-version',
		'This profiles bundle needs a newer version of padmonk',
	);
}

function encodeAim(key: AimSettingKey, raw: number): number {
	const control = aimControlFor(key);
	return Number(control.toDisplay(raw).toFixed(control.dp));
}

function decodeAimFields(record: Record<string, unknown>): void {
	for (const key of REQUIRED_AIM_KEYS) {
		const value = record[key];
		if (!isFiniteNumber(value)) invalidBundle(`Invalid ${key}`);
		record[key] = aimControlFor(key).toConfig(value);
	}
	if ('verticalScale' in record) {
		const value = record.verticalScale;
		if (!isFiniteNumber(value)) invalidBundle('Invalid verticalScale');
		record.verticalScale = aimControlFor('verticalScale').toConfig(value);
	}
}

export function configToProfile(config: Config): ProfileExport {
	const profile = { ...config, version: PROFILE_VERSION } as ProfileExport;
	for (const key of AIM_KEYS) profile[key] = encodeAim(key, config[key]);
	return profile;
}

function isFlatConfigFields(value: Record<string, unknown>, requireAll: boolean): boolean {
	if (
		(requireAll && !REQUIRED_CONFIG_KEYS.every((key) => key in value)) ||
		!hasOnlyKeys(value, CONFIG_KEYS)
	) {
		return false;
	}
	return (
		(!('enabled' in value) || typeof value.enabled === 'boolean') &&
		(!('showHud' in value) || typeof value.showHud === 'boolean') &&
		(!('locale' in value) || isSupportedLocale(value.locale)) &&
		(!('sensitivity' in value) || isFiniteNumber(value.sensitivity)) &&
		(!('verticalScale' in value) || isFiniteNumber(value.verticalScale)) &&
		(!('smoothing' in value) || isFiniteNumber(value.smoothing)) &&
		(!('aimMin' in value) || isFiniteNumber(value.aimMin)) &&
		(!('aimCurve' in value) || isFiniteNumber(value.aimCurve)) &&
		(!('invertY' in value) || typeof value.invertY === 'boolean') &&
		(!('lockPointerOnClick' in value) || typeof value.lockPointerOnClick === 'boolean') &&
		(!('rawMouseInput' in value) || typeof value.rawMouseInput === 'boolean') &&
		(!('mouseLStickInput' in value) || isMouseLStickInputValue(value.mouseLStickInput)) &&
		(!('mouseLStickMode' in value) || isMouseLStickModeValue(value.mouseLStickMode)) &&
		(!('toggleCombo' in value) || isCombo(value.toggleCombo)) &&
		(!('helpCombo' in value) || isCombo(value.helpCombo)) &&
		(!('unlockCombo' in value) || isCombo(value.unlockCombo)) &&
		(!('bindings' in value) || isBindings(value.bindings))
	);
}

function isMarkedProfileShape(value: unknown): value is Record<string, unknown> {
	return (
		isRecord(value) &&
		hasOnlyKeys(value, HISTORICAL_PROFILE_V2_KEYS) &&
		(!('toggleKey' in value) || isNonEmptyString(value.toggleKey)) &&
		// Only project keys actually present so optional mouse→LStick fields stay optional.
		isFlatConfigFields(
			Object.fromEntries(CONFIG_KEYS.filter((key) => key in value).map((key) => [key, value[key]])),
			true,
		)
	);
}

function isCurrentProfileExport(value: unknown): value is Record<string, unknown> {
	return isMarkedProfileShape(value) && value.version === PROFILE_VERSION;
}

/** Unversioned legacy config only. Version marker can never be v0 evidence. */
function isLegacyConfigDocument(value: unknown): value is Record<string, unknown> {
	if (!isRecord(value) || 'version' in value || 'kind' in value) return false;
	if (!hasOnlyKeys(value, LEGACY_CONFIG_KEYS) || Object.keys(value).length === 0) return false;
	const { toggleKey: _toggleKey, ...config } = value;
	if (!isFlatConfigFields(config, false)) return false;
	if ('toggleKey' in value && !isNonEmptyString(value.toggleKey)) return false;
	// Legacy files may be partial, but cannot be an inert flag-only object.
	return (
		('bindings' in value && Object.keys(value.bindings as Record<string, unknown>).length > 0) ||
		'sensitivity' in value ||
		'verticalScale' in value ||
		'smoothing' in value ||
		'aimMin' in value ||
		'aimCurve' in value ||
		'toggleCombo' in value ||
		'helpCombo' in value ||
		'unlockCombo' in value ||
		'toggleKey' in value ||
		'locale' in value
	);
}

function decodeCurrentProfile(value: Record<string, unknown>): Record<string, unknown> {
	if (!isCurrentProfileExport(value)) invalidBundle('Invalid current profile export');
	// Some frozen PROFILE_VERSION=2 exports carry obsolete toggleKey. Its old
	// meaning is represented by toggleCombo now, so discard it without widening
	// accepted version markers.
	const { version: _version, toggleKey: _toggleKey, ...config } = value;
	const decoded = { ...config };
	decodeAimFields(decoded);
	return decoded;
}

/** Strict single-profile importer. Current marker must be exact; future rejects. */
export function profileToConfig(raw: unknown): Config {
	if (!isRecord(raw)) invalidBundle('Invalid profile document');
	if (raw.kind === 'padmonk-bundle') {
		throw new BundleImportError('is-bundle', 'This is a profiles bundle — use Import profiles');
	}
	if ('version' in raw) {
		if (raw.version === PROFILE_VERSION) return normalizeConfig(decodeCurrentProfile(raw));
		// Future exports may add fields the current shape check rejects: report the
		// version mismatch, not a generic invalid document.
		if (isFutureVersion(raw.version, PROFILE_VERSION)) newerVersion();
		invalidBundle('Unsupported profile version');
	}
	if (!isLegacyConfigDocument(raw)) invalidBundle('Invalid legacy profile document');
	return normalizeConfig(raw);
}

export function profilesToBundle(state: ProfilesState): ProfileBundle {
	return {
		version: BUNDLE_VERSION,
		kind: 'padmonk-bundle',
		profiles: state.profiles.map((profile) => ({
			id: profile.id,
			name: profile.name,
			bindings: profile.bindings,
			sensitivity: encodeAim('sensitivity', profile.sensitivity),
			verticalScale: encodeAim('verticalScale', profile.verticalScale),
			smoothing: encodeAim('smoothing', profile.smoothing),
			aimMin: encodeAim('aimMin', profile.aimMin),
			aimCurve: encodeAim('aimCurve', profile.aimCurve),
			invertY: profile.invertY,
			lockPointerOnClick: profile.lockPointerOnClick,
			rawMouseInput: profile.rawMouseInput,
			mouseLStickInput: profile.mouseLStickInput,
			mouseLStickMode: profile.mouseLStickMode,
		})),
		globals: state.globals,
		globalDefaultProfileId: state.globalDefaultProfileId,
		gameDefaults: state.gameDefaults,
		seenGames: state.seenGames,
	};
}

function isAimDisplayValue(key: AimSettingKey, value: unknown): boolean {
	if (!isFiniteNumber(value)) return false;
	const control = aimControlFor(key);
	const precision = 10 ** control.dp;
	return value >= control.min && value <= control.max && Number.isInteger(value * precision);
}

function isBundleProfile(value: unknown, strictAim: boolean): value is Record<string, unknown> {
	return (
		isRecord(value) &&
		hasOnlyKeys(value, [
			'id',
			'name',
			'bindings',
			'sensitivity',
			'verticalScale',
			'smoothing',
			'aimMin',
			'aimCurve',
			'invertY',
			'lockPointerOnClick',
			'rawMouseInput',
			'mouseLStickInput',
			'mouseLStickMode',
		]) &&
		isNonEmptyString(value.id) &&
		isNonEmptyString(value.name) &&
		isBindings(value.bindings) &&
		(strictAim
			? REQUIRED_AIM_KEYS.every((key) => isAimDisplayValue(key, value[key])) &&
				(!('verticalScale' in value) || isAimDisplayValue('verticalScale', value.verticalScale))
			: REQUIRED_AIM_KEYS.every((key) => isFiniteNumber(value[key])) &&
				(!('verticalScale' in value) || isFiniteNumber(value.verticalScale))) &&
		typeof value.invertY === 'boolean' &&
		typeof value.lockPointerOnClick === 'boolean' &&
		(!('rawMouseInput' in value) || typeof value.rawMouseInput === 'boolean') &&
		(!('mouseLStickInput' in value) || isMouseLStickInputValue(value.mouseLStickInput)) &&
		(!('mouseLStickMode' in value) || isMouseLStickModeValue(value.mouseLStickMode)) &&
		// Current bundles come from canonical state, where activation never doubles
		// as a binding. v1 collisions are repaired by migrateV1ToV2 instead.
		(!strictAim ||
			typeof value.mouseLStickInput !== 'string' ||
			!Object.hasOwn(value.bindings as Record<string, unknown>, value.mouseLStickInput))
	);
}

function isGlobals(value: unknown): value is Record<string, unknown> {
	return (
		isRecord(value) &&
		hasOnlyKeys(value, [
			'enabled',
			'showHud',
			'locale',
			'toggleCombo',
			'helpCombo',
			'unlockCombo',
		]) &&
		typeof value.enabled === 'boolean' &&
		(!('showHud' in value) || typeof value.showHud === 'boolean') &&
		isSupportedLocale(value.locale) &&
		isCombo(value.toggleCombo) &&
		isCombo(value.helpCombo) &&
		(!('unlockCombo' in value) || isCombo(value.unlockCombo))
	);
}

const BUNDLE_KEYS = [
	'version',
	'kind',
	'profiles',
	'globals',
	'globalDefaultProfileId',
	'gameDefaults',
	'seenGames',
	'appVersion',
] as const;
const V1_SEEN_GAME_KEYS = ['name', 'slug', 'lastSeen', 'imageUrl'] as const;

/** v1 had only title, route slug, timestamp, and optional untrusted cover URL. */
function isV1SeenGames(value: unknown): boolean {
	return (
		isRecord(value) &&
		Object.entries(value).every(([productId, entry]) => {
			return (
				isNonEmptyString(productId) &&
				isSafeRecordKey(productId) &&
				isRecord(entry) &&
				hasOnlyKeys(entry, V1_SEEN_GAME_KEYS) &&
				typeof entry.name === 'string' &&
				typeof entry.slug === 'string' &&
				isFiniteNumber(entry.lastSeen) &&
				(!('imageUrl' in entry) || isNonEmptyString(entry.imageUrl))
			);
		})
	);
}

function hasGlobalShortcutCollisions(
	profiles: readonly Record<string, unknown>[],
	globals: Globals,
): boolean {
	return profiles.some((profile) => {
		const bindings = profile.bindings as Record<string, unknown>;
		const inputs = profileInputSet(bindings, profile.mouseLStickInput);
		return (
			Object.keys(bindings).some((inputId) => globalCollision(globals, inputId, inputs)) ||
			(typeof profile.mouseLStickInput === 'string' &&
				globalCollision(globals, profile.mouseLStickInput, inputs))
		);
	});
}

function isBundle(
	raw: unknown,
	version: number,
	seenGames: (value: unknown) => boolean,
	strictAim: boolean,
	rejectGlobalShortcutCollisions: boolean,
): raw is Record<string, unknown> {
	if (
		!isRecord(raw) ||
		!hasOnlyKeys(raw, BUNDLE_KEYS) ||
		raw.kind !== 'padmonk-bundle' ||
		raw.version !== version ||
		!Array.isArray(raw.profiles) ||
		raw.profiles.length === 0 ||
		!raw.profiles.every((profile) => isBundleProfile(profile, strictAim)) ||
		!isGlobals(raw.globals) ||
		!isNonEmptyString(raw.globalDefaultProfileId) ||
		!isNonEmptyStringMap(raw.gameDefaults) ||
		!seenGames(raw.seenGames) ||
		('appVersion' in raw && typeof raw.appVersion !== 'string')
	) {
		return false;
	}
	const profiles = raw.profiles as Record<string, unknown>[];
	const ids = new Set(profiles.map((profile) => profile.id as string));
	const names = new Set(profiles.map((profile) => profile.name as string));
	if (
		ids.size !== profiles.length ||
		names.size !== profiles.length ||
		!ids.has(raw.globalDefaultProfileId)
	) {
		return false;
	}
	return (
		Object.values(raw.gameDefaults as Record<string, string>).every((id) => ids.has(id)) &&
		(!rejectGlobalShortcutCollisions ||
			!hasGlobalShortcutCollisions(profiles, raw.globals as unknown as Globals))
	);
}

function isV1Bundle(raw: unknown): raw is Record<string, unknown> {
	return isBundle(raw, 1, isV1SeenGames, false, false);
}

function isV2Bundle(raw: unknown): raw is Record<string, unknown> {
	return isBundle(raw, BUNDLE_VERSION, isSeenGames, true, true);
}

export interface ImportWireEnvelope {
	version: number;
	document: Record<string, unknown>;
}

/** Convert structural v0 into v1 WIRE document. No ProfilesState involved. */
export function migrateV0ToV1(raw: Record<string, unknown>): ImportWireEnvelope {
	if (!isLegacyConfigDocument(raw)) invalidBundle('Invalid legacy profile document');
	const config = profileToConfig(raw);
	const id = 'legacy-default';
	return {
		version: 1,
		document: {
			version: 1,
			kind: 'padmonk-bundle',
			profiles: [
				{
					id,
					name: 'Default',
					bindings: config.bindings,
					sensitivity: encodeAim('sensitivity', config.sensitivity),
					verticalScale: encodeAim('verticalScale', config.verticalScale),
					smoothing: encodeAim('smoothing', config.smoothing),
					aimMin: encodeAim('aimMin', config.aimMin),
					aimCurve: encodeAim('aimCurve', config.aimCurve),
					invertY: config.invertY,
					lockPointerOnClick: config.lockPointerOnClick,
					rawMouseInput: config.rawMouseInput,
					mouseLStickInput: config.mouseLStickInput,
					mouseLStickMode: config.mouseLStickMode,
				},
			],
			globals: {
				enabled: config.enabled,
				...(config.showHud ? {} : { showHud: false }),
				locale: config.locale,
				toggleCombo: config.toggleCombo,
				helpCombo: config.helpCombo,
				...(config.unlockCombo ? { unlockCombo: config.unlockCombo } : {}),
			},
			globalDefaultProfileId: id,
			gameDefaults: {},
			seenGames: {},
		},
	};
}

/** Validate v1, then canonicalize legacy fields before advancing its wire marker. */
export function migrateV1ToV2(raw: Record<string, unknown>): ImportWireEnvelope {
	if (!isV1Bundle(raw)) invalidBundle('Invalid v1 profiles bundle');
	const { version: _version, ...document } = raw;
	const globals = raw.globals as Globals;
	const profiles = (raw.profiles as Record<string, unknown>[]).map((profile) => {
		const rawBindings = profile.bindings as Record<string, unknown>;
		const inputs = profileInputSet(rawBindings, profile.mouseLStickInput);
		const bindings = Object.fromEntries(
			Object.entries(rawBindings).filter(([inputId]) => !globalCollision(globals, inputId, inputs)),
		);
		const { mouseLStickInput, ...profileFields } = profile;
		const migrated: Record<string, unknown> = { ...profileFields, bindings };
		if ('mouseLStickInput' in profile) {
			migrated.mouseLStickInput =
				typeof mouseLStickInput === 'string' &&
				(globalCollision(globals, mouseLStickInput, inputs) ||
					Object.hasOwn(bindings, mouseLStickInput))
					? null
					: mouseLStickInput;
		}
		for (const key of AIM_KEYS) {
			if (key in profile) {
				migrated[key] = encodeAim(key, aimControlFor(key).toConfig(profile[key] as number));
			}
		}
		return migrated;
	});
	const seenGames = Object.fromEntries(
		Object.entries(raw.seenGames as Record<string, Record<string, unknown>>).map(
			([productId, game]) => {
				const { imageUrl, ...fields } = game;
				const canonicalImageUrl =
					typeof imageUrl === 'string' ? normalizeStoreImageUrl(imageUrl) : null;
				return [productId, canonicalImageUrl ? { ...fields, imageUrl: canonicalImageUrl } : fields];
			},
		),
	);
	return { version: 2, document: { ...document, version: 2, profiles, seenGames } };
}

type ImportMigration = (document: Record<string, unknown>) => ImportWireEnvelope;
const IMPORT_MIGRATIONS: Readonly<Record<number, ImportMigration>> = {
	0: migrateV0ToV1,
	1: migrateV1ToV2,
};

function detectImportDocument(raw: unknown): ImportWireEnvelope {
	if (!isRecord(raw)) invalidBundle();
	if ('kind' in raw) {
		if (raw.kind !== 'padmonk-bundle' || !Number.isInteger(raw.version)) {
			invalidBundle('Invalid profiles bundle version');
		}
		if ((raw.version as number) > BUNDLE_VERSION) newerVersion();
		if (raw.version !== 1 && raw.version !== BUNDLE_VERSION) {
			invalidBundle('Unsupported profiles bundle version');
		}
		return { version: raw.version as number, document: raw };
	}
	if ('version' in raw) {
		if (raw.version === PROFILE_VERSION) return { version: 0, document: decodeCurrentProfile(raw) };
		if (isFutureVersion(raw.version, PROFILE_VERSION)) newerVersion();
		invalidBundle('Unsupported profile version');
	}
	if (isLegacyConfigDocument(raw)) return { version: 0, document: raw };
	invalidBundle();
}

function decodeV2Bundle(raw: Record<string, unknown>): ProfilesState {
	if (!isV2Bundle(raw)) invalidBundle();
	const globals = raw.globals as unknown as Globals;
	const profiles = (raw.profiles as Record<string, unknown>[]).map((profile) => {
		const decoded = { ...profile };
		decodeAimFields(decoded);
		return decoded;
	});
	return normalizeProfilesState({
		profiles,
		globals,
		globalDefaultProfileId: raw.globalDefaultProfileId,
		gameDefaults: raw.gameDefaults,
		seenGames: raw.seenGames,
	});
}

/** Detect, advance full wire migration chain, then decode exactly once. */
export function bundleFromImport(raw: unknown): ProfilesState {
	let envelope = detectImportDocument(raw);
	while (envelope.version < BUNDLE_VERSION) {
		const migrate = IMPORT_MIGRATIONS[envelope.version];
		if (!migrate) invalidBundle(`No migration exists for profiles bundle v${envelope.version}`);
		const next = migrate(envelope.document);
		if (!Number.isInteger(next.version) || next.version !== envelope.version + 1) {
			invalidBundle('Profiles bundle migration did not advance exactly once');
		}
		envelope = next;
	}
	if (envelope.version > BUNDLE_VERSION) newerVersion();
	return decodeV2Bundle(envelope.document);
}
