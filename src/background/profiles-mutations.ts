import {
	hasOnlyKeys,
	isAction,
	isBindings,
	isCombo,
	isFiniteNumber,
	isNonEmptyString,
	isRecord,
	isSupportedLocale,
} from '../core/import-validation';
import {
	applyProfilesMutation,
	isCanonicalProfilesState,
	type Globals,
	type Profile,
	type ProfilePatch,
	type ProfilesMutationCommand,
	type ProfilesState,
	type SeenGameObservation,
	type BindingDelta,
} from '../core/profiles';
import { initializeProfilesState, writeProfilesState } from '../shared/profiles-storage';
import type { ProfilesMutationResponse } from '../shared/profiles-worker-protocol';

export interface ProfilesMutationStorage {
	read(): Promise<ProfilesState>;
	write(state: ProfilesState): Promise<void>;
}

const PROFILE_PATCH_KEYS = [
	'name',
	'bindings',
	'sensitivity',
	'smoothing',
	'aimMin',
	'aimCurve',
	'invertY',
	'lockPointerOnClick',
	'mouseLStickInput',
	'mouseLStickMode',
] as const;
const GLOBAL_PATCH_KEYS = ['enabled', 'locale', 'toggleCombo', 'helpCombo'] as const;
const PROFILE_KEYS = [
	'id',
	'name',
	'bindings',
	'sensitivity',
	'smoothing',
	'aimMin',
	'aimCurve',
	'invertY',
	'lockPointerOnClick',
	'mouseLStickInput',
	'mouseLStickMode',
	'createdAt',
	'updatedAt',
] as const;

function isMouseLStickInputValue(value: unknown): boolean {
	return (
		value === null ||
		(typeof value === 'string' &&
			value.length > 0 &&
			!value.startsWith('Wheel') &&
			!(value.startsWith('Mouse') && !/^Mouse[0-4]$/.test(value)))
	);
}
const SEEN_GAME_OBSERVATION_KEYS = ['name', 'slug', 'imageUrl', 'touchLastSeen'] as const;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function invalidCommand(): never {
	throw new Error('Invalid profiles mutation command');
}

function isProfilePatch(value: unknown, allowEmpty = false): value is ProfilePatch {
	if (
		!isRecord(value) ||
		(!allowEmpty && Object.keys(value).length === 0) ||
		!hasOnlyKeys(value, PROFILE_PATCH_KEYS)
	) {
		return false;
	}
	return (
		(!('name' in value) || typeof value.name === 'string') &&
		(!('bindings' in value) || isBindings(value.bindings)) &&
		(!('sensitivity' in value) || isFiniteNumber(value.sensitivity)) &&
		(!('smoothing' in value) || isFiniteNumber(value.smoothing)) &&
		(!('aimMin' in value) || isFiniteNumber(value.aimMin)) &&
		(!('aimCurve' in value) || isFiniteNumber(value.aimCurve)) &&
		(!('invertY' in value) || typeof value.invertY === 'boolean') &&
		(!('lockPointerOnClick' in value) || typeof value.lockPointerOnClick === 'boolean') &&
		(!('mouseLStickInput' in value) || isMouseLStickInputValue(value.mouseLStickInput)) &&
		(!('mouseLStickMode' in value) ||
			value.mouseLStickMode === 'hold' ||
			value.mouseLStickMode === 'toggle')
	);
}

function isBindingDelta(value: unknown, allowEmpty = false): value is BindingDelta {
	return (
		isRecord(value) &&
		(allowEmpty || Object.keys(value).length > 0) &&
		Object.entries(value).every(
			([inputId, action]) => isNonEmptyString(inputId) && (action === null || isAction(action)),
		)
	);
}

function isGlobalsPatch(value: unknown): value is Partial<Globals> {
	if (
		!isRecord(value) ||
		Object.keys(value).length === 0 ||
		!hasOnlyKeys(value, GLOBAL_PATCH_KEYS)
	) {
		return false;
	}
	return (
		(!('enabled' in value) || typeof value.enabled === 'boolean') &&
		(!('locale' in value) || isSupportedLocale(value.locale)) &&
		(!('toggleCombo' in value) || isCombo(value.toggleCombo)) &&
		(!('helpCombo' in value) || isCombo(value.helpCombo))
	);
}

