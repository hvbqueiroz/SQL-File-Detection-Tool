/**
 * The VS Code surface of the native interface.
 *
 * Two webviews render the same {@link AppStateStore}: the primary editor panel
 * and an optional Activity Bar view. Because both subscribe to one store and
 * post one snapshot type, they cannot drift apart, and neither of them holds
 * state of its own.
 *
 * This module is the only place in the native path that imports `vscode`.
 * Everything below it — the controller, the HTTP guard, and the
 * analysis core — is plain TypeScript reached through {@link UiHost}, which is
 * what lets the tests assert that opening and analysing never starts a process,
 * binds a port or looks for a Python interpreter.
 *
 * Revealing the Activity Bar entry opens the editor panel by default. Both
 * surfaces use a bundled HTML shell plus two bundled assets; the first analysis
 * happens only when the user asks for one.
 */

import * as path from 'path';
import * as vscode from 'vscode';

import { AppStateStore } from './appState';
import {
    MicrosoftAuthentication,
    type AuthenticationSession,
    type SessionOptions,
} from './azure/auth';
import { AzureBrowser } from './azure/browser';
import { UiController } from './ui/controller';
import type { OpenDialogOptions, OpenDialogSelection, UiHost } from './ui/host';
import { buildWebviewHtml } from './ui/webviewShell';
import { redact } from './util';

export const SIDEBAR_VIEW_ID = 'sqlFileDetectionTool.sidebar';
export const PANEL_VIEW_TYPE = 'sqlFileDetectionTool.panel';

function webviewOptions(extensionUri: vscode.Uri): vscode.WebviewOptions {
    return {
        enableScripts: true,
        enableCommandUris: false,
        enableForms: false,
        // The webview may only read from the extension's own media folder, so
        // even a bug in URI construction cannot expose a workspace file.
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')],
    };
}

function renderHtml(
    webview: vscode.Webview,
    extensionUri: vscode.Uri,
    surface: 'sidebar' | 'panel',
): string {
    const media = vscode.Uri.joinPath(extensionUri, 'media', 'webview');
    return buildWebviewHtml({
        cspSource: webview.cspSource,
        scriptUri: webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.js')).toString(),
        styleUri: webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.css')).toString(),
        surface,
    });
}

/** {@link UiHost} implemented against the real editor. */
class VsCodeUiHost implements UiHost {
    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly output: vscode.OutputChannel,
        private readonly revealPanel: () => Promise<void>,
    ) {}

    get version(): string {
        const packaged = this.context.extension?.packageJSON as { version?: string } | undefined;
        return packaged?.version ?? '0.0.0';
    }

    workspaceFolders(): readonly string[] {
        return (vscode.workspace.workspaceFolders ?? [])
            .filter((folder) => folder.uri.scheme === 'file')
            .map((folder) => folder.uri.fsPath);
    }

    async showOpenDialog(
        options: OpenDialogOptions,
    ): Promise<readonly OpenDialogSelection[] | undefined> {
        const picked = await vscode.window.showOpenDialog({
            canSelectFiles: options.files,
            canSelectFolders: options.folders,
            canSelectMany: options.many,
            openLabel: 'Analyze',
            title: options.title,
            defaultUri: options.defaultPath ? vscode.Uri.file(options.defaultPath) : undefined,
            filters: options.extensions ? { 'Data files': [...options.extensions] } : undefined,
        });
        if (!picked || picked.length === 0) {
            return undefined;
        }
        const local = picked.filter((uri) => uri.scheme === 'file');
        if (local.length === 0) {
            this.showWarning(
                'Only files on the local filesystem can be analysed natively. Download a copy first.',
            );
            return undefined;
        }
        return Promise.all(
            local.map(async (uri) => ({
                path: uri.fsPath,
                isDirectory:
                    ((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.Directory) !== 0,
            })),
        );
    }

    async pickWorkspaceFolder(folders: readonly string[]): Promise<string | undefined> {
        const selected = await vscode.window.showQuickPick(
            folders.map((folder) => ({ label: path.basename(folder) || folder, description: folder })),
            { placeHolder: 'Select a workspace folder to analyze', matchOnDescription: true },
        );
        return selected?.description;
    }

    async copyToClipboard(text: string): Promise<void> {
        await vscode.env.clipboard.writeText(text);
    }

    async openUntitledDocument(content: string, languageId: string): Promise<void> {
        const document = await vscode.workspace.openTextDocument({ content, language: languageId });
        await vscode.window.showTextDocument(document, { preview: false });
    }

    async openExternal(url: string): Promise<boolean> {
        return vscode.env.openExternal(vscode.Uri.parse(url, true));
    }

    async saveTextFile(suggestedName: string, content: string): Promise<string | undefined> {
        const folders = vscode.workspace.workspaceFolders ?? [];
        const target = await vscode.window.showSaveDialog({
            title: 'Export generated SQL',
            defaultUri:
                folders.length > 0
                    ? vscode.Uri.joinPath(folders[0].uri, suggestedName)
                    : undefined,
            filters: { 'SQL script': ['sql'] },
        });
        if (!target) {
            return undefined;
        }
        await vscode.workspace.fs.writeFile(target, Buffer.from(content, 'utf8'));
        const document = await vscode.workspace.openTextDocument(target);
        await vscode.window.showTextDocument(document, { preview: false });
        return target.fsPath;
    }

    showInformation(message: string): void {
        void vscode.window.showInformationMessage(`SQL File Detection Tool: ${message}`);
    }

    showWarning(message: string): void {
        void vscode.window.showWarningMessage(`SQL File Detection Tool: ${message}`);
    }

    showError(message: string): void {
        void vscode.window.showErrorMessage(`SQL File Detection Tool: ${message}`);
    }

    log(message: string): void {
        this.output.appendLine(redact(message));
    }

    getPreference<T>(key: string, fallback: T, scope?: 'workspace'): T {
        const state = scope === 'workspace' ? this.context.workspaceState : this.context.globalState;
        return state.get<T>(`native.${key}`, fallback);
    }

    async setPreference(key: string, value: unknown, scope?: 'workspace'): Promise<void> {
        const state = scope === 'workspace' ? this.context.workspaceState : this.context.globalState;
        await state.update(`native.${key}`, value);
    }

    async openPanel(): Promise<void> {
        await this.revealPanel();
    }

    now(): number {
        return Date.now();
    }
}

