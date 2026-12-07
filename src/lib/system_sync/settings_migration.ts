export function migrateSystemSettings<T extends object>(settings: T): T & { pdfSyncEnabled?: boolean } {
    const result = { ...settings } as T & { configSyncEnabled?: boolean; pdfSyncEnabled?: boolean; configExclude?: unknown; configExcludeWhitelist?: unknown };
    if (Object.prototype.hasOwnProperty.call(result, "configSyncEnabled")) {
        result.pdfSyncEnabled = result.configSyncEnabled === true && result.pdfSyncEnabled === true;
        delete result.configSyncEnabled;
    }
    delete result.configExclude;
    delete result.configExcludeWhitelist;
    return result;
}
