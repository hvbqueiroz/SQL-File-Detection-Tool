/**
 * Helpers shared by every multi-file export path (the UI's "Export All" and
 * {@link NativeAnalysisService.generateMultiFileScript}).
 *
 * Concatenating per-file complete scripts has two failure modes that a plain
 * name-based dedup hides:
 *
 *   * two files can resolve to the same destination table (`north/sales.csv`
 *     and `south/sales.csv` both default to `[dbo].[sales]`), so the guarded
 *     CREATE silently keeps the first and both loads land in one table;
 *   * two files can declare a same-named prerequisite (credential, data source
 *     or file format) with different definitions. Only the first is created,
 *     so every statement of the later file would run against the wrong one.
 */

import * as path from 'path';

import { affixedIdentifier, cleanIdentifier, splitGoBatches, sqlComment } from './escaping';
import { deduplicateSharedPrerequisites } from './generator';

/**
 * The deepest directory containing every directory in *directories*, or null
 * when they share no root (different Windows drives or UNC shares), where no
 * relative layout between them exists.
 */
export function commonDirectory(directories: readonly string[]): string | null {
    const caseInsensitive = process.platform === 'win32';
    const split = directories.map((directory) => path.resolve(directory).split(path.sep));
    const first = split[0] ?? [];
    let length = first.length;
    for (const parts of split.slice(1)) {
        let shared = 0;
        while (
            shared < Math.min(length, parts.length)
            && (caseInsensitive
                ? parts[shared]!.toLowerCase() === first[shared]!.toLowerCase()
                : parts[shared] === first[shared])
        ) {
            shared += 1;
        }
        length = shared;
    }
    // A UNC root is `\\server\share`, i.e. the first four split parts.
    const unc = first.length > 1 && first[0] === '' && first[1] === '';
    if (length === 0 || (unc && length < 4)) {
        return null;
    }
    const common = first.slice(0, length).join(path.sep);
    return common === '' || common.endsWith(':') ? `${common}${path.sep}` : common;
}

/**
 * True for a bare storage endpoint such as `https://acct.blob.core.windows.net/`.
 *
 * Its path names no container, so appending a file name would turn the file
 * into the container. Scheme forms that carry the container in the authority
 * (`abs://container@host/`) are folders and are not rootless.
 */
export function isRootlessStorageUrl(urlWithoutQuery: string): boolean {
    // Only HTTP endpoints name the container in the path; s3://bucket/,
    // azure://container/ and abs://container@host/ carry it in the authority.
    const match = /^https?:\/\/([^/]+)(\/.*)?$/i.exec(urlWithoutQuery);
    if (!match) {
        return false;
    }
    return (match[2] ?? '').replace(/\/+$/, '') === '';
}

/** SQL Server's `sysname` limit. */
export const MAX_SQL_IDENTIFIER_LENGTH = 128;

/** The generator names a file's external table `ext_<table>`. */
const EXTERNAL_TABLE_PREFIX = 'ext_';

/** Fabric loads stage through `stg_<table>`. */
const STAGING_TABLE_PREFIX = 'stg_';

/** Longest regular table name whose external table still fits in `sysname`. */
const MAX_EXPORT_TABLE_NAME_LENGTH = MAX_SQL_IDENTIFIER_LENGTH - EXTERNAL_TABLE_PREFIX.length;

// ---------------------------------------------------------------------------
// Destination table names
// ---------------------------------------------------------------------------

/** The table name inputs for one file in a multi-file export. */
export interface ExportTableRequest {
    readonly schemaName: string;
    /** The name derived from the file name when nothing explicit was set. */
    readonly derivedName: string;
    /** A name the user chose explicitly, or null to use the derived one. */
    readonly explicitName?: string | null;
    /** The file's directory relative to the export root, `/`-separated. */
    readonly relativeDirectory?: string;
}

export type ExportTableAssignment =
    | { readonly tableName: string; readonly renamed: boolean; readonly conflictWith: null }
    | { readonly tableName: null; readonly renamed: false; readonly conflictWith: number };

function fitName(base: string, suffix = ''): string {
    return `${base.slice(0, Math.max(1, MAX_EXPORT_TABLE_NAME_LENGTH - suffix.length))}${suffix}`;
}

/**
 * Give every file in an export its own destination table.
 *
 * Explicit names are honoured as typed (after the generator's own cleaning).
 * A later explicit name that collides with an earlier one cannot be renamed
 * behind the user's back, so it is reported through `conflictWith` (the index
 * of the earlier file) and the caller must skip that file. Derived names are
 * disambiguated deterministically: files sharing a derived name are prefixed
 * with their relative directory, and a numeric suffix settles anything left.
 * Names compare case-insensitively, matching SQL Server's default collation,
 * and each file also reserves its `ext_<table>` external table name.
 */
