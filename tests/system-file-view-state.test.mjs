// Page states, connection changes and profile management.
import assert from "node:assert/strict";
import { act } from "react-test-renderer";
import { dialog, fakeServer, loadView, memoryVault, mount, resetGlobals, settle } from "./helpers/system-view-harness.mjs";

const lib = await loadView();

async function scenario({ profiles, seed, ...options } = {}) {
    const vault = memoryVault({ ".obsidian/snippets/a.css": "local" });
    const server = fakeServer(lib, profiles ? { profiles } : undefined);
    await server.unit("snippets/a.css", { "a.css": "remote" });
    await seed?.(server);
    resetGlobals();
    return mount(lib, { server, vault, ...options });
}
const shows = (view, ...keys) => keys.forEach(key => assert.match(view.text(), new RegExp(`system_sync\\.${key}(?![a-z_-])`), `expected ${key}`));
const hides = (view, ...keys) => keys.forEach(key => assert.doesNotMatch(view.text(), new RegExp(`system_sync\\.${key}(?![a-z_-])`), `unexpected ${key}`));
const openSnippets = async view => { await view.click("category:snippets"); };

// 4.4 capability negotiated late: nothing is requested until then.
{
    const view = await scenario({ supported: false });
    shows(view, "unsupported_title");
    hides(view, "offline_title");
    assert.equal(view.server.calls.length, 0);
    await view.negotiate();
    hides(view, "unsupported_title");
    assert.ok(view.server.calls.length > 0);
    await view.negotiate(false);
    shows(view, "unsupported_title");
    await view.unmount();
}
// Authorization and negotiation in either order, disconnect and automatic reload.
for (const order of ["auth-first", "capability-first"]) {
    const view = await scenario({ supported: false, auth: false });
    shows(view, "offline_title");
    hides(view, "unsupported_title");
    if (order === "auth-first") {
        await view.setAuth(true);
        shows(view, "unsupported_title");
        await view.negotiate();
    } else {
        await view.negotiate();
        shows(view, "offline_title");
        await view.setAuth(true);
    }
    hides(view, "offline_title", "unsupported_title");
    await openSnippets(view);
    assert.ok(view.query("row:snippets/a.css"));
    await view.disconnect();
    shows(view, "offline_title");
    hides(view, "unsupported_title");
    assert.equal(view.query("row:snippets/a.css"), undefined);
    const before = view.server.actions("SysUnitList").length;
    view.websocket.isAuth = true;
    await view.negotiate();
    assert.ok(view.server.actions("SysUnitList").length > before, "reloads by itself");
    assert.ok(view.query("row:snippets/a.css"));
    await view.unmount();
}
// 4.3 profile list: loading, failure with retry, empty, unselected.
{
    let release;
    const view = await scenario({ seed: server => { server.overrides.SysProfileList = () => new Promise(resolve => { release = resolve; }); } });
    shows(view, "loading");
    hides(view, "empty_profiles_title", "no_selection_title");
    delete view.server.overrides.SysProfileList;
    await act(async () => release({ profiles: [{ id: 1, name: "P1" }] }));
    await settle();
    assert.ok(view.query("category:snippets"));
    await view.unmount();
}
{
    const view = await scenario({ seed: server => { server.overrides.SysProfileList = () => Promise.reject(new Error("Request timed out")); } });
    shows(view, "load_failed_title");
    hides(view, "empty_profiles_title", "no_selection_title");
    delete view.server.overrides.SysProfileList;
    await view.click("retry");
    assert.ok(view.query("category:snippets"));
    hides(view, "load_failed_title");
    await view.unmount();
}
{
    const view = await scenario({ profiles: [], stored: null });
    shows(view, "empty_profiles_title");
    hides(view, "no_selection_title", "load_failed_title");
    assert.ok(view.query("create"));
    assert.equal(view.query("switcher"), undefined);
    await view.unmount();
}
{
    const view = await scenario({ stored: null });
    shows(view, "no_selection_title");
    hides(view, "empty_profiles_title");
    await view.click("switcher");
    await view.click("choose:1");
    assert.ok(view.query("category:snippets"));
    assert.equal(view.storage.get(view.key), 1);
    await view.unmount();
}
// Comparison failure offers a new comparison; a later action failure keeps the list.
{
    const view = await scenario({ seed: server => { server.overrides.SysUnitList = () => Promise.reject(new Error("Request timed out")); } });
    shows(view, "load_failed_title", "load_failed_hint");
    delete view.server.overrides.SysUnitList;
    await view.click("retry");
    await openSnippets(view);
    assert.ok(view.query("row:snippets/a.css"));
    await view.click("row:snippets/a.css");
    globalThis.executeGate = { then: (_, reject) => reject(new Error("upload failed")) };
    await view.click("upload");
    assert.match(view.text(), /upload failed/);
    assert.ok(view.query("row:snippets/a.css"), "the list stays");
    hides(view, "load_failed_title");
    await view.unmount();
}
// Processing: other transfers are disabled, loaded content can still be browsed.
{
    const view = await scenario();
    await openSnippets(view);
    await view.click("row:snippets/a.css");
    let release;
    globalThis.executeGate = new Promise(resolve => { release = resolve; });
    await view.click("download");
    shows(view, "processing");
    for (const key of ["upload", "download", "history", "batch:upload", "batch:download"]) assert.equal(view.get(key).props.disabled, true, key);
    assert.equal(view.get("filter:all").props.disabled, undefined);
    assert.equal(view.get("row:snippets/a.css").props.disabled, undefined);
    await act(async () => release());
    await settle();
    hides(view, "processing");
    assert.equal(view.get("download").props.disabled, false);
    await view.unmount();
}
// Read-only: no remote writes from the page, downloads stay available.
{
    const view = await scenario({ readOnly: true });
    shows(view, "readonly_notice");
    await openSnippets(view);
    assert.equal(view.get("batch:upload").props.disabled, true);
    assert.equal(view.get("batch:download").props.disabled, false);
    await view.click("row:snippets/a.css");
    assert.equal(view.get("upload").props.disabled, true);
    assert.equal(view.get("download").props.disabled, false);
    await view.click("panel-close");
    await view.click("back");
    await view.click("entry:manage");
    for (const key of ["create", "rename:1", "delete:1"]) assert.equal(view.get(key).props.disabled, true, key);
    await view.unmount();
}

