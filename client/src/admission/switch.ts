/**
 * The one client switch for the Slice C guest flow (owner-approved
 * 2026-09-22). Off, the live path is direct join exactly as at `83322af`;
 * Slice D turns the whole guest flow on in this one line, the same pattern as
 * the server's `RequireHostToken`.
 */
export const GUEST_FLOW_ENABLED = true;