export function assignExportTableNames(
    requests: readonly ExportTableRequest[],
): ExportTableAssignment[] {
    const owners = new Map<string, number>();
    // Reserve the identifiers the generator actually emits: the external
    // table name is truncated to `sysname`, so two long names differing only
    // at the end would otherwise share one `ext_` table. The `stg_` staging
    // table (Fabric loads) is reserved for the same reason.
    const keysFor = (schema: string, name: string): string[] => {
        const scope = schema.toUpperCase();
        return [
            name,
            affixedIdentifier(name, EXTERNAL_TABLE_PREFIX, ''),
            affixedIdentifier(name, STAGING_TABLE_PREFIX, ''),
        ].map((value) => `${scope}|${value.toUpperCase()}`);
    };
    const ownerOf = (schema: string, name: string): number | undefined =>
        keysFor(schema, name).map((key) => owners.get(key)).find((owner) => owner !== undefined);
    const claim = (schema: string, name: string, index: number): void =>
        keysFor(schema, name).forEach((key) => owners.set(key, index));

    const assignments: Array<ExportTableAssignment | undefined> = requests.map(() => undefined);
    requests.forEach((request, index) => {
        if (!request.explicitName) {
            return;
        }
        const name = cleanIdentifier(request.explicitName);
        const owner = ownerOf(request.schemaName, name);
        if (owner !== undefined) {
            assignments[index] = { tableName: null, renamed: false, conflictWith: owner };
            return;
        }
        claim(request.schemaName, name, index);
        assignments[index] = { tableName: name, renamed: false, conflictWith: null };
    });

    const groupSizes = new Map<string, number>();
    const groupKey = (request: ExportTableRequest): string =>
        `${request.schemaName.toUpperCase()}|${cleanIdentifier(request.derivedName).toUpperCase()}`;
    requests.forEach((request) => {
        if (!request.explicitName) {
            groupSizes.set(groupKey(request), (groupSizes.get(groupKey(request)) ?? 0) + 1);
        }
    });

    requests.forEach((request, index) => {
        if (request.explicitName) {
            return;
        }
        const derived = fitName(cleanIdentifier(request.derivedName));
        const directory = (request.relativeDirectory ?? '')
            .split(/[\\/]+/)
            .filter((segment) => segment !== '' && segment !== '.')
            .join('_');
        const prefixed = directory
            ? fitName(cleanIdentifier(`${directory}_${derived}`))
            : null;
        const candidates = (groupSizes.get(groupKey(request)) ?? 0) > 1 && prefixed
            ? [prefixed, derived]
            : [derived, ...(prefixed ? [prefixed] : [])];
        let chosen = candidates.find((name) => ownerOf(request.schemaName, name) === undefined);
        const base = candidates[0]!;
        for (let suffix = 2; chosen === undefined; suffix += 1) {
            const name = fitName(base, `_${suffix}`);
            if (ownerOf(request.schemaName, name) === undefined) {
                chosen = name;
            }
        }
        claim(request.schemaName, chosen, index);
        assignments[index] = {
            tableName: chosen,
            renamed: chosen.toUpperCase() !== cleanIdentifier(request.derivedName).toUpperCase(),
            conflictWith: null,
        };
    });
    return assignments as ExportTableAssignment[];
}

// ---------------------------------------------------------------------------
// Shared prerequisites
// ---------------------------------------------------------------------------

/** Shared prerequisite definitions already emitted by one multi-file export. */
export interface PrerequisiteLedger {
    readonly definitions: Map<string, string>;
}

export function createPrerequisiteLedger(): PrerequisiteLedger {
    return { definitions: new Map() };
}

export interface PrerequisiteDedupResult {
    readonly script: string;
    /** Display names of prerequisites that conflict with an earlier file. */
    readonly conflicts: readonly string[];
}

/**
 * Executable text of a batch, so comment-only or layout-only differences are
 * not conflicts. Comments are dropped and whitespace runs collapsed only
 * outside `'...'` literals and `[...]`/`"..."` identifiers, whose content
 * (for example a `' '` versus a non-breaking-space terminator) is significant.
 */
