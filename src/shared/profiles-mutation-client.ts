import type { ProfilesMutationCommand, ProfilesState } from '../core/profiles';
import {
	isProfilesMutationResponse,
	isProfilesReadResponse,
	profilesImportRequest,
	profilesMutationRequest,
	profilesReadRequest,
	type ProfilesMutationResponse,
} from './profiles-worker-protocol';

export type { ProfilesMutationResponse } from './profiles-worker-protocol';

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function sendProfilesMessage(message: unknown): Promise<ProfilesMutationResponse> {
	try {
		const response: unknown = await chrome.runtime.sendMessage(message);
		return isProfilesMutationResponse(response)
			? response
			: { ok: false, error: 'Invalid profiles mutation response' };
	} catch (error) {
		return { ok: false, error: errorMessage(error) };
	}
}

/** Read worker-owned durable authority after its mutation/import/init queue. */
export async function readProfilesAuthority(): Promise<ProfilesState> {
	try {
		const response: unknown = await chrome.runtime.sendMessage(profilesReadRequest());
		if (!isProfilesReadResponse(response)) throw new Error('Invalid profiles read response');
		if (!response.ok) throw new Error(response.error);
		return response.state;
	} catch (error) {
		throw new Error(errorMessage(error));
	}
}

/** Send one narrow durable profiles mutation to its service-worker owner. */
export function mutateProfiles(
	command: ProfilesMutationCommand,
): Promise<ProfilesMutationResponse> {
	return sendProfilesMessage(profilesMutationRequest(command));
}

/** Replace full state only through worker's validated Options-only import route. */
export function importProfiles(state: ProfilesState): Promise<ProfilesMutationResponse> {
	return sendProfilesMessage(profilesImportRequest(state));
}

/** ACK carries no snapshot: reread committed worker authority before settling UI. */
export async function mutateProfilesAndReread(
	command: ProfilesMutationCommand,
	reread: () => Promise<ProfilesState | null>,
): Promise<{ response: ProfilesMutationResponse; authority: ProfilesState | null }> {
	const response = await mutateProfiles(command);
	return { response, authority: await reread() };
}
