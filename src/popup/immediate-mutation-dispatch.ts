import type { ProfilesMutationCommand } from '../core/profiles';
import type { ProfilesMutationResponse } from '../shared/profiles-mutation-client';

/** Start every popup mutation now; worker, not popup lifetime, serializes writes. */
export function dispatchImmediately(
	send: (command: ProfilesMutationCommand) => Promise<ProfilesMutationResponse>,
	command: ProfilesMutationCommand,
	settle: (response: ProfilesMutationResponse) => void,
): void {
	void send(command).then(
		(response) => settle(response),
		(error: unknown) =>
			settle({ ok: false, error: error instanceof Error ? error.message : String(error) }),
	);
}