function executableSql(batch: string): string {
    let result = '';
    let pendingSpace = false;
    const emit = (text: string): void => {
        if (pendingSpace && result !== '') {
            result += ' ';
        }
        pendingSpace = false;
        result += text;
    };
    let index = 0;
    while (index < batch.length) {
        const character = batch[index]!;
        if (character === "'" || character === '[' || character === '"') {
            const close = character === '[' ? ']' : character;
            let end = index + 1;
            while (end < batch.length) {
                if (batch[end] === close) {
                    if (batch[end + 1] === close) {
                        end += 2;
                        continue;
                    }
                    break;
                }
                end += 1;
            }
            emit(batch.slice(index, end + 1));
            index = end + 1;
        } else if (character === '-' && batch[index + 1] === '-') {
            while (index < batch.length && batch[index] !== '\n' && batch[index] !== '\r') {
                index += 1;
            }
            pendingSpace = true;
        } else if (character === '/' && batch[index + 1] === '*') {
            let depth = 1;
            index += 2;
            while (index < batch.length && depth > 0) {
                if (batch[index] === '/' && batch[index + 1] === '*') {
                    depth += 1;
                    index += 2;
                } else if (batch[index] === '*' && batch[index + 1] === '/') {
                    depth -= 1;
                    index += 2;
                } else {
                    index += 1;
                }
            }
            pendingSpace = true;
        } else if (/\s/.test(character)) {
            pendingSpace = true;
            index += 1;
        } else {
            emit(character);
            index += 1;
        }
    }
    return result;
}

const SHARED_OBJECT_DISPLAY_NAME =
    /^\s*CREATE\s+(?:DATABASE\s+SCOPED\s+CREDENTIAL|EXTERNAL\s+DATA\s+SOURCE|EXTERNAL\s+FILE\s+FORMAT)\s+(\[(?:[^\]]|\]\])*\]|\S+)/gim;

/** Keys for the shared prerequisite objects created in *batch*. */
function sharedObjectKeys(batch: string): string[] {
    const keys = new Set<string>();
    // Run against an empty set purely to collect the batch's object keys.
    deduplicateSharedPrerequisites(batch, keys);
    return [...keys];
}

/** Comment out a whole script, one `--` per line, so no batch can run. */
export function commentOutScript(script: string): string {
    return script
        .replace(/\s+$/, '')
        .split(/\r\n|\r|\n/)
        .map((line) => (line === '' ? '--' : `-- ${line}`))
        .join('\n');
}

/**
 * Drop one file's shared prerequisite batches that an earlier file already
 * created with an identical definition.
 *
 * When a same-named prerequisite was created earlier with a *different*
 * definition, the file's own statements (the external table using that file
 * format, the BULK INSERT using that data source, ...) would silently run
 * against the earlier object. The whole file is therefore commented out, its
 * conflicting names are returned, and none of its prerequisites are recorded
 * in *ledger*.
 */
export function deduplicateExportPrerequisites(
    script: string,
    ledger: PrerequisiteLedger,
    label?: string,
): PrerequisiteDedupResult {
    const pending = new Map<string, string>();
    const conflicts = new Set<string>();
    const kept: string[] = [];
    for (const batch of splitGoBatches(script)) {
        const keys = sharedObjectKeys(batch);
        if (keys.length === 0) {
            kept.push(batch);
            continue;
        }
        const definition = executableSql(batch);
        const prior = keys.map((key) => pending.get(key) ?? ledger.definitions.get(key));
        if (prior.every((existing) => existing === definition)) {
            kept.push(
                '-- Skipped: the shared prerequisite object(s) in this batch\n' +
                    '-- are already created earlier in this export.',
            );
            continue;
        }
        if (prior.some((existing) => existing !== undefined && existing !== definition)) {
            const names = [...batch.matchAll(SHARED_OBJECT_DISPLAY_NAME)]
                .map((match) => match[1] ?? '')
                .filter(Boolean);
            (names.length > 0 ? names : ['a shared object']).forEach((name) => conflicts.add(name));
            continue;
        }
        keys.forEach((key) => pending.set(key, definition));
        kept.push(batch);
    }
    if (conflicts.size > 0) {
        const names = [...conflicts];
        return {
            script: [
                `-- CONFLICT: ${sqlComment(names.join(', '))} was already created earlier in this export`,
                '-- with a different definition. Every statement for',
                `-- ${label ? sqlComment(label) : 'this file'} is commented out so it cannot run against that`,
                '-- other definition; give it a unique name and export again.',
                commentOutScript(script),
            ].join('\n'),
            conflicts: names,
        };
    }
    pending.forEach((definition, key) => ledger.definitions.set(key, definition));
    return { script: kept.join('\nGO\n'), conflicts: [] };
}
