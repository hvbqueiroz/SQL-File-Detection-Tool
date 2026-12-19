import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
    MAX_REMOTE_FILE_BYTES,
    RemoteFileError,
    downloadPublicRemoteFile,
    localFileName,
    parseRemoteFileUrl,
    remoteFileLocation,
    sweepStaleRemoteCopies,
} from '../../azure/remoteFile';
import type { PublicStorageFetch } from '../../azure/storageClient';
import { CancellationError } from '../../native';

const EXPECTED = 'https://publicsamples.blob.core.windows.net/filesamples/parquet/all_types.parquet';

function tempRoot(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'sqlfdt-remote-test-'));
}

function remoteDirs(root: string): string[] {
    return fs.readdirSync(root).filter((name) => name.startsWith('sqlfdt-remote-'));
}

function streamOf(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
    let index = 0;
    return new ReadableStream<Uint8Array>({
        pull(controller) {
            if (index < chunks.length) {
                controller.enqueue(chunks[index]);
                index += 1;
            } else {
                controller.close();
            }
        },
    });
}

test('remote file URLs canonicalize to the anonymous HTTPS Blob endpoint', () => {
    for (const value of [
        'abfss://filesamples@publicsamples.dfs.core.windows.net/parquet/all_types.parquet',
        'abfs://filesamples@publicsamples.dfs.core.windows.net/parquet/all_types.parquet',
        'abs://filesamples@publicsamples.blob.core.windows.net/parquet/all_types.parquet',
        'wasbs://filesamples@publicsamples.blob.core.windows.net/parquet/all_types.parquet',
        'https://publicsamples.blob.core.windows.net/filesamples/parquet/all_types.parquet',
        'https://publicsamples.dfs.core.windows.net/filesamples/parquet/all_types.parquet',
        'HTTPS://PublicSamples.Blob.Core.Windows.Net/filesamples/parquet/all_types.parquet',
    ]) {
        const location = parseRemoteFileUrl(value);
        assert.equal(location.url, EXPECTED, value);
        assert.equal(location.accountName, 'publicsamples');
        assert.equal(location.container, 'filesamples');
        assert.equal(location.blobPath, 'parquet/all_types.parquet');
        assert.equal(location.fileName, 'all_types.parquet');
    }
    const encoded = parseRemoteFileUrl('abs://raw@acct01.blob.core.windows.net/my%20folder/a%23b.csv');
    assert.equal(encoded.blobPath, 'my folder/a#b.csv');
    assert.equal(encoded.url, 'https://acct01.blob.core.windows.net/raw/my%20folder/a%23b.csv');
    assert.equal(
        parseRemoteFileUrl('https://acct01.z12.dfs.storage.azure.net/raw/a.json').url,
        'https://acct01.z12.blob.storage.azure.net/raw/a.json',
    );
});

test('remote file URLs reject SAS, folders, credentials, ports, and unknown hosts', () => {
    for (const value of [
        '',
        'https://acct01.blob.core.windows.net/raw/a.csv?sv=2024&sig=secret',
        'https://acct01.blob.core.windows.net/raw/a.csv#fragment',
        'https://acct01.blob.core.windows.net/raw/folder/',
        'https://acct01.blob.core.windows.net/raw',
        'abfss://raw@acct01.dfs.core.windows.net/',
        'https://user@acct01.blob.core.windows.net/raw/a.csv',
        'abs://user:pw@raw@acct01.blob.core.windows.net/a.csv',
        'abs://acct01.blob.core.windows.net/raw/a.csv',
        'https://acct01.blob.core.windows.net:443/raw/a.csv',
        'https://acct01.blob.core.chinacloudapi.cn/raw/a.csv',
        'https://example.com/raw/a.csv',
        'http://acct01.blob.core.windows.net/raw/a.csv',
        's3://bucket/a.csv',
        'https://acct01.blob.core.windows.net/raw/../a.csv',
        'https://acct01.blob.core.windows.net/raw/a%2.csv',
        'https://acct01.blob.core.windows.net/raw/a\u0000.csv',
        'https://acct01.blob.core.windows.net/raw/a.exe',
        'https://acct01.blob.core.windows.net/raw/table.delta',
        'https://acct01.blob.core.windows.net/Bad_Container/a.csv',
        `https://acct01.blob.core.windows.net/raw/${'a/'.repeat(1_100)}a.csv`,
    ]) {
        assert.throws(() => parseRemoteFileUrl(value), RemoteFileError, value);
        assert.equal(remoteFileLocation(value), undefined, value);
    }
    assert.throws(
        () => parseRemoteFileUrl('https://acct01.blob.core.windows.net/raw/a.csv?sig=topsecret'),
        (error: Error) => !error.message.includes('topsecret'),
    );
});

test('local copy names keep the extension and drop unsafe characters', () => {
    assert.equal(localFileName('all_types.parquet'), 'all_types.parquet');
    assert.equal(localFileName('a:b*c?.csv'), 'a_b_c_.csv');
    assert.equal(localFileName('CON.csv'), '_CON.csv');
    assert.equal(localFileName('report. .json'), 'report.json');
    assert.ok(localFileName(`${'x'.repeat(500)}.csv`).length <= 130);
});

