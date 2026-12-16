// Drop AI — per-host MCP tool registry.
// Copyright by Dork Industry.
//
// Each plugin registers the MCP tools its host app exposes under its hostId
// (the wire identity from plugin.json). The MCP server consults the registry
// at boot after loading every discovered plugin.

/**
 * Create an isolated tool registry mapping host ids to their MCP tools.
 *
 * @returns {{
 *   register: (hostId: string, toolsArray: object[]) => number,
 *   getTools: (hostId: string) => object[],
 *   allHostIds: () => string[]
 * }}
 */
export function createToolRegistry() {
  /** @type {Map<string, object[]>} */
  const byHost = new Map();

  return {
    /**
     * Register (or replace) the tool list for a host id.
     *
     * @param {string} hostId Wire identity of the host app (e.g. 'premiere').
     * @param {object[]} toolsArray MCP tool definitions for the host.
     * @returns {number} Number of tools registered.
     * @throws {TypeError} When hostId is not a non-empty string or
     *   toolsArray is not an array.
     */
    register(hostId, toolsArray) {
      if (typeof hostId !== 'string' || hostId.length === 0) {
        throw new TypeError('hostId must be a non-empty string');
      }
      if (!Array.isArray(toolsArray)) {
        throw new TypeError('toolsArray must be an array');
      }
      byHost.set(hostId, [...toolsArray]);
      return toolsArray.length;
    },

    /**
     * Get the tools registered for a host id. Unknown host ids yield an
     * empty array (never undefined) so callers can iterate unconditionally.
     *
     * @param {string} hostId Wire identity of the host app.
     * @returns {object[]} A copy of the registered tool list.
     */
    getTools(hostId) {
      const tools = byHost.get(hostId);
      return tools ? [...tools] : [];
    },

    /**
     * @returns {string[]} Every registered host id, in registration order.
     */
    allHostIds() {
      return [...byHost.keys()];
    },
  };
}
