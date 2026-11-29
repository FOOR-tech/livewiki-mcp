/** Package version. Keep in sync with package.json (asserted by tests). */
export const SERVER_VERSION = '1.2.0';

export const SERVER_NAME = 'livewiki-mcp';

/**
 * Static instructions returned by initialize.
 * Must not mention a tenant, workspace name, or anything loaded from the API.
 */
export const SERVER_INSTRUCTIONS =
  'Read-only tools for a single LiveWiki workspace. tools/list describes those tools and does not look up a workspace. tools/call reads pages only after the client presents its own API credential.';
