import { runtimeConfig } from '../config.mjs';

export function codexProviderConfig(provider) {
  const providers = runtimeConfig.codex?.providers;
  return providers && Object.hasOwn(providers, provider) ? providers[provider] : undefined;
}

export function codexWebSearchMode(provider) {
  return codexProviderConfig(provider)?.disableWebSearch === true ? 'disabled' : 'live';
}
