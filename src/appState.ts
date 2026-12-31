/**
 * The single shared model behind every native surface.
 *
 * Both the Activity Bar {@link vscode.WebviewViewProvider} and the wider editor
 * panel render this one store, so the two can never diverge: a change made in
 * the sidebar is visible in the panel on the next frame and vice versa.
 *
 * The store also owns the *file registry*, which is the security-relevant half
 * of this module. The renderer is never given a filesystem path; it is given an
 * opaque id that the host minted, and only the host can turn that id back into
 * an absolute path plus the allowed root it must be contained by. That makes it
 * structurally impossible for the webview to widen the analysis root.
 *
 * Nothing here imports `vscode`.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import type {
    FileMetadata,
    NativeSupport,
    PreviewResult,
    SupportedFormat,
    TargetPlatform,
} from './native';
import { DEFAULT_TARGET_PLATFORM, PLATFORM_LABELS, PLATFORMS, resolveWithinRoot } from './native';
import { statementDocumentation } from './documentation';
import {
    folderProfileFor,
    parserOptionsFor,
    polyBaseGuidance,
    sourceReadiness,
} from './quickAnalyze';
import type {
    AppStateSnapshot,
    FileEntry,
    Limitation,
    UiTab,
} from './protocol';
import {
    credentialWizardState,
    normalizeDataSourceType,
} from './native';
import { CLOSED_AZURE_BROWSER_STATE } from './azure/types';
import { DEFAULT_FILE_SETTINGS, FileSettingsHistory, type FileSettings } from './fileSettings';

/** Everything the host knows about one listed file. */
export interface RegisteredFile {
    readonly id: string;
    /** Absolute path. Never leaves the extension host. */
    readonly absolutePath: string;
    /** Root the analysis of this file is confined to. Host-chosen. */
    readonly allowedRoot: string;
    readonly entry: FileEntry;
    /** Hash of the validated canonical path. Host-only, never a renderer handle. */
    readonly settingsIdentity?: string;
}

/** Default preview row count. Bounded again on every request. */
export const DEFAULT_PREVIEW_ROWS = 25;

function settingsIdentityOf(canonicalPath: string): string {
    return crypto.createHash('sha256')
        .update(process.platform === 'win32' ? canonicalPath.toLowerCase() : canonicalPath)
        .digest('hex');
}

export interface AppStateOptions {
    readonly version: string;
    readonly platform?: TargetPlatform;
    readonly activeTab?: UiTab;
    readonly formats?: readonly SupportedFormat[];
    /** Workspace folders, used to build relative display labels. */
    readonly workspaceFolders?: readonly string[];
}

function initialSnapshot(options: AppStateOptions): AppStateSnapshot {
    const platform = options.platform ?? DEFAULT_TARGET_PLATFORM;
    const dataSourceType = normalizeDataSourceType(null, platform);
    const credentialSetup = credentialWizardState(platform, dataSourceType, null);
    return {
        version: options.version,
        platform,
        platforms: PLATFORMS.map((id) => ({ id, label: PLATFORM_LABELS[id] })),
        sourceMode: 'local',
        activeTab: options.activeTab ?? 'preview',
        fileFilter: '',
        files: [],
        selectedFileId: null,
        sourceLabel: null,
        locationLabel: null,
        sqlSource: { name: '', url: '', nameError: '', urlError: '' },
        previewSqlTypes: {},
        sqlDocumentation: {},
        locationTitle: null,
        hasWorkspaceFolder: Boolean(options.workspaceFolders?.length),
        hasRetainedLocalSource: false,
        metadata: null,
        preview: null,
        statements: null,
        ...DEFAULT_FILE_SETTINGS,
        dataSourceType,
        authMethod: credentialSetup.authMethod,
        storageGoal: 'create_external_table',
        credentialSetup,
        storageUrl: '',
        azureFolderPreview: null,
        remoteSchema: null,
        remoteAnalyzable: false,
        sourceKind: 'local',
        folderProfile: null,
        quickAnalyze: {
            options: [],
            source: sourceReadiness({
                sourceKind: 'local',
                storageUrl: '',
                fileName: '',
                fileType: 'unknown',
                dataSource: 'MyDataSource',
                credentialName: '',
                formatName: '',
                authMethod: '',
                platform: options.platform ?? DEFAULT_TARGET_PLATFORM,
                selectedStatement: 'openrowset',
            }),
            folderProfile: null,
            selectedStatement: 'openrowset',
            documentation: statementDocumentation(
                'openrowset',
                options.platform ?? DEFAULT_TARGET_PLATFORM,
            ),
            polybase: polyBaseGuidance(
                options.platform ?? DEFAULT_TARGET_PLATFORM,
                'openrowset',
            ),
        },
        canUndoSettings: false,
        settingsRevision: 0,
        importProfiles: [],
        recommendedSqlTypes: {},
        previewRows: DEFAULT_PREVIEW_ROWS,
        busy: false,
        progress: null,
        error: null,
        notice: null,
        limitation: null,
        formats: options.formats ?? [],
        lastAnalysisMs: null,
        azure: CLOSED_AZURE_BROWSER_STATE,
    };
}

