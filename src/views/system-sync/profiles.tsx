import * as React from "react";
import { Icon, t } from "./components";
import type { FocusRegistry } from "./hooks";

export interface Profile { id: number; name: string }

export function ProfileSwitcher({ profiles, current, readOnly, busy, focus, onChoose, onCreate, onManage, onClose }: { profiles: Profile[]; current: number; readOnly: boolean; busy: boolean; focus: FocusRegistry; onChoose: (id: number) => void; onCreate: () => void; onManage: () => void; onClose: () => void }): React.ReactElement {
    return <div className="fns-system-backdrop" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
        <div className="fns-system-sheet" role="dialog" aria-modal="true" aria-label={t("switch_profile")} onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); } }}>
            <div className="fns-system-panel-head">
                <h2 className="fns-system-grow" tabIndex={-1} data-focus="switcher-title" ref={focus.ref("switcher-title")}>{t("switch_profile")}</h2>
                <button type="button" className="fns-system-icon-button" data-focus="switcher-close" aria-label={t("close")} onClick={onClose}><Icon name="x" /></button>
            </div>
            <p className="fns-system-muted">{t("switch_profile_hint")}</p>
            <div className="fns-system-card" role="radiogroup" aria-label={t("profile")}>
                {profiles.map(profile => <button type="button" role="radio" key={profile.id} aria-checked={profile.id === current} data-focus={`choose:${profile.id}`} ref={focus.ref(`choose:${profile.id}`)} disabled={busy} onClick={() => onChoose(profile.id)}>
                    <span className="fns-system-grow">{profile.name}</span>{profile.id === current && <Icon name="check" />}
                </button>)}
            </div>
            <button type="button" className="fns-system-link" data-focus="switcher-create" disabled={busy || readOnly} onClick={onCreate}><Icon name="plus" />{t("create_profile")}</button>
            <button type="button" className="fns-system-link" data-focus="switcher-manage" onClick={onManage}><Icon name="settings-2" />{t("manage_profiles")}</button>
        </div>
    </div>;
}

export function ProfileManager({ profiles, current, readOnly, busy, focus, onCreate, onRename, onDelete }: { profiles: Profile[]; current: number; readOnly: boolean; busy: boolean; focus: FocusRegistry; onCreate: () => void; onRename: (profile: Profile) => void; onDelete: (profile: Profile) => void }): React.ReactElement {
    const disabled = busy || readOnly;
    return <>
        <ul className="fns-system-card">{profiles.map(profile => <li className="fns-system-profile" key={profile.id}>
            <span className="fns-system-grow"><span className="fns-system-strong">{profile.name}</span>{profile.id === current && <small>{t("profile_in_use")}</small>}</span>
            <button type="button" className="fns-system-icon-button" data-focus={`rename:${profile.id}`} ref={focus.ref(`rename:${profile.id}`)} disabled={disabled} aria-label={t("rename_named", { name: profile.name })} onClick={() => onRename(profile)}><Icon name="pencil" /></button>
            <button type="button" className="fns-system-icon-button" data-focus={`delete:${profile.id}`} ref={focus.ref(`delete:${profile.id}`)} disabled={disabled} aria-label={t("delete_named", { name: profile.name })} onClick={() => onDelete(profile)}><Icon name="trash-2" /></button>
        </li>)}</ul>
        <p className="fns-system-muted">{t("profile_hint")}</p>
        <button type="button" data-focus="create" ref={focus.ref("create")} disabled={disabled} onClick={onCreate}>{t("create_profile")}</button>
    </>;
}
