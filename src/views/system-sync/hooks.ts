import * as React from "react";

export const WIDE_WIDTH = 900;

/** Layout follows the pane, not the device; without ResizeObserver the narrow flow is used. */
export function useWide(ref: React.RefObject<HTMLElement>): boolean {
    const [wide, setWide] = React.useState(false);
    React.useLayoutEffect(() => {
        const node = ref.current;
        const Observer = node?.ownerDocument?.defaultView?.ResizeObserver ?? window.ResizeObserver;
        if (!node || !Observer) return;
        const observer = new Observer(entries => {
            const width = entries[0]?.contentRect.width;
            if (width !== undefined) setWide(width >= WIDE_WIDTH);
        });
        observer.observe(node);
        return () => observer.disconnect();
    }, [ref]);
    return wide;
}

export interface FocusRegistry {
    ref(key: string): (node: HTMLElement | null) => void;
    /** Focuses the first listed control that exists and is enabled after the next render. */
    request(...keys: string[]): void;
}
export function useFocusRegistry(blocked: boolean): FocusRegistry {
    const nodes = React.useRef(new Map<string, HTMLElement>());
    const callbacks = React.useRef(new Map<string, (node: HTMLElement | null) => void>());
    const pending = React.useRef<string[] | null>(null);
    const [, setRequests] = React.useState(0);
    const registry = React.useMemo<FocusRegistry>(() => ({
        ref(key) {
            let callback = callbacks.current.get(key);
            if (!callback) {
                callback = node => { if (node) nodes.current.set(key, node); else nodes.current.delete(key); };
                callbacks.current.set(key, callback);
            }
            return callback;
        },
        request(...keys) { pending.current = keys; setRequests(n => n + 1); },
    }), []);
    React.useEffect(() => {
        if (!pending.current) return;
        for (const key of pending.current) {
            const node = nodes.current.get(key);
            if (!node) continue;
            // A control disabled by a running operation may become usable again; wait for it.
            if ((node as HTMLButtonElement).disabled) { if (blocked) return; continue; }
            pending.current = null; node.focus(); return;
        }
        if (!blocked) pending.current = null;
    });
    return registry;
}