/**
 * Build the label the renderer shows for *absolutePath*.
 *
 * Preference order is workspace-relative, then the file name prefixed by its
 * immediate parent. An absolute path is never returned, because the renderer
 * has no use for one and leaking a home directory (which frequently contains a
 * user name) into a rendered document is gratuitous.
 */
export function displayLabel(
    absolutePath: string,
    workspaceFolders: readonly string[] = [],
): { label: string; folderLabel: string } {
    const resolved = path.resolve(absolutePath);
    for (const folder of workspaceFolders) {
        const root = path.resolve(folder);
        const relative = path.relative(root, resolved);
        if (
            relative !== '' &&
            !relative.startsWith(`..${path.sep}`) &&
            relative !== '..' &&
            !path.isAbsolute(relative)
        ) {
            const parts = relative.split(path.sep);
            return {
                label: parts[parts.length - 1],
                folderLabel: parts.slice(0, -1).join('/'),
            };
        }
    }
    return {
        label: path.basename(resolved),
        folderLabel: path.basename(path.dirname(resolved)),
    };
}

export type StateListener = (snapshot: AppStateSnapshot) => void;

/**
 * Mutable state plus the file registry.
 *
 * `update` replaces named fields and notifies every subscriber with a fresh
 * frozen snapshot, so a renderer can never hold a live reference to host state.
 */
export class AppStateStore {
    private snapshot: AppStateSnapshot;
    private readonly listeners = new Set<StateListener>();
    private readonly registry = new Map<string, RegisteredFile>();
    /** Settings identities validated this session, keyed by listed path. */
    private readonly knownIdentities = new Map<string, string>();
    private readonly fileSettings = new FileSettingsHistory();
    private workspaceFolders: readonly string[];

    constructor(private readonly options: AppStateOptions) {
        this.workspaceFolders = options.workspaceFolders ?? [];
        this.snapshot = Object.freeze(initialSnapshot(options));
    }

    get state(): AppStateSnapshot {
        return this.snapshot;
    }

    setWorkspaceFolders(folders: readonly string[]): void {
        this.workspaceFolders = folders.slice();
        const hasWorkspaceFolder = folders.length > 0;
        if (hasWorkspaceFolder !== this.snapshot.hasWorkspaceFolder) {
            this.update({ hasWorkspaceFolder });
        }
    }

    subscribe(listener: StateListener): () => void {
        this.listeners.add(listener);
        listener(this.snapshot);
        return () => {
            this.listeners.delete(listener);
        };
    }

    update(patch: Partial<AppStateSnapshot>): AppStateSnapshot {
        const next = { ...this.snapshot, ...patch };
        const credentialSetup = credentialWizardState(
            next.platform,
            next.dataSourceType,
            next.authMethod,
        );
        this.snapshot = Object.freeze({
            ...next,
            dataSourceType: credentialSetup.dataSourceType,
            authMethod: credentialSetup.authMethod,
            credentialSetup,
        });
        for (const listener of [...this.listeners]) {
            listener(this.snapshot);
        }
        return this.snapshot;
    }

    /** Clear everything derived from a file, keeping user-entered options. */
    clearSelection(): void {
        this.update({
            selectedFileId: null,
            sourceLabel: null,
            locationLabel: null,
            locationTitle: null,
            metadata: null,
            preview: null,
            statements: null,
            azureFolderPreview: null,
            remoteSchema: null,
            columnOverrides: {},
            recommendedSqlTypes: {},
            previewSqlTypes: {},
            parserOverrides: {},
            canUndoSettings: false,
            settingsRevision: this.snapshot.settingsRevision + 1,
            limitation: null,
            lastAnalysisMs: null,
        });
    }