test('downloads stream an anonymous GET into a private temp copy', async () => {
    const root = tempRoot();
    try {
        const calls: Parameters<PublicStorageFetch>[] = [];
        const fetchImpl: PublicStorageFetch = async (...args) => {
            calls.push(args);
            return new Response(streamOf([Buffer.from('id,name\n'), Buffer.from('1,a\n')]), {
                status: 200,
                headers: { 'content-length': '12' },
            });
        };
        const location = parseRemoteFileUrl('abfss://raw@acct01.dfs.core.windows.net/x/sample.csv');
        const copy = await downloadPublicRemoteFile(location, { fetchImpl, tempRoot: root });
        assert.equal(calls.length, 1);
        assert.equal(calls[0][0], 'https://acct01.blob.core.windows.net/raw/x/sample.csv');
        assert.equal(calls[0][1].method, 'GET');
        assert.equal(calls[0][1].redirect, 'manual');
        assert.equal(calls[0][1].credentials, 'omit');
        assert.deepEqual(calls[0][1].headers, {});
        assert.equal(copy.sizeBytes, 12);
        assert.equal(path.basename(copy.filePath), 'sample.csv');
        assert.equal(path.dirname(copy.filePath), copy.directory);
        assert.equal(fs.readFileSync(copy.filePath, 'utf8'), 'id,name\n1,a\n');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('stale remote copies older than the age limit are swept', async () => {
    const root = tempRoot();
    try {
        const old = path.join(root, 'sqlfdt-remote-old');
        const fresh = path.join(root, 'sqlfdt-remote-fresh');
        const other = path.join(root, 'unrelated');
        for (const dir of [old, fresh, other]) {
            fs.mkdirSync(dir);
        }
        const now = Date.now();
        const past = new Date(now - 2 * 24 * 60 * 60 * 1000);
        fs.utimesSync(old, past, past);
        fs.utimesSync(other, past, past);
        await sweepStaleRemoteCopies(root, 24 * 60 * 60 * 1000, now);
        assert.equal(fs.existsSync(old), false);
        assert.equal(fs.existsSync(fresh), true);
        assert.equal(fs.existsSync(other), true);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('a stored Content-Encoding does not trip the received-length check', async () => {
    const root = tempRoot();
    try {
        const fetchImpl: PublicStorageFetch = async () => new Response(streamOf([Buffer.from('id\n1\n2\n')]), {
            status: 200,
            headers: { 'content-length': '3', 'content-encoding': 'gzip' },
        });
        const location = parseRemoteFileUrl('https://acct01.blob.core.windows.net/raw/sample.csv');
        const copy = await downloadPublicRemoteFile(location, { fetchImpl, tempRoot: root });
        assert.equal(fs.readFileSync(copy.filePath, 'utf8'), 'id\n1\n2\n');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('downloads enforce the size cap, refuse redirects, and clean up on failure', async () => {
    const root = tempRoot();
    const location = parseRemoteFileUrl('https://acct01.blob.core.windows.net/raw/sample.csv');
    try {
        assert.equal(MAX_REMOTE_FILE_BYTES, 256 * 1024 * 1024);
        const cases: { response: () => Response; kind: string; message: RegExp; maxBytes?: number }[] = [
            {
                response: () => new Response('x', {
                    status: 200,
                    headers: { 'content-length': String(MAX_REMOTE_FILE_BYTES + 1) },
                }),
                kind: 'tooLarge',
                message: /256 MiB/,
            },
            {
                response: () => new Response(streamOf([new Uint8Array(6), new Uint8Array(6)]), { status: 200 }),
                kind: 'tooLarge',
                message: /analyze it locally/,
                maxBytes: 10,
            },
            {
                response: () => new Response(null, {
                    status: 302,
                    headers: { location: 'https://attacker.example/a.csv' },
                }),
                kind: 'transfer',
                message: /Redirects are not followed/,
            },
            {
                response: () => new Response('denied', { status: 403 }),
                kind: 'notPublic',
                message: /not publicly readable.*download the file and analyze it locally/,
            },
            {
                response: () => new Response('missing', { status: 404 }),
                kind: 'notFound',
                message: /not found.*anonymous read/,
            },
            {
                response: () => new Response('ab', { status: 200, headers: { 'content-length': '5' } }),
                kind: 'transfer',
                message: /ended before all bytes/,
            },
        ];
        for (const entry of cases) {
            await assert.rejects(
                downloadPublicRemoteFile(location, {
                    fetchImpl: async () => entry.response(),
                    tempRoot: root,
                    maxBytes: entry.maxBytes,
                }),
                (error: unknown) => error instanceof RemoteFileError
                    && error.kind === entry.kind
                    && entry.message.test(error.message),
                entry.kind,
            );
            assert.deepEqual(remoteDirs(root), [], `${entry.kind} left a temp directory`);
        }
        await assert.rejects(
            downloadPublicRemoteFile(location, {
                fetchImpl: async () => { throw new TypeError('fetch failed: getaddrinfo'); },
                tempRoot: root,
            }),
            (error: unknown) => error instanceof RemoteFileError && error.kind === 'transfer',
        );
        assert.deepEqual(remoteDirs(root), []);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('a caller abort cancels the download and a stall times out', async () => {
    const root = tempRoot();
    const location = parseRemoteFileUrl('https://acct01.blob.core.windows.net/raw/sample.csv');
    const hanging: PublicStorageFetch = (_url, init) => new Promise<Response>((_resolve, reject) => {
        const fail = () => reject(new DOMException('aborted', 'AbortError'));
        if (init.signal.aborted) {
            fail();
        }
        init.signal.addEventListener('abort', fail);
    });
    try {
        const abort = new AbortController();
        const pending = downloadPublicRemoteFile(location, {
            fetchImpl: hanging,
            signal: abort.signal,
            tempRoot: root,
        });
        setTimeout(() => abort.abort(), 5);
        await assert.rejects(pending, CancellationError);
        assert.deepEqual(remoteDirs(root), []);
        await assert.rejects(
            downloadPublicRemoteFile(location, { fetchImpl: hanging, tempRoot: root, timeoutMs: 5 }),
            (error: unknown) => error instanceof RemoteFileError && error.kind === 'timeout',
        );
        assert.deepEqual(remoteDirs(root), []);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