function isProfile(value: unknown): value is Profile {
	return (
		isRecord(value) &&
		hasOnlyKeys(value, PROFILE_KEYS) &&
		isNonEmptyString(value.id) &&
		isNonEmptyString(value.name) &&
		isBindings(value.bindings) &&
		isFiniteNumber(value.sensitivity) &&
		isFiniteNumber(value.smoothing) &&
		isFiniteNumber(value.aimMin) &&
		isFiniteNumber(value.aimCurve) &&
		typeof value.invertY === 'boolean' &&
		typeof value.lockPointerOnClick === 'boolean' &&
		isMouseLStickInputValue(value.mouseLStickInput) &&
		(value.mouseLStickMode === 'hold' || value.mouseLStickMode === 'toggle') &&
		isFiniteNumber(value.createdAt) &&
		isFiniteNumber(value.updatedAt)
	);
}

function isSeenGameObservation(value: unknown): value is SeenGameObservation {
	return (
		isRecord(value) &&
		hasOnlyKeys(value, SEEN_GAME_OBSERVATION_KEYS) &&
		typeof value.touchLastSeen === 'boolean' &&
		(!('name' in value) || typeof value.name === 'string') &&
		(!('slug' in value) || typeof value.slug === 'string') &&
		(!('imageUrl' in value) || typeof value.imageUrl === 'string')
	);
}

function hasProfile(state: ProfilesState, profileId: string): boolean {
	return state.profiles.some((profile) => profile.id === profileId);
}

/**
 * Parse untrusted runtime payload after reading current authority. Referenced
 * profile IDs must exist in that fresh state; malformed or whole-state commands
 * never reach writeProfilesState.
 */
function parseCommand(raw: unknown, current: ProfilesState): ProfilesMutationCommand {
	if (!isRecord(raw) || typeof raw.type !== 'string') invalidCommand();

	switch (raw.type) {
		case 'add-profile':
			if (
				!hasOnlyKeys(raw, ['type', 'profile']) ||
				!isProfile(raw.profile) ||
				hasProfile(current, raw.profile.id)
			)
				invalidCommand();
			return { type: 'add-profile', profile: raw.profile };
		case 'update-profile':
			if (
				!hasOnlyKeys(raw, ['type', 'id', 'patch']) ||
				!isNonEmptyString(raw.id) ||
				!hasProfile(current, raw.id) ||
				!isProfilePatch(raw.patch)
			)
				invalidCommand();
			return { type: 'update-profile', id: raw.id, patch: raw.patch };
		case 'update-profile-bindings':
			if (
				!hasOnlyKeys(raw, ['type', 'id', 'delta']) ||
				!isNonEmptyString(raw.id) ||
				!hasProfile(current, raw.id) ||
				!isBindingDelta(raw.delta)
			)
				invalidCommand();
			return { type: 'update-profile-bindings', id: raw.id, delta: raw.delta };
		case 'save-profile':
			if (
				!hasOnlyKeys(raw, ['type', 'id', 'patch', 'delta']) ||
				!isNonEmptyString(raw.id) ||
				!hasProfile(current, raw.id) ||
				!isProfilePatch(raw.patch, true) ||
				!isBindingDelta(raw.delta, true) ||
				(Object.keys(raw.patch).length === 0 && Object.keys(raw.delta).length === 0)
			)
				invalidCommand();
			return { type: 'save-profile', id: raw.id, patch: raw.patch, delta: raw.delta };
		case 'rename-profile':
			if (
				!hasOnlyKeys(raw, ['type', 'id', 'name']) ||
				!isNonEmptyString(raw.id) ||
				!hasProfile(current, raw.id) ||
				typeof raw.name !== 'string'
			)
				invalidCommand();
			return { type: 'rename-profile', id: raw.id, name: raw.name };
		case 'duplicate-profile':
		case 'delete-profile':
			if (
				!hasOnlyKeys(raw, ['type', 'id']) ||
				!isNonEmptyString(raw.id) ||
				!hasProfile(current, raw.id)
			)
				invalidCommand();
			return { type: raw.type, id: raw.id };
		case 'update-globals':
			if (!hasOnlyKeys(raw, ['type', 'patch']) || !isGlobalsPatch(raw.patch)) invalidCommand();
			return { type: 'update-globals', patch: raw.patch };
		case 'set-global-default':
			if (
				!hasOnlyKeys(raw, ['type', 'profileId']) ||
				!isNonEmptyString(raw.profileId) ||
				!hasProfile(current, raw.profileId)
			)
				invalidCommand();
			return { type: 'set-global-default', profileId: raw.profileId };
		case 'set-game-default':
			if (
				!hasOnlyKeys(raw, ['type', 'productId', 'profileId']) ||
				!isNonEmptyString(raw.productId) ||
				!isNonEmptyString(raw.profileId) ||
				!hasProfile(current, raw.profileId)
			)
				invalidCommand();
			return { type: 'set-game-default', productId: raw.productId, profileId: raw.profileId };
		case 'clear-game-default':
			if (!hasOnlyKeys(raw, ['type', 'productId']) || !isNonEmptyString(raw.productId)) {
				invalidCommand();
			}
			return { type: 'clear-game-default', productId: raw.productId };
		case 'observe-seen-game':
			if (
				!hasOnlyKeys(raw, ['type', 'productId', 'observation']) ||
				!isNonEmptyString(raw.productId) ||
				!isSeenGameObservation(raw.observation)
			)
				invalidCommand();
			return {
				type: 'observe-seen-game',
				productId: raw.productId,
				observation: raw.observation,
			};
		default:
			invalidCommand();
	}
}