    /**
     * Replace the file list.
     *
     * Ids are random rather than derived from the path, so an id cannot be
     * guessed or forged by a renderer that knows (or can brute force) a
     * filename, and a stale id from a previous listing stops resolving.
     */
    setFiles(
        files: ReadonlyArray<{
            absolutePath: string;
            allowedRoot: string;
            fileType: string;
            sizeBytes: number;
            nativeSupport: NativeSupport;
            isDirectory: boolean;
        }>,
    ): readonly FileEntry[] {
        this.registry.clear();
        const entries: FileEntry[] = [];
        const roots = new Set(files.map((file) => path.resolve(file.allowedRoot)));
        for (const file of files) {
            const id = crypto.randomBytes(12).toString('hex');
            let { label, folderLabel } = displayLabel(
                file.absolutePath,
                this.workspaceFolders,
            );
            const absolutePath = path.resolve(file.absolutePath);
            const allowedRoot = path.resolve(file.allowedRoot);
            const relative = path.relative(allowedRoot, absolutePath);
            if (
                relative === ''
                || (
                    !relative.startsWith(`..${path.sep}`)
                    && relative !== '..'
                    && !path.isAbsolute(relative)
                )
            ) {
                label = path.basename(absolutePath);
                const relativeFolder =
                    relative === '' || path.dirname(relative) === '.'
                        ? ''
                        : path.dirname(relative).split(path.sep).join('/');
                folderLabel =
                    roots.size > 1
                        ? [path.basename(allowedRoot), relativeFolder]
                            .filter(Boolean)
                            .join('/')
                        : relativeFolder;
            }
            const entry: FileEntry = {
                id,
                label,
                folderLabel,
                fileType: file.fileType,
                sizeBytes: file.sizeBytes,
                nativeSupport: file.nativeSupport,
                isDirectory: file.isDirectory,
            };
            this.registry.set(id, {
                id,
                absolutePath,
                allowedRoot,
                entry,
            });
            entries.push(entry);
        }
        this.update({ files: entries });
        return entries;
    }

    /** Resolve a renderer-supplied id, or `undefined` when it is unknown. */
    lookup(fileId: string): RegisteredFile | undefined {
        return this.registry.get(fileId);
    }

    /** Validate containment before a local path can become a settings identity. */
    async identifyFile(fileId: string): Promise<RegisteredFile | undefined> {
        const file = this.lookup(fileId);
        if (!file) {
            return undefined;
        }
        const reference = await resolveWithinRoot(file.absolutePath, file.allowedRoot);
        const current = this.lookup(fileId);
        // Concurrent validation may enrich the handle, but not replace its listing entry.
        if (!current || current.entry !== file.entry) {
            return undefined;
        }
        const canonical = path.normalize(reference.realPath);
        const settingsIdentity = settingsIdentityOf(canonical);
        this.knownIdentities.set(path.normalize(current.absolutePath), settingsIdentity);
        if (current.settingsIdentity === settingsIdentity) {
            return current;
        }
        const identified = { ...current, settingsIdentity };
        this.registry.set(fileId, identified);
        return identified;
    }

    /**
     * A read-only handle for a file that can no longer be validated (for
     * example, deleted since listing). Its settings identity comes from the
     * listed path, so saved settings such as an explicit table name still
     * apply when reporting it; it is never registered or written through.
     */
    async unresolvedFile(fileId: string): Promise<RegisteredFile | undefined> {
        const file = this.lookup(fileId);
        if (!file) {
            return undefined;
        }
        if (file.settingsIdentity) {
            return file;
        }
        const known = this.knownIdentities.get(path.normalize(file.absolutePath));
        if (known) {
            return { ...file, settingsIdentity: known };
        }
        // Resolve the surviving parent so links match identifyFile's real path.
        const parent = await fs.promises.realpath(path.dirname(file.absolutePath))
            .catch(() => path.dirname(file.absolutePath));
        const canonical = path.normalize(path.join(parent, path.basename(file.absolutePath)));
        return { ...file, settingsIdentity: settingsIdentityOf(canonical) };
    }

    settingsFor(file: RegisteredFile, fallback: FileSettings = DEFAULT_FILE_SETTINGS): FileSettings {
        return file.settingsIdentity
            ? this.fileSettings.get(file.settingsIdentity, fallback)
            : fallback;
    }

    rememberSettings(file: RegisteredFile, settings: FileSettings, rememberUndo = true): FileSettings {
        if (!file.settingsIdentity || this.lookup(file.id) !== file) {
            throw new Error('File settings require a current, validated local file.');
        }
        return this.fileSettings.write(file.settingsIdentity, settings, rememberUndo);
    }

