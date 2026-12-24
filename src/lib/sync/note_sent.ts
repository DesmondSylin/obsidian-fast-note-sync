import type FastSync from "../../main";

const key = "fns-noteSentHashes";
export type SentNote = { hash: string };

// Object identity distinguishes a repeated hash sent after a batch snapshot.
export class SentNotes {
  private paths = new Map<string, SentNote[]>();

  load(plugin: FastSync) {
    const raw: unknown = plugin.app.loadLocalStorage(key);
    this.paths.clear();
    if (typeof raw !== "string") return;
    try {
      for (const [path, hashes] of Object.entries(JSON.parse(raw) as Record<string, unknown>)) {
        if (Array.isArray(hashes) && hashes.every(h => typeof h === "string")) {
          this.paths.set(path, hashes.slice(-20).map(hash => ({ hash })));
        }
      }
    } catch { this.paths.clear(); }
  }

  private save(plugin: FastSync) {
    const entries = Array.from(this.paths, ([path, list]) => [path, list.map(item => item.hash)]);
    plugin.app.saveLocalStorage(key, JSON.stringify(Object.fromEntries(entries)));
  }

  hashes(path: string) { return this.paths.get(path)?.map(item => item.hash) ?? []; }
  last(path: string) { return this.paths.get(path)?.at(-1); }

  add(plugin: FastSync, path: string, hash: string) {
    const items = this.paths.get(path) ?? [];
    this.paths.set(path, [...items.slice(-19), { hash }]);
    this.save(plugin);
  }

  confirm(plugin: FastSync, path: string, through: SentNote | string | undefined) {
    const items = this.paths.get(path);
    if (!items || !through) return;
    const index = items.findIndex(item => typeof through === "string" ? item.hash === through : item === through);
    if (index < 0) return;
    items.splice(0, index + 1);
    if (!items.length) this.paths.delete(path);
    this.save(plugin);
  }

  remove(plugin: FastSync, path: string, moveTo?: string) {
    plugin.syncState.noteRound?.listed.delete(path);
    if (moveTo) plugin.syncState.noteRound?.listed.delete(moveTo);
    const items = this.paths.get(path);
    if (!items) return;
    this.paths.delete(path);
    if (moveTo) this.paths.set(moveTo, items);
    this.save(plugin);
  }

  clear(plugin: FastSync) {
    this.paths.clear();
    plugin.syncState.noteRound?.listed.clear();
    this.save(plugin);
  }
}