/**
 * Service-worker durable mutation boundary. Each narrow command reads current
 * local authority, validates runtime input against it, then persists before next
 * command. A rejected operation never wedges tail: following commands still run.
 */
export class ProfilesMutationOwner {
	private tail: Promise<void> = Promise.resolve();

	constructor(
		private readonly storage: ProfilesMutationStorage = {
			read: initializeProfilesState,
			write: writeProfilesState,
		},
	) {}

	/** Queue every authority operation, recovering tail after rejected work. */
	private enqueue<T>(operation: () => Promise<T>): Promise<T> {
		const queued = this.tail.then(operation);
		this.tail = queued.then(
			() => undefined,
			() => undefined,
		);
		return queued;
	}

	/**
	 * Read durable authority behind mutations/imports and worker-only
	 * initialization. This is the only route allowed to repair/recover/migrate/seed.
	 */
	readAuthority(): Promise<ProfilesState> {
		return this.enqueue(() => this.storage.read());
	}

	mutate(rawCommand: unknown): Promise<ProfilesMutationResponse> {
		return this.enqueue(async () => {
			const current = await this.storage.read();
			const command = parseCommand(rawCommand, current);
			const next = {
				...applyProfilesMutation(current, command),
				revision: current.revision + 1,
			};
			await this.storage.write(next);
			return next;
		}).then(
			() => ({ ok: true }),
			(error: unknown) => ({ ok: false, error: errorMessage(error) }),
		);
	}

	/**
	 * Dedicated import path, intentionally separate from narrow mutations. It is
	 * serialized on same tail, validates canonical state before write, and never
	 * exposes a generic replace-state runtime command.
	 */
	importValidated(rawState: unknown): Promise<ProfilesMutationResponse> {
		return this.enqueue(async () => {
			if (!isCanonicalProfilesState(rawState)) throw new Error('Invalid imported profiles state');
			const current = await this.storage.read();
			// Bundle revisions are transport data, never cross-device ordering authority.
			await this.storage.write({ ...rawState, revision: current.revision + 1 });
		}).then(
			() => ({ ok: true }),
			(error: unknown) => ({ ok: false, error: errorMessage(error) }),
		);
	}
}
