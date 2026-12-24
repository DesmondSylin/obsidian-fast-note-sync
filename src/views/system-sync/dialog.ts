import { App, Modal } from "obsidian";

export interface DialogChoice { label: string; style?: "primary" | "danger" }
export interface DialogBody { text?: string; list?: string[] }
const styleClass = { primary: "mod-cta", danger: "mod-warning" } as const;

/** Resolves the index of the chosen button, or -1 when the dialog is dismissed. */
export function ask(app: App, title: string, body: DialogBody[], choices: DialogChoice[]): Promise<number> {
    return new Promise(resolve => {
        class Dialog extends Modal {
            answered = false;
            /** The last choice is always the one that changes nothing. */
            safe?: HTMLButtonElement;
            onOpen(): void {
                this.titleEl.setText(title);
                for (const block of body) {
                    if (block.text) this.contentEl.createEl("p", { text: block.text });
                    if (block.list?.length) {
                        const list = this.contentEl.createEl("ul");
                        for (const item of block.list) list.createEl("li", { text: item });
                    }
                }
                const actions = this.contentEl.createDiv({ cls: "fns-system-dialog-actions" });
                const buttons = choices.map((choice, index) => {
                    const button = actions.createEl("button", { text: choice.label, ...(choice.style ? { cls: styleClass[choice.style] } : {}) });
                    button.addEventListener("click", () => { this.answered = true; resolve(index); this.close(); });
                    return button;
                });
                this.safe = buttons[buttons.length - 1];
            }
            onClose(): void { if (!this.answered) resolve(-1); this.contentEl.empty(); }
        }
        const dialog = new Dialog(app);
        dialog.open();
        // Obsidian focuses the first control after onOpen, so Enter would run it; move focus afterwards.
        dialog.safe?.focus();
    });
}

export interface NameForm {
    title: string; hint?: string; label: string; initial: string; submitLabel: string; cancelLabel: string;
    /** Returns a message to show beside the field, or null when the dialog can close. */
    submit(name: string): Promise<string | null>;
}
export function askName(app: App, form: NameForm): Promise<void> {
    return new Promise((resolve, reject) => {
        class Dialog extends Modal {
            busy = false;
            onOpen(): void {
                this.titleEl.setText(form.title);
                if (form.hint) this.contentEl.createEl("p", { text: form.hint });
                const field = this.contentEl.createEl("input", { type: "text", value: form.initial, cls: "fns-system-field" });
                field.setAttribute("aria-label", form.label);
                const error = this.contentEl.createEl("p", { cls: "fns-system-field-error" });
                error.setAttribute("role", "alert");
                const actions = this.contentEl.createDiv({ cls: "fns-system-dialog-actions" });
                const submit = actions.createEl("button", { text: form.submitLabel, cls: styleClass.primary });
                const cancel = actions.createEl("button", { text: form.cancelLabel });
                const send = async (): Promise<void> => {
                    const name = field.value.trim();
                    if (!name || this.busy) return;
                    this.busy = true; submit.disabled = true; error.setText("");
                    try {
                        const message = await form.submit(name);
                        if (message === null) this.close();
                        else { error.setText(message); field.focus(); }
                    } catch (cause) {
                        // Settle before closing: onClose resolves, and the first settlement wins.
                        reject(cause instanceof Error ? cause : new Error(String(cause)));
                        this.close();
                    } finally { this.busy = false; submit.disabled = false; }
                };
                submit.addEventListener("click", () => { void send(); });
                cancel.addEventListener("click", () => this.close());
                field.addEventListener("keydown", event => { if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); void send(); } });
                field.focus();
            }
            onClose(): void { this.contentEl.empty(); resolve(); }
        }
        new Dialog(app).open();
    });
}
