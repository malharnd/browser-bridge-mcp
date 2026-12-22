/**
 * The `X-Bridge-Profile` header: the Chrome profile an MCP session is bound
 * to, sent with every request to the profiles helper.
 *
 * Profile names are the user's own (`Café 'Ops'`), and an HTTP header value
 * must be ASCII: Node refuses to send anything else. So the name travels
 * percent-encoded and is decoded exactly once, here, on the bridge side.
 */

export const PROFILE_HEADER = 'X-Bridge-Profile';

export function encodeProfileHeader(name: string): string {
	return encodeURIComponent(name);
}

/** The profile name, or undefined for a missing, blank or malformed header (never a guess). */
export function decodeProfileHeader(raw: string | undefined): string | undefined {
	if (raw === undefined || !raw.trim()) return undefined;
	let name: string;
	try {
		name = decodeURIComponent(raw.trim());
	} catch {
		return undefined;
	}
	return name.trim() ? name : undefined;
}
