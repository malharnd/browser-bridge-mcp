const UNBOUND = 'This helper serves only MCP sessions bound to a Chrome profile.';

/**
 * Which Chrome profile each MCP session (`X-Bridge-Client` id) works in. A
 * session binds to the profile its first request names (`X-Bridge-Profile`)
 * and keeps it until it releases: it can never switch to another profile.
 */
export class ProfileBindings {
	private readonly bound = new Map<string, string>();

	/** Bind `clientId` to `profile`, or say why not: a request with no client or no profile, or another profile than the bound one. */
	bind(clientId: string | undefined, profile: string | undefined): { ok: true; profile: string } | { ok: false; error: string } {
		if (!clientId || !profile) return { ok: false, error: UNBOUND };
		const current = this.bound.get(clientId);
		if (current !== undefined && current !== profile) {
			return { ok: false, error: `This session is bound to the Chrome profile '${current}' and cannot use '${profile}'. Restart the session to work in another profile.` };
		}
		this.bound.set(clientId, profile);
		return { ok: true, profile };
	}

	profileOf(clientId: string): string | undefined {
		return this.bound.get(clientId);
	}

	/** The session is gone (`/client/release`). */
	release(clientId: string): void {
		this.bound.delete(clientId);
	}
}
