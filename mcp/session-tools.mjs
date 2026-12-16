// Called by the authenticated local control surface for one MCP connection.
export function createSessionToolState({ computerUseEnabled = true, browserEnabled = true, defaultEnabled = 'on' } = {}) {
  let overrides = {};
  const defaultOn = defaultEnabled !== 'off';
  return {
    view(binding = {}) {
      return {
        computerUse: computerUseEnabled && (overrides.computerUse ?? binding.computerUse ?? defaultOn) !== false,
        browser: browserEnabled && (overrides.browser ?? binding.browser ?? defaultOn) !== false,
      };
    },
    set(patch) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch) ||
          Object.entries(patch).some(([key, value]) =>
            !['computerUse', 'browser'].includes(key) || (value !== null && typeof value !== 'boolean'))) {
        throw new TypeError('INVALID_ARGUMENTS: session component overrides must be boolean or null.');
      }
      overrides = { ...overrides, ...patch };
    },
  };
}