    canUndoSettings(file: RegisteredFile): boolean {
        return !!file.settingsIdentity && this.fileSettings.canUndo(file.settingsIdentity);
    }

    undoSettings(file: RegisteredFile): FileSettings | undefined {
        return file.settingsIdentity && this.lookup(file.id) === file
            ? this.fileSettings.undo(file.settingsIdentity)
            : undefined;
    }

    /** Capture host-only file handles before temporarily switching source modes. */
    snapshotFiles(): readonly RegisteredFile[] {
        return [...this.registry.values()];
    }

    /** Restore trusted host-only file handles without exposing paths to the renderer. */
    restoreFiles(files: readonly RegisteredFile[]): void {
        this.registry.clear();
        for (const file of files) {
            this.registry.set(file.id, file);
        }
        this.update({ files: files.map((file) => file.entry) });
    }

    /** The currently selected file, if any. */
    get selected(): RegisteredFile | undefined {
        const id = this.snapshot.selectedFileId;
        return id ? this.registry.get(id) : undefined;
    }

    /** Reset to a pristine model, e.g. on disconnect or deactivate. */
    reset(): void {
        this.registry.clear();
        this.fileSettings.clear();
        this.snapshot = Object.freeze({
            ...initialSnapshot(this.options),
            platform: this.snapshot.platform,
            formats: this.snapshot.formats,
        });
        for (const listener of [...this.listeners]) {
            listener(this.snapshot);
        }
    }

    dispose(): void {
        this.listeners.clear();
        this.registry.clear();
        this.fileSettings.clear();
    }
}

/** Metadata-driven limitation text. Kept here so both surfaces agree. */
export function limitationFor(metadata: FileMetadata | null): Limitation | null {
    if (!metadata) {
        return null;
    }
    if (metadata.file_type === 'orc' || metadata.native_support === 'unsupported_native') {
        return {
            code: 'orc_unsupported',
            title: 'The native extension cannot inspect ORC yet',
            detail:
                'ORC stores its schema in a compressed footer with a stripe layout the ' +
                'bundled TypeScript reader does not implement, so the extension will not ' +
                'guess a schema it cannot read. Column names, types and row counts are ' +
                'unavailable; the generated SQL below is a template you must complete.',
            manualWorkaround:
                'If you have separately installed the optional Python command line package, ' +
                'you can run it yourself against this file to obtain a schema. The extension ' +
                'never installs or launches Python on your behalf.',
        };
    }
    if (metadata.file_type === 'rc' || metadata.native_support === 'recognition_only') {
        return {
            code: 'rcfile_recognition_only',
            title: 'RCFile is recognised but not parsed',
            detail:
                'The format is identified from its magic bytes only. No schema, row count ' +
                'or preview is available, and none is invented.',
            manualWorkaround: null,
        };
    }
    return null;
}

/** True when a preview is worth requesting for *metadata*. */
export function supportsPreview(metadata: FileMetadata | null): boolean {
    if (!metadata) {
        return false;
    }
    if (metadata.native_support && metadata.native_support !== 'supported') {
        return false;
    }
    return metadata.file_type !== 'unknown';
}

/** Rebuild the derived Quick Analyze view model after any relevant state change. */
export function quickAnalyzePatch(
    state: AppStateSnapshot,
    metadata: FileMetadata | null,
    folderMetadata: readonly FileMetadata[] = [],
): Pick<AppStateSnapshot, 'folderProfile' | 'quickAnalyze'> {
    const folderProfile = folderProfileFor(folderMetadata);
    const selected = state.quickAnalyze.selectedStatement;
    return {
        folderProfile,
        quickAnalyze: {
            options: parserOptionsFor(metadata, state.parserOverrides),
            source: sourceReadiness({
                sourceKind: state.sourceKind,
                storageUrl: state.storageUrl,
                fileName: metadata?.file_name ?? '',
                fileType: metadata?.file_type ?? 'unknown',
                dataSource: state.dataSource,
                credentialName: state.credentialName,
                formatName: state.formatName,
                metadata: metadata
                    ? { ...metadata, parser_overrides: { ...state.parserOverrides } }
                    : null,
                authMethod: state.authMethod,
                platform: state.platform,
                selectedStatement: selected,
            }),
            folderProfile,
            selectedStatement: selected,
            documentation: statementDocumentation(selected, state.platform),
            polybase: polyBaseGuidance(state.platform, selected),
        },
    };
}

export type { AppStateSnapshot, PreviewResult };
