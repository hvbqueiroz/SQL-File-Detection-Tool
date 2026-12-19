import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { CancellationError } from '../native/errors';
import { sqlSourceFileType } from '../native/detector';
import { urlparse } from '../native/sql/storage';
import {
    MAX_PUBLIC_CONTAINER_URL_LENGTH,
    azurePublicStorageAccountName,
    validBlobPath,
    validContainerName,
} from './locations';
import type { PublicStorageFetch } from './storageClient';

export const MAX_REMOTE_FILE_BYTES = 256 * 1024 * 1024;
export const REMOTE_FILE_TIMEOUT_MS = 300_000;
const REMOTE_TEMP_PREFIX = 'sqlfdt-remote-';
const MAX_LOCAL_NAME_LENGTH = 120;
const ANALYZABLE_TYPES = new Set(['csv', 'text', 'json', 'parquet']);

export const PRIVATE_STORAGE_GUIDANCE =
    'Remote analysis currently supports public containers; download the file and analyze it locally for private storage.';

export type RemoteFileErrorKind = 'invalidLocation' | 'notPublic' | 'notFound' | 'tooLarge' | 'transfer' | 'timeout';

export class RemoteFileError extends Error {
    constructor(public readonly kind: RemoteFileErrorKind, message: string) {
        super(message);
        this.name = 'RemoteFileError';
    }
}

/** One anonymous-readable Azure blob, normalized to its HTTPS Blob endpoint. */
export interface RemoteFileLocation {
    readonly accountName: string;
    readonly blobHost: string;
    readonly container: string;
    readonly blobPath: string;
    readonly fileName: string;
    readonly url: string;
}

export interface RemoteFileCopy {
    readonly directory: string;
    readonly filePath: string;
    readonly sizeBytes: number;
    readonly location: RemoteFileLocation;
}

export interface RemoteDownloadOptions {
    readonly fetchImpl?: PublicStorageFetch;
    readonly signal?: AbortSignal;
    readonly maxBytes?: number;
    readonly timeoutMs?: number;
    readonly tempRoot?: string;
}

function invalidLocation(reason: string): RemoteFileError {
    return new RemoteFileError(
        'invalidLocation',
        `${reason} Remote analysis needs one file in a public Azure Blob or Data Lake container, for example https://account.blob.core.windows.net/container/folder/file.parquet. Credentials, ports, query strings (including SAS), and fragments are not accepted.`,
    );
}

function decodeOnce(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        throw invalidLocation('The URL contains malformed percent-encoding.');
    }
}

/**
 * Canonicalize a stored storage URL to the anonymous HTTPS Blob endpoint of one file.
 * Throws `RemoteFileError` for anything that is not a single public-cloud blob.
 */