/** One webview bound to the shared store. */
class Surface implements vscode.Disposable {
    private readonly disposables: vscode.Disposable[] = [];

    constructor(
        webview: vscode.Webview,
        extensionUri: vscode.Uri,
        surface: 'sidebar' | 'panel',
        store: AppStateStore,
        onMessage: (raw: unknown) => void,
    ) {
        webview.options = webviewOptions(extensionUri);
        webview.html = renderHtml(webview, extensionUri, surface);
        const unsubscribe = store.subscribe((snapshot) => {
            void webview.postMessage({ type: 'state', state: snapshot });
        });
        this.disposables.push(webview.onDidReceiveMessage(onMessage), {
            dispose: unsubscribe,
        });
    }

    dispose(): void {
        for (const disposable of this.disposables.splice(0)) {
            disposable.dispose();
        }
    }
}

/**
 * Owns the store, the controller, and both webviews.
 *
 * Everything the extension entry point needs is a method here, so `activate`
 * stays a list of command registrations.
 */
export class NativeUi implements vscode.Disposable, vscode.WebviewViewProvider {
    readonly store: AppStateStore;
    readonly controller: UiController;
    private readonly host: VsCodeUiHost;
    private readonly disposables: vscode.Disposable[] = [];
    private viewSubscriptions: vscode.Disposable[] = [];
    private view: vscode.WebviewView | undefined;
    private viewSurface: Surface | undefined;
    private panel: vscode.WebviewPanel | undefined;
    private panelSurface: Surface | undefined;
    private panelOpenFromActivityBarPending = false;
    private firstRenderLogged = false;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly output: vscode.OutputChannel,
        /** Monotonic activation timestamp, for the first-render measurement. */
        private readonly activatedAtMs: number,
    ) {
        this.host = new VsCodeUiHost(context, output, () => this.openPanel());
        this.store = new AppStateStore({
            version:
                (context.extension?.packageJSON as { version?: string } | undefined)?.version ??
                '0.0.0',
            workspaceFolders: this.host.workspaceFolders(),
            platform: vscode.workspace
                .getConfiguration('sqlFileDetectionTool')
                .get<string>('defaultPlatform', 'azure_sql_db') as never,
        });
        const authentication = new MicrosoftAuthentication(
            async (
                providerId: 'microsoft',
                scopes: readonly string[],
                options: SessionOptions,
            ): Promise<AuthenticationSession | undefined> =>
                vscode.authentication.getSession(providerId, scopes, options),
        );
        const azure = new AzureBrowser({ authentication });
        this.controller = new UiController(this.host, this.store, {
            azure,
        });
        this.disposables.push(
            vscode.workspace.onDidChangeWorkspaceFolders(() => {
                this.controller.refreshWorkspace();
            }),
            vscode.authentication.onDidChangeSessions((event) => {
                if (event.provider.id === 'microsoft') {
                    void this.controller.authenticationChanged();
                }
            }),
        );
    }

    // -- WebviewViewProvider -------------------------------------------------

    async resolveWebviewView(view: vscode.WebviewView): Promise<void> {
        this.disposeViewSubscriptions();
        this.view = view;
        this.viewSurface?.dispose();
        this.viewSurface = new Surface(
            view.webview,
            this.context.extensionUri,
            'sidebar',
            this.store,
            (raw) => this.onMessage(raw),
        );
        this.viewSubscriptions.push(
            view.onDidChangeVisibility(() => {
                if (view.visible) {
                    void this.openPanelFromActivityBar(view);
                }
            }),
            view.onDidDispose(() => {
                if (this.view === view) {
                    this.viewSurface?.dispose();
                    this.viewSurface = undefined;
                    this.view = undefined;
                }
                this.disposeViewSubscriptions();
            }),
        );
        if (view.visible) {
            await this.openPanelFromActivityBar(view);
        }
    }

    private usesEditorByDefault(): boolean {
        return (
            vscode.workspace
                .getConfiguration('sqlFileDetectionTool')
                .get<'editor' | 'sidebar'>('defaultView', 'editor') !== 'sidebar'
        );
    }

    /** Open the configured primary surface. */
    async openDefault(): Promise<void> {
        if (this.usesEditorByDefault()) {
            await this.openPanel();
            return;
        }
        await this.revealSidebar();
    }

    /** Focus the Activity Bar view when the user explicitly opts into it. */
    private async revealSidebar(): Promise<void> {
        if (this.view) {
            this.view.show?.(true);
            return;
        }
        await vscode.commands.executeCommand(`${SIDEBAR_VIEW_ID}.focus`);
    }

    /**
     * Treat the Activity Bar icon as an editor launcher by default.
     *
     * The registered view still renders so users who select the sidebar setting
     * retain the complete alternate surface. In editor mode, the panel is ready
     * before the primary sidebar is closed, avoiding an empty intermediate UI.
     */
    private async openPanelFromActivityBar(view: vscode.WebviewView): Promise<void> {
        if (
            !this.usesEditorByDefault() ||
            !view.visible ||
            this.view !== view ||
            this.panelOpenFromActivityBarPending
        ) {
            return;
        }
        this.panelOpenFromActivityBarPending = true;
        try {
            await this.openPanel();
        } catch (error) {
            const message = redact(error instanceof Error ? error.message : String(error));
            this.host.log(`Could not open the editor panel from the Activity Bar: ${message}`);
            this.host.showError(`Could not open the editor panel: ${message}`);
            return;
        } finally {
            this.panelOpenFromActivityBarPending = false;
        }

        if (this.view === view && view.visible) {
            try {
                await vscode.commands.executeCommand('workbench.action.closeSidebar');
            } catch (error) {
                this.host.log(
                    `Editor panel opened, but the sidebar could not close: ${redact(
                        error instanceof Error ? error.message : String(error),
                    )}`,
                );
            }
        }
    }

    async openPanel(): Promise<void> {
        if (this.panel) {
            this.panel.reveal(vscode.ViewColumn.Active, false);
            return;
        }
        this.panel = vscode.window.createWebviewPanel(
            PANEL_VIEW_TYPE,
            'SQL File Detection Tool',
            vscode.ViewColumn.Active,
            { ...webviewOptions(this.context.extensionUri), retainContextWhenHidden: true },
        );
        this.panelSurface = new Surface(
            this.panel.webview,
            this.context.extensionUri,
            'panel',
            this.store,
            (raw) => this.onMessage(raw),
        );
        this.panel.onDidDispose(() => {
            this.panelSurface?.dispose();
            this.panelSurface = undefined;
            this.panel = undefined;
        });
    }

    // -- commands ------------------------------------------------------------

    async analyzePath(target: string, isDirectory: boolean): Promise<void> {
        await this.openDefault();
        await this.controller.analyzePath(target, isDirectory);
    }

    // -- plumbing ------------------------------------------------------------

    /**
     * Route one untrusted webview message.
     *
     * Validation lives in the controller so the sidebar and the panel cannot
     * diverge on what they accept; this only records the first render.
     */
    private onMessage(raw: unknown): void {
        if (
            !this.firstRenderLogged &&
            typeof raw === 'object' &&
            raw !== null &&
            (raw as { type?: unknown }).type === 'ready'
        ) {
            this.firstRenderLogged = true;
            this.output.appendLine(
                `Native interface rendered ${Math.round(
                    Date.now() - this.activatedAtMs,
                )} ms after activation.`,
            );
        }
        void this.controller.handle(raw);
    }

    dispose(): void {
        this.disposeViewSubscriptions();
        for (const disposable of this.disposables.splice(0)) {
            disposable.dispose();
        }
        this.viewSurface?.dispose();
        this.panelSurface?.dispose();
        this.panel?.dispose();
        void this.controller.dispose();
        this.store.dispose();
    }

    private disposeViewSubscriptions(): void {
        for (const disposable of this.viewSubscriptions.splice(0)) {
            disposable.dispose();
        }
    }
}
