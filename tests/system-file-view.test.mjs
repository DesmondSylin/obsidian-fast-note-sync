// Navigation, list rows, item panel, history and focus of the system sync page.
import assert from "node:assert/strict";
import { decode, dialog, fakeServer, loadView, memoryVault, mount, resetGlobals, settle } from "./helpers/system-view-harness.mjs";
import { act } from "react-test-renderer";

const lib = await loadView();

/** dataview differs in data only, calendar is local-only, templater is remote-only; themes are identical. */
async function scenario(options = {}) {
    const vault = memoryVault({
        ".obsidian/plugins/dataview/main.js": "program",
        ".obsidian/plugins/dataview/manifest.json": '{"id":"dataview"}',
        ".obsidian/plugins/dataview/data.json": ["local data", Date.parse("2026-12-05T06:41:00")],
        ".obsidian/plugins/calendar/main.js": ["calendar", Date.parse("2026-12-03T18:12:00")],
        ".obsidian/themes/Foo/theme.css": "same",
        ".obsidian/snippets/headings.css": "local",
        ...options.files,
    });
    const server = fakeServer(lib, options.server);
    await server.unit("plugins/dataview#program", { "main.js": "program", "manifest.json": '{"id":"dataview"}' }, { updated_at: "2026-12-05T07:00:00" });
    await server.unit("plugins/dataview#data", { "data.json": "remote data" });
    await server.unit("plugins/templater#program", { "main.js": "t" }, { updated_at: "2026-12-04T21:30:00" });
    await server.unit("themes/Foo", { "theme.css": "same" });
    await options.seed?.(server);
    resetGlobals();
    globalThis.mobile = !!options.mobile;
    globalThis.otherDirs = options.otherDirs ?? [];
    return mount(lib, { server, vault, ...options.mount });
}

// 2.1 narrow navigation and breakpoint
{
    const view = await scenario();
    assert.equal(view.byClass("is-wide").length, 0);
    assert.deepEqual(view.keys("category:"), ["plugins", "themes", "snippets", "system", "core", "other"]);
    await view.click("category:plugins");
    assert.equal(view.query("category:plugins"), undefined);
    assert.ok(view.query("back"));
    assert.equal(view.textOf("title"), "system_sync.plugins");
    assert.equal(globalThis.focused, "title");
    await view.click("back");
    assert.ok(view.query("category:plugins"));
    assert.equal(globalThis.focused, "category:plugins");
    // Crossing 900 px switches the layout in both directions.
    await view.resize(899);
    assert.equal(view.byClass("fns-system-columns").length, 0);
    await view.resize(900);
    assert.equal(view.byClass("is-wide").length, 1);
    assert.equal(view.byClass("fns-system-nav").length, 1);
    assert.equal(view.byClass("fns-system-main").length, 1);
    assert.equal(view.byClass("fns-system-aside").length, 1);
    assert.ok(view.query("row:plugins/dataview"), "wide layout shows the first category by default");
    await view.resize(390);
    assert.equal(view.byClass("is-wide").length, 0);
    await view.unmount();
}

// 2.2 counts, default view, search
{
    const view = await scenario();
    assert.match(view.textOf("category:plugins"), /item_count\{"n":3\}/);
    assert.match(view.textOf("category:plugins"), /difference_count\{"n":3\}/);
    assert.match(view.textOf("category:themes"), /system_sync.equal/);
    assert.doesNotMatch(view.text(), /all_equal/);
    await view.click("category:plugins");
    assert.match(view.textOf("filter:differences"), /view_differences\{"n":3\}/);
    assert.match(view.textOf("filter:all"), /view_all\{"n":3\}/);
    assert.equal(view.get("filter:differences").props["aria-pressed"], true);
    await view.click("back");
    await view.click("category:themes");
    assert.deepEqual(view.keys("row:"), []);
    assert.match(view.text(), /category_equal_title\{"category":"system_sync.themes"\}/);
    await view.click("show-all");
    assert.deepEqual(view.keys("row:"), ["themes/Foo"]);
    assert.equal(globalThis.focused, "filter:all");
    await view.click("back");
    await view.click("category:plugins");
    await view.type("search", "cal");
    assert.deepEqual(view.keys("row:"), ["plugins/calendar"]);
    await view.type("search", "zzz");
    assert.deepEqual(view.keys("row:"), []);
    assert.match(view.text(), /search_empty\{"query":"zzz"\}/);
    assert.doesNotMatch(view.text(), /category_equal_title/);
    await view.click("clear-search");
    assert.equal(view.keys("row:").length, 3);
    assert.equal(view.get("search").props.value, "");
    await view.unmount();
}