export function parseRemoteFileUrl(value: string): RemoteFileLocation {
    const raw = value.trim();
    if (
        raw.length === 0
        || raw.length > MAX_PUBLIC_CONTAINER_URL_LENGTH
        // eslint-disable-next-line no-control-regex -- check before URL parsers discard controls
        || /[\\\u0000-\u001f\u007f-\u009f\u2028\u2029\s]/.test(raw)
    ) {
        throw invalidLocation('The storage URL is empty, too long, or contains unsupported characters.');
    }
    if (/[?#]/.test(raw)) {
        throw invalidLocation('Query strings, SAS tokens, and fragments are not accepted.');
    }
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
        throw invalidLocation('The storage URL must be absolute.');
    }
    const parsed = urlparse(raw);
    const service = parsed.scheme === 'https'
        ? undefined
        : parsed.scheme === 'abs' || parsed.scheme === 'wasb' || parsed.scheme === 'wasbs'
            ? 'blob'
            : parsed.scheme === 'abfs' || parsed.scheme === 'abfss'
                ? 'dfs'
                : null;
    if (service === null) {
        throw invalidLocation('Use an https, abs, abfs(s), or wasb(s) Azure Storage URL.');
    }
    const authority = parsed.netloc.split('@');
    if (authority.length !== (service === undefined ? 1 : 2)) {
        throw invalidLocation('Only the container@account form is accepted before the host.');
    }
    const host = authority[authority.length - 1].toLowerCase();
    const hostService = service
        ?? (azurePublicStorageAccountName(host, 'blob') ? 'blob' : 'dfs');
    const accountName = azurePublicStorageAccountName(host, hostService);
    if (!accountName) {
        throw invalidLocation('The host is not a known Azure public-cloud storage endpoint.');
    }
    const blobHost = hostService === 'dfs'
        ? host.replace(/\.dfs\.(core\.windows\.net|storage\.azure\.net)$/, '.blob.$1')
        : host;
    const segments = parsed.path.replace(/^\//, '').split('/');
    const container = decodeOnce(service === undefined ? segments.shift() ?? '' : authority[0]);
    if (!validContainerName(container)) {
        throw invalidLocation('The container name is not valid.');
    }
    const encodedPath = segments.join('/');
    if (encodedPath === '' || encodedPath.endsWith('/')) {
        throw invalidLocation('The URL names a folder, not a file.');
    }
    const blobPath = encodedPath.split('/').map(decodeOnce).join('/');
    if (!validBlobPath(blobPath) || blobPath.endsWith('/') || blobPath.split('/').some((segment) => segment === '')) {
        throw invalidLocation('The blob path is not valid.');
    }
    const fileName = blobPath.slice(blobPath.lastIndexOf('/') + 1);
    const fileType = sqlSourceFileType(fileName);
    if (!fileType || !ANALYZABLE_TYPES.has(fileType)) {
        throw invalidLocation('Only CSV, text, JSON, and Parquet files can be analyzed remotely.');
    }
    const encodedSegments = blobPath.split('/').map(encodeURIComponent).join('/');
    return {
        accountName,
        blobHost,
        container,
        blobPath,
        fileName,
        url: `https://${blobHost}/${encodeURIComponent(container)}/${encodedSegments}`,
    };
}

/** Non-throwing variant for UI enablement checks. */
export function remoteFileLocation(value: string | null | undefined): RemoteFileLocation | undefined {
    if (!value) {
        return undefined;
    }
    try {
        return parseRemoteFileUrl(value);
    } catch {
        return undefined;
    }
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

/** A safe local file name that keeps the blob's extension for format detection. */
export function localFileName(fileName: string): string {
    const extension = path.extname(fileName).replace(/[^A-Za-z0-9.]/g, '').slice(0, 16);
    let stem = fileName.slice(0, fileName.length - path.extname(fileName).length)
        .replace(/[^\p{L}\p{N}._ -]/gu, '_')
        .replace(/[. ]+$/, '')
        .slice(0, MAX_LOCAL_NAME_LENGTH);
    if (stem === '' || /^\.+$/.test(stem)) {
        stem = 'remote-file';
    }
    if (WINDOWS_RESERVED.test(stem)) {
        stem = `_${stem}`;
    }
    return `${stem}${extension}`;
}

function statusError(status: number): RemoteFileError {
    if (status === 401 || status === 403 || status === 409) {
        return new RemoteFileError(
            'notPublic',
            `The Azure file is not publicly readable (HTTP ${status}). ${PRIVATE_STORAGE_GUIDANCE}`,
        );
    }
    if (status === 404) {
        return new RemoteFileError(
            'notFound',
            `The Azure file was not found, or its container does not allow anonymous read (HTTP 404). ${PRIVATE_STORAGE_GUIDANCE}`,
        );
    }
    if (status >= 300 && status < 400) {
        return new RemoteFileError(
            'transfer',
            'Azure Storage redirected the download. Redirects are not followed; verify the original file URL.',
        );
    }
    return new RemoteFileError('transfer', `Azure Storage returned HTTP ${status} for the file download.`);
}

function tooLarge(maxBytes: number): RemoteFileError {
    return new RemoteFileError(
        'tooLarge',
        `The Azure file exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB remote analysis limit. Download it and analyze it locally instead.`,
    );
}

/** Remove a temporary copy directory; never throws. */
export async function removeRemoteCopy(directory: string | undefined): Promise<void> {
    if (!directory || !path.basename(directory).startsWith(REMOTE_TEMP_PREFIX)) {
        return;
    }
    await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => undefined);
}

/** Synchronous removal for shutdown, when nothing waits for async cleanup. */
export function removeRemoteCopySync(directory: string | undefined): void {
    if (!directory || !path.basename(directory).startsWith(REMOTE_TEMP_PREFIX)) {
        return;
    }
    try {
        fs.rmSync(directory, { recursive: true, force: true });
    } catch {
        // Best effort; stale copies are swept by a later remote analysis.
    }
}

/**
 * Delete copies left behind by sessions that ended abruptly. Only copies
 * older than a day are touched, so other open windows keep their own.
 */
export async function sweepStaleRemoteCopies(
    tempRoot = os.tmpdir(),
    maxAgeMs = 24 * 60 * 60 * 1000,
    now = Date.now(),
): Promise<void> {
    let names: string[];
    try {
        names = await fs.promises.readdir(tempRoot);
    } catch {
        return;
    }
    await Promise.all(names
        .filter((name) => name.startsWith(REMOTE_TEMP_PREFIX))
        .map(async (name) => {
            const directory = path.join(tempRoot, name);
            const stat = await fs.promises.lstat(directory).catch(() => undefined);
            if (stat?.isDirectory() && now - stat.mtimeMs > maxAgeMs) {
                await removeRemoteCopy(directory);
            }
        }));
}

/**
 * Download one public blob anonymously into a fresh private temp directory.
 * Redirects are refused, no credentials are sent, and the size is capped.
 */
export async function downloadPublicRemoteFile(
    location: RemoteFileLocation,
    options: RemoteDownloadOptions = {},
): Promise<RemoteFileCopy> {
    const fetchImpl: PublicStorageFetch = options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
    const maxBytes = options.maxBytes ?? MAX_REMOTE_FILE_BYTES;
    const controller = new AbortController();
    let timedOut = false;
    const abort = (): void => controller.abort();
    options.signal?.addEventListener('abort', abort);
    if (options.signal?.aborted) {
        abort();
    }
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, options.timeoutMs ?? REMOTE_FILE_TIMEOUT_MS);
    let directory: string | undefined;
    try {
        if (controller.signal.aborted) {
            throw new CancellationError();
        }
        directory = await fs.promises.mkdtemp(path.join(options.tempRoot ?? os.tmpdir(), REMOTE_TEMP_PREFIX));
        const filePath = path.join(directory, localFileName(location.fileName));
        if (controller.signal.aborted) {
            throw transferError(undefined, controller, timedOut, options.signal);
        }
        let response: Response;
        try {
            response = await fetchImpl(location.url, {
                method: 'GET',
                headers: {},
                redirect: 'manual',
                credentials: 'omit',
                signal: controller.signal,
            });
        } catch (error) {
            throw transferError(error, controller, timedOut, options.signal);
        }
        if (response.status !== 200) {
            await response.body?.cancel().catch(() => undefined);
            throw statusError(response.status);
        }
        const declaredHeader = response.headers.get('content-length');
        const declared = declaredHeader === null ? undefined : Number(declaredHeader);
        if (declared !== undefined && (!Number.isSafeInteger(declared) || declared < 0)) {
            await response.body?.cancel().catch(() => undefined);
            throw new RemoteFileError('transfer', 'Azure Storage returned an invalid Content-Length.');
        }
        if (declared !== undefined && declared > maxBytes) {
            await response.body?.cancel().catch(() => undefined);
            throw tooLarge(maxBytes);
        }
        let size = 0;
        const handle = await fs.promises.open(filePath, 'wx', 0o600);
        try {
            if (response.body) {
                const reader = response.body.getReader();
                try {
                    for (;;) {
                        let chunk: Awaited<ReturnType<typeof reader.read>>;
                        try {
                            chunk = await reader.read();
                        } catch (error) {
                            throw transferError(error, controller, timedOut, options.signal);
                        }
                        if (chunk.done) {
                            break;
                        }
                        size += chunk.value.byteLength;
                        if (size > maxBytes) {
                            controller.abort();
                            throw tooLarge(maxBytes);
                        }
                        await handle.write(chunk.value);
                    }
                } finally {
                    reader.releaseLock();
                }
            }
        } finally {
            await handle.close();
        }
        if (controller.signal.aborted) {
            throw transferError(undefined, controller, timedOut, options.signal);
        }
        // fetch decodes a stored Content-Encoding, so Content-Length then
        // counts the encoded bytes rather than the bytes received.
        const encoding = (response.headers.get('content-encoding') ?? '').trim().toLowerCase();
        const identity = encoding === '' || encoding === 'identity';
        if (identity && declared !== undefined && declared !== size) {
            throw new RemoteFileError('transfer', 'The Azure file download ended before all bytes were received.');
        }
        return { directory, filePath, sizeBytes: size, location };
    } catch (error) {
        await removeRemoteCopy(directory);
        throw error;
    } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
    }
}

function transferError(
    error: unknown,
    controller: AbortController,
    timedOut: boolean,
    callerSignal: AbortSignal | undefined,
): Error {
    if (error instanceof RemoteFileError || error instanceof CancellationError) {
        return error;
    }
    if (callerSignal?.aborted) {
        return new CancellationError();
    }
    if (timedOut) {
        return new RemoteFileError('timeout', 'The Azure file download timed out.');
    }
    if (controller.signal.aborted) {
        return new CancellationError();
    }
    return new RemoteFileError(
        'transfer',
        'The Azure file could not be downloaded. Check the network connection and that the container allows anonymous read.',
    );
}
