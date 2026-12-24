interface VaultNameSettingsOwner {
  settings: { vault: string }
  fileHashManager: { clearNoteBases(): void }
  wsSettingChange: boolean
  localStorageManager: { clearSyncTime(): void }
  saveAndReloadServices(): Promise<void>
}

export async function updateVaultName(plugin: VaultNameSettingsOwner, value: string): Promise<void> {
  if (value === plugin.settings.vault) return

  plugin.wsSettingChange = true
  plugin.fileHashManager.clearNoteBases()
  plugin.settings.vault = value
  plugin.localStorageManager.clearSyncTime()
  await plugin.saveAndReloadServices()
}

type Target = { api: string; apiToken: string; vault: string }

export function updateSyncTarget(plugin: VaultNameSettingsOwner & { settings: Target }, next: Partial<Target>) {
  const old = plugin.settings
  const target = { ...old, ...next }
  const api = (value: string) => value.replace(/\/+$/, "")
  const apiChanged = api(old.api) !== api(target.api)
  if (apiChanged || old.apiToken !== target.apiToken || old.vault !== target.vault) {
    plugin.fileHashManager.clearNoteBases()
    plugin.wsSettingChange = true
  }
  Object.assign(old, next)
  plugin.localStorageManager.clearSyncTime()
  return apiChanged
}