// 2.2 nothing differs anywhere
{
    const vault = memoryVault({ ".obsidian/themes/Foo/theme.css": "same" });
    const server = fakeServer(lib);
    await server.unit("themes/Foo", { "theme.css": "same" });
    resetGlobals();
    const view = await mount(lib, { server, vault });
    assert.match(view.text(), /all_equal\{"n":1\}/);
    for (const category of view.keys("category:")) assert.match(view.textOf(`category:${category}`), /system_sync\.equal/);
    await view.unmount();
}

// 2.3 list rows: names without prefixes, one-sided times keep their side, no transfer buttons
{
    const view = await scenario();
    await view.click("category:snippets");
    assert.match(view.textOf("row:snippets/headings.css"), /headings\.css/);
    assert.doesNotMatch(view.textOf("row:snippets/headings.css"), /snippets\//);
    await view.click("back");
    await view.click("category:plugins");
    const sides = key => view.get(`row:${key}`).findAll(node => typeof node.type === "string" && node.props.className?.startsWith("fns-system-time is-")).map(node => node.props.className.split("is-")[1]);
    assert.deepEqual(sides("plugins/dataview"), ["local", "remote"]);
    assert.deepEqual(sides("plugins/templater"), ["remote"]);
    assert.deepEqual(sides("plugins/calendar"), ["local"]);
    const icons = view.get("row:plugins/dataview").findAll(node => node.props.role === "img").map(node => node.props["aria-label"]);
    assert.deepEqual(icons, ["system_sync.local", "system_sync.remote"]);
    assert.match(view.textOf("row:plugins/dataview"), /12\/05 06:41/);
    assert.match(view.textOf("row:plugins/dataview"), /12\/05 07:06/);
    assert.match(view.textOf("row:plugins/dataview"), /system_sync\.different/, "one differing sub-unit makes the plugin differ");
    for (const key of ["upload", "download", "history"]) assert.equal(view.query(key), undefined, `${key} must not be on the list`);
    const [first] = view.byClass("fns-system-item")[0].children;
    assert.equal(first.findAll(node => typeof node.type === "string" && node.props.role === "switch").length, 1, "the switch is the leftmost control");
    await view.unmount();
}

// 2.4 the auto sync switch changes only itself
{
    const view = await scenario({ files: { ".obsidian/plugins/huge/main.js": "x".repeat(40) } });
    view.client.unitMaxSize = 30;
    await view.click("recalculate");
    await view.click("category:plugins");
    const calls = view.server.calls.length, written = view.written.length;
    const toggle = () => view.byRole("switch").find(node => node.props["aria-label"] === 'system_sync.auto_sync_label{"name":"dataview"}');
    assert.equal(toggle().props["aria-checked"], false);
    await act(async () => toggle().props.onClick());
    await settle();
    assert.equal(toggle().props["aria-checked"], true);
    assert.equal(view.server.calls.length, calls, "no request");
    assert.equal(view.written.length, written, "nothing written to local storage");
    assert.equal(view.saved.length, 0, "settings untouched");
    assert.deepEqual(globalThis.executed, []);
    assert.deepEqual(globalThis.notices, ["system_sync.auto_sync_pending"]);
    assert.equal(view.byRole("dialog").length, 0, "the panel does not open");
    const huge = view.byRole("switch").find(node => node.props["aria-label"].includes("huge"));
    assert.equal(huge.props.disabled, true);
    assert.match(view.textOf("row:plugins/huge"), /reason_too_large\{"limit":"30 B"\}/);
    await view.unmount();
    const again = await mount(lib, { server: view.server, vault: view.vault });
    await again.click("category:plugins");
    assert.ok(again.byRole("switch").length > 0);
    assert.ok(again.byRole("switch").every(node => node.props["aria-checked"] === false), "remounting turns every switch off");
    await again.unmount();
}

const execution = () => { const [, rows, direction, options] = globalThis.executed.at(-1); return { units: rows.map(row => row.unit_key), direction, options }; };

// 3.1 panel: scope selection, one-sided items, missing sub-units, three visible layers
{
    const view = await scenario();
    await view.click("category:plugins");
    await view.click("row:plugins/dataview");
    assert.equal(globalThis.executed.length, 0, "opening the panel transfers nothing");
    assert.equal(view.get("scope:all").props["aria-pressed"], true);
    const [localSide, remoteSide] = view.byClass("fns-system-side").map(node => node.findAll(child => typeof child.type === "string").flatMap(child => child.children.filter(value => typeof value === "string")).join(" "));
    assert.match(localSide, /system_sync\.local[\s\S]*12\/05 06:41[\s\S]*\d+ B/);
    assert.match(remoteSide, /system_sync\.remote[\s\S]*12\/05 07:06[\s\S]*\d+ B/);
    assert.match(view.textOf("scope:program"), /system_sync.equal/);
    assert.match(view.textOf("scope:data"), /system_sync.different/);
    await view.click("scope:data");
    await view.click("download");
    assert.deepEqual(execution().units, ["plugins/dataview#data"]);
    assert.equal(execution().direction, "download");
    await view.click("scope:all");
    await view.click("upload");
    assert.deepEqual(execution().units.sort(), ["plugins/dataview#data", "plugins/dataview#program"]);
    await view.click("panel-close");
    await view.click("row:plugins/calendar");
    assert.equal(view.get("scope:data").props.disabled, true);
    assert.match(view.textOf("download"), /delete_local/);
    assert.match(view.get("download").props.className, /mod-warning/);
    assert.match(view.textOf("upload"), /system_sync.upload/);
    await view.click("panel-close");
    await view.click("row:plugins/templater");
    assert.match(view.textOf("upload"), /delete_remote/);
    assert.match(view.get("upload").props.className, /mod-warning/);
    await view.resize(1080);
    assert.equal(view.byClass("fns-system-nav").length, 1);
    assert.ok(view.query("row:plugins/dataview"));
    assert.ok(view.query("panel-title"));
    assert.equal(view.byRole("dialog").length, 0, "the wide panel is a side column");
    await view.unmount();
}

const enabled = (view, key) => view.get(key).props.disabled === false;
// 3.1 restrictions on other directories; the unrestricted item keeps its actions
{
    const view = await scenario({ seed: async server => {
        await server.unit("other/.a", { "a.txt": "a" });
        await server.unit("other/.a/b", { "b.txt": "b" });
        await server.unit("other/plain", { "c.txt": "c" });
        await server.unit("other/.ok", { "d.txt": "d" });
    }, mount: { width: 1080 } });
    await view.click("search-toggle");
    const cases = [
        ["other/.a", false, false, "overlapping-directories"],
        ["other/.a/b", false, false, "overlapping-directories"],
        ["other/plain", false, false, "config-directory-conflict"],
        ["other/.ok", true, true, null],
    ];
    const nav = view.find(node => node.type === "button" && node.props["aria-pressed"] !== undefined && node.findAll(child => child.children?.includes("system_sync.other")).length > 0)[0];
    await act(async () => nav.props.onClick());
    await view.click("filter:all");
    for (const [key, upload, download, reason] of cases) {
        await view.click(`row:${key}`);
        assert.deepEqual([enabled(view, "upload"), enabled(view, "download")], [upload, download], key);
        assert.equal(enabled(view, "history"), true, `${key} history stays readable`);
        if (reason) assert.match(view.textOf(`row:${key}`), new RegExp(reason));
        await view.click("history");
        assert.ok(view.keys("version:").length, `${key} lists versions`);
        assert.equal(view.get(`version:${view.keys("version:")[0]}`).props.disabled, !upload, `${key} restore`);
    }
    await view.unmount();
}
// 3.1 restrictions on plugins: oversized, desktop-only and identical, whole and per sub-unit
{
    const view = await scenario({ mobile: true, mount: { unitMaxSize: 48 }, files: {
        ".obsidian/plugins/huge/main.js": "small",
        ".obsidian/plugins/huge/data.json": "x".repeat(64),
        ".obsidian/plugins/desk/main.js": "local",
        ".obsidian/plugins/desk/data.json": "local",
        ".obsidian/plugins/same/main.js": "same",
    }, seed: async server => {
        await server.unit("plugins/huge#program", { "main.js": "other" });
        await server.unit("plugins/huge#data", { "data.json": "remote" });
        await server.unit("plugins/desk#program", { "manifest.json": '{"isDesktopOnly":true}', "main.js": "desk" });
        await server.unit("plugins/desk#data", { "data.json": "remote" });
        await server.unit("plugins/same#program", { "main.js": "same" });
    } });
    await view.click("category:plugins");
    await view.click("filter:all");
    const cases = [
        // item, scope, upload, download, restore
        ["huge", "all", false, true, true],
        ["huge", "program", true, true, true],
        ["huge", "data", false, true, true],
        ["desk", "all", true, false, false],
        ["desk", "program", true, false, false],
        ["desk", "data", true, false, false],
        ["dataview", "all", true, true, true],
        ["dataview", "program", false, false, true],
        ["dataview", "data", true, true, true],
        ["same", "all", false, false, true],
        ["same", "program", false, false, true],
    ];
    for (const [id, scope, upload, download, restore] of cases) {
        await view.click(`row:plugins/${id}`);
        await view.click(`scope:${scope}`);
        assert.deepEqual([enabled(view, "upload"), enabled(view, "download")], [upload, download], `${id} ${scope}`);
        assert.equal(enabled(view, "history"), true, `${id} ${scope} history`);
        await view.click("history");
        const first = view.keys("version:")[0];
        assert.ok(first, `${id} ${scope} lists versions`);
        assert.equal(view.get(`version:${first}`).props.disabled, !restore, `${id} ${scope} restore`);
        await view.click("history-back");
        await view.click("panel-close");
    }
    await view.unmount();
}

// 3.2 focus moves into the panel and dialogs and returns to the trigger
{
    const view = await scenario();
    await view.click("category:plugins");
    await view.click("row:plugins/dataview");
    assert.equal(globalThis.focused, "panel-title");
    const [sheet] = view.byRole("dialog");
    assert.equal(sheet.props["aria-modal"], "true");
    await view.keyDown(sheet, "Escape");
    assert.equal(view.byRole("dialog").length, 0);
    assert.equal(globalThis.focused, "row:plugins/dataview");
    // Confirmation dialog: focus moves inside, cancel returns to the button that opened it.
    await view.click("row:plugins/dataview");
    const confirming = plan => ({ then: resolve => { void globalThis.operationHost.confirm(plan).then(resolve); } });
    const plan = { units: ["plugins/dataview#data"], deleting: [], backup: [], oversized: [], unitMaxSize: 1, readOnly: false, batch: false };
    globalThis.executeGate = confirming(plan);
    await view.click("download");
    assert.equal(globalThis.focused, dialog().buttons.at(-1), "focus is inside the dialog");
    await dialog().choose("system_sync.cancel");
    assert.equal(globalThis.focused, "download");
    // Escape on the dialog counts as cancel.
    globalThis.executeGate = confirming(plan);
    await view.click("upload");
    await dialog().dismiss();
    assert.equal(globalThis.focused, "upload");
    // The trigger becomes unavailable: fall back to the current heading.
    globalThis.executeGate = { then: resolve => { view.server.units = view.server.units.filter(unit => !unit.unit_key.startsWith("plugins/dataview")); for (const path of [...view.vault.disk.keys()]) if (path.includes("dataview")) view.vault.disk.delete(path); resolve(); } };
    await view.click("download");
    assert.equal(view.byRole("dialog").length, 0, "the vanished item closes its panel");
    assert.equal(globalThis.focused, "title");
    await view.unmount();
}
{
    const view = await scenario({ mount: { width: 1080 } });
    await view.click("row:plugins/dataview");
    assert.equal(globalThis.focused, "panel-title");
    const [aside] = view.find(node => node.type === "aside");
    await view.keyDown(aside, "Escape");
    assert.equal(globalThis.focused, "row:plugins/dataview");
    assert.ok(view.query("panel-title"), "the side column keeps its content");
    // Names and states for assistive technology.
    const groups = view.byRole("group").map(node => node.props["aria-label"]);
    assert.deepEqual(groups, ["system_sync.view_label", "system_sync.scope_title"]);
    for (const key of ["filter:differences", "scope:all"]) assert.equal(view.get(key).props["aria-pressed"], true);
    for (const node of view.byRole("switch")) { assert.ok(node.props["aria-label"]); assert.equal(typeof node.props["aria-checked"], "boolean"); }
    await view.unmount();
}

// 3.3 history: sub-units, current version, delete choices, paging
{
    const view = await scenario({ seed: async server => {
        const data = server.history.get("plugins/dataview#data");
        const unitId = data[0].unit_id;
        data.push(await server.version(unitId, {}, { id: 9001, event: "delete", replaced_version_id: 4444, created_at: "2026-12-01T09:40:00" }));
        data.push(await server.version(unitId, { "data.json": "backup" }, { id: 9002, event: "backup", created_at: "2026-12-05T06:30:00" }));
    } });
    await view.click("category:plugins");
    await view.click("row:plugins/dataview");
    await view.click("history");
    assert.equal(globalThis.focused, "history-title");
    assert.equal(view.get("tab:data").props["aria-pressed"], true);
    assert.equal(view.keys("version:").length, 3);
    const current = view.server.units.find(unit => unit.unit_key === "plugins/dataview#data").current_version_id;
    assert.match(view.textOf(`version:${current}`), /current_version/);
    assert.match(view.textOf("version:9002"), /system_sync.backup/);
    assert.match(view.textOf("version:9001"), /system_sync.pruned/);
    await view.click("version:9001");
    assert.equal(view.get("restore-previous").props.disabled, true);
    assert.match(view.textOf("restore-previous"), /pruned/);
    assert.equal(view.get("delete-local").props.disabled, false);
    await view.click("delete-local");
    assert.deepEqual([execution().options.versionId, execution().units], [9001, ["plugins/dataview#data"]]);
    const ids = view.keys("version:").map(Number);
    assert.equal(ids[0], 9002, "newest first");
    await view.click("tab:program");
    assert.equal(view.keys("version:").length, 1, "only the program versions");
    assert.doesNotMatch(view.text(), /current_version.*current_version/);
    await view.click("history-back");
    assert.equal(globalThis.focused, "history");
    // Successful theme hot apply must not require optional onConfigChange.
    await globalThis.operationHost.apply([{ category: "themes", unit_key: "themes/Foo" }]);
    assert.equal(view.plugin.app.customCss.calls, 1);
    await view.unmount();
}
// 3.3 a request that finishes after a disconnect never brings old history back
{
    const view = await scenario();
    await view.click("category:plugins");
    await view.click("row:plugins/dataview");
    let resolve;
    view.server.overrides.SysHistoryList = () => new Promise(done => { resolve = done; });
    await view.click("history");
    assert.ok(view.query("history-title"));
    await view.disconnect();
    await act(async () => resolve({ versions: [{ id: 99, event: "upload" }] }));
    await settle();
    delete view.server.overrides.SysHistoryList;
    view.websocket.isAuth = true;
    await view.negotiate();
    assert.equal(view.query("version:99"), undefined);
    assert.equal(view.query("history-title"), undefined, "old history must not reappear after reconnect");
    await view.unmount();
}

// 3.3 answers that arrive after switching sub-unit or leaving history are ignored
{
    const view = await scenario();
    await view.click("category:plugins");
    await view.click("row:plugins/dataview");
    const pending = [];
    view.server.overrides.SysHistoryList = () => new Promise(resolve => pending.push(resolve));
    const answer = async (at, id) => { await act(async () => pending[at]({ versions: [{ id, event: "upload", created_at: "2026-12-05T07:06:00", client_name: "A" }] })); await settle(); };
    await view.click("history");
    await view.click("tab:program");
    await answer(1, 222);
    await answer(0, 111);
    assert.deepEqual(view.keys("version:"), ["222"], "the slower data answer must not replace the program list");
    await view.click("tab:data");
    await view.click("history-back");
    await answer(2, 333);
    assert.equal(view.query("history-title"), undefined, "history stays closed");
    await view.unmount();
}

/** A deleted unit whose previous content sits beyond the first history page. */
async function pagedHistory(library) {
    const vault = memoryVault({ ".obsidian/snippets/a.css": "local" });
    const server = fakeServer(library);
    const unit = await server.unit("snippets/a.css", { "a.css": "newest" });
    const versions = server.history.get("snippets/a.css");
    versions.length = 0;
    versions.push(await server.version(unit.id, { "a.css": "before deletion" }, { id: 1, created_at: "2026-11-28T18:20:00" }));
    for (let id = 2; id <= 60; id++) versions.push(await server.version(unit.id, { "a.css": `v${id}` }, { id, created_at: "2026-11-29T00:00:00" }));
    versions.push(await server.version(unit.id, {}, { id: 61, event: "delete", replaced_version_id: 1, created_at: "2026-12-01T09:40:00" }));
    Object.assign(unit, { event: "delete", current_version_id: 61 });
    resetGlobals();
    const view = await mount(library, { server, vault });
    await view.click("category:snippets");
    await view.click("row:snippets/a.css");
    await view.click("history");
    assert.equal(view.keys("version:").length, 50);
    assert.equal(view.query("version:1"), undefined, "the replaced version is not loaded");
    assert.ok(server.actions("SysUnitManifest").some(data => data.version_id === 1));
    assert.match(view.textOf("version:61"), /replaced_at\{"time":"11\/28 18:20"\}|replaced_at\{"time":"2026\/11\/28 18:20"\}/);
    await view.click("version:61");
    return view;
}
{
    const view = await pagedHistory(lib);
    await view.click("restore-previous");
    assert.equal(execution().options.versionId, 1);
    assert.equal(execution().options.versionTime, "2026-11-28T18:20:00");
    await view.click("more");
    assert.equal(view.server.actions("SysHistoryList").at(-1).before_id, 12);
    assert.equal(view.keys("version:").length, 61);
    assert.equal(view.query("more"), undefined);
    await view.unmount();
}
{
    const view = await pagedHistory(await loadView({ realOperations: true }));
    await view.click("restore-previous");
    await dialog().choose("system_sync.restore_without_backup");
    assert.equal(decode(view.vault.disk.get(".obsidian/snippets/a.css")), "before deletion");
    await view.unmount();
}

// 3.4 deleted and backup-only units
async function archive({ profiles, width } = {}) {
    const view = await scenario({ server: profiles ? { profiles } : undefined, mount: { width }, seed: async server => {
        await server.unit("snippets/focus-mode.css", { "focus-mode.css": "x" }, { event: "delete", updated_at: "2026-12-02T20:11:00" });
        const kanban = await server.unit("plugins/obsidian-kanban#data", { "data.json": "1" }, { event: "backup", updated_at: "2026-11-28T08:45:00" });
        server.history.get("plugins/obsidian-kanban#data").push(await server.version(kanban.id, { "data.json": "2" }, { event: "backup", created_at: "2026-11-30T08:45:00" }));
        await server.unit("snippets/only-backup.css", { "only-backup.css": "y" }, { event: "backup", updated_at: "2026-11-20T08:00:00" });
    } });
    return view;
}
{
    const view = await archive();
    assert.match(view.textOf("entry:deleted"), /entry_count\{"n":3\}/);
    assert.match(view.textOf("category:snippets"), /item_count\{"n":1\}/, "history-only units are not counted");
    view.server.overrides.SysHistoryList = data => data.unit_key === "snippets/only-backup.css" ? Promise.reject(new Error("boom")) : Promise.resolve({ versions: structuredClone([...view.server.history.get(data.unit_key)].sort((a, b) => b.id - a.id).slice(0, data.limit)) });
    await view.click("entry:deleted");
    assert.match(view.text(), /deleted_group[\s\S]*focus-mode\.css[\s\S]*backup_group/);
    assert.match(view.textOf("deleted:snippets/focus-mode.css"), /system_sync.snippets[\s\S]*deleted_at\{"time":"[\d/]*12\/02 20:11"\}/);
    assert.match(view.textOf("deleted:plugins/obsidian-kanban#data"), /obsidian-kanban[\s\S]*system_sync.data[\s\S]*backup_at\{"time":"[\d/]*11\/30 08:45"\}/);
    assert.match(view.textOf("deleted:snippets/only-backup.css"), /time_unavailable/);
    assert.ok(view.query("retry:snippets/only-backup.css"));
    assert.equal(view.query("retry:plugins/obsidian-kanban#data"), undefined);
    await view.click("deleted:snippets/only-backup.css");
    assert.ok(view.query("history-title"), "history opens even without a time");
    await view.click("history-back");
    assert.equal(globalThis.focused, "deleted:snippets/only-backup.css");
    delete view.server.overrides.SysHistoryList;
    await view.click("retry:snippets/only-backup.css");
    assert.match(view.textOf("deleted:snippets/only-backup.css"), /backup_at\{"time":"[\d/]*11\/20 08:00"\}/);
    await view.unmount();
}
{
    const view = await scenario();
    await view.click("entry:deleted");
    assert.match(view.text(), /deleted_empty/);
    await view.unmount();
}
// 3.4 responses for the previous profile are dropped
{
    const view = await archive({ profiles: [{ id: 1, name: "P1" }, { id: 2, name: "P2" }], width: 1080 });
    const pending = [];
    view.server.overrides.SysHistoryList = data => new Promise(resolve => pending.push({ data, resolve }));
    const nav = view.find(node => node.type === "button" && node.props.className === "fns-system-nav-deleted")[0];
    await act(async () => nav.props.onClick());
    await settle();
    assert.equal(pending.length, 2);
    const stale = pending.splice(0);
    await view.click("switcher");
    await view.click("choose:2");
    await act(async () => stale.forEach(({ resolve }) => resolve({ versions: [{ id: 1, created_at: "2001-01-01T00:00:00" }] })));
    await settle();
    assert.doesNotMatch(view.text(), /2001\/01\/01/);
    assert.ok(pending.length >= 2, "the new profile asks again");
    await view.unmount();
}

console.log("System sync view: navigation, rows, panel, restrictions, focus, history and archive passed");