// 4.1 duplicate names stay in the form; cancel and delete.
{
    const view = await scenario({ profiles: [{ id: 1, name: "P1" }, { id: 2, name: "P2" }] });
    await view.click("entry:manage");
    assert.match(view.text(), /profile_in_use/);
    await view.click("create");
    dialog().input.value = "P2";
    await dialog().choose("system_sync.create");
    assert.ok(dialog(), "the form stays open");
    assert.equal(dialog().error, "system_sync.profile_name_exists");
    assert.equal(dialog().input.value, "P2");
    assert.doesNotMatch(view.text() + dialog().text, /system_profile_name_exists/);
    await dialog().choose("system_sync.cancel");
    assert.equal(dialog(), null);
    assert.equal(globalThis.focused, "create");
    await view.click("rename:2");
    assert.equal(dialog().input.value, "P2");
    dialog().input.value = "P1";
    await dialog().choose("system_sync.rename");
    assert.equal(dialog().error, "system_sync.profile_name_exists");
    dialog().input.value = "Phone";
    await dialog().choose("system_sync.rename");
    assert.equal(dialog(), null);
    assert.match(view.text(), /Phone/);
    assert.equal(view.server.actions("SysProfileRename").at(-1).profile_id, 2);
    await view.click("delete:2");
    assert.equal(globalThis.focused, dialog().buttons.at(-1), "Enter must not delete by default");
    assert.match(dialog().text, /delete_profile_title\{"name":"Phone"\}/);
    assert.match(dialog().text, /delete_profile_warning/);
    await dialog().choose("system_sync.cancel");
    assert.equal(view.server.actions("SysProfileDelete").length, 0);
    assert.ok(view.query("delete:2"));
    await view.click("delete:2");
    await dialog().choose("system_sync.delete_profile");
    assert.deepEqual(view.server.actions("SysProfileDelete").map(data => data.profile_id), [2]);
    assert.equal(view.query("delete:2"), undefined);
    assert.equal(view.storage.get(view.key), 1, "deleting another profile keeps the selection");
    await view.click("create");
    dialog().input.value = "New";
    await dialog().choose("system_sync.create");
    assert.equal(dialog(), null);
    assert.equal(view.storage.get(view.key), view.server.profiles.find(profile => profile.name === "New").id);
    await view.unmount();
}
// The selected profile is deleted on another device.
{
    const view = await scenario({ profiles: [{ id: 1, name: "P1" }, { id: 2, name: "P2" }] });
    await openSnippets(view);
    await view.click("row:snippets/a.css");
    await view.click("history");
    assert.ok(view.keys("version:").length > 0);
    await view.click("history-back");
    await view.click("panel-close");
    await view.click("back");
    view.server.profiles = [{ id: 2, name: "P2" }];
    await view.click("recalculate");
    shows(view, "no_selection_title");
    assert.deepEqual(view.keys("version:"), []);
    assert.equal(view.query("category:snippets"), undefined);
    assert.equal(view.storage.get(view.key), null);
    await view.unmount();
}
// Switching profiles: the dialog marks the current one and nothing local changes.
{
    const view = await scenario({ profiles: [{ id: 1, name: "P1" }, { id: 2, name: "P2" }] });
    await view.click("switcher");
    assert.equal(view.byRole("radio").map(node => node.props["aria-checked"]).join(), "true,false");
    assert.match(view.text(), /switch_profile_hint/);
    assert.equal(globalThis.focused, "choose:1");
    await view.keyDown(view.byRole("dialog")[0], "Escape");
    assert.equal(view.byRole("dialog").length, 0);
    assert.equal(globalThis.focused, "switcher");
    await view.click("switcher");
    await view.click("choose:2");
    assert.equal(view.storage.get(view.key), 2);
    assert.equal(view.byRole("dialog").length, 0);
    assert.equal(view.vault.writes.length, 0);
    assert.equal(globalThis.focused, "switcher");
    await view.unmount();
}

console.log("System sync view state: loading, errors, connection, read-only, processing and profiles passed");
{
    const view=await scenario({auto:true,profiles:[{id:1,name:"a"},{id:2,name:"b"}],seed:async s=>{
        await s.unit("snippets/b.css",{"b.css":"b"});
    }});
    const auto=view.plugin.systemCoordinator;
    auto.store.save(2,new Map(["a","b"].map(k=>["snippets/"+k+".css",{phase:"idle"}])));
    await view.click("switcher");await view.click("choose:2");
    assert.equal(auto.profile,2);
    assert.ok(view.query("keep:snippets/a.css"));
    assert.ok(!view.query("keep:snippets/b.css"));
    assert.ok(view.query("take:snippets/b.css"));
    await view.click("auto-later");
    assert.equal(view.vault.writes.length,0);
    await view.unmount();auto.dispose();
    const again=await mount(lib,{server:view.server,vault:view.vault,storage:view.storage,auto:true});
    assert.ok(again.query("take:snippets/b.css"));
    await again.click("off:snippets/b.css");
    assert.equal(again.plugin.systemCoordinator.units.size,1);
    await again.unmount();again.plugin.systemCoordinator.dispose();
}
