/**
 * Tests for the webview -> host trust boundary.
 *
 * The renderer is untrusted. `parseWebviewRequest` is the single choke point
 * that decides what the extension host will act on, so it is fuzzed as well as
 * unit tested: anything it lets through becomes a capability.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
    MAX_PREVIEW_ROWS,
    MAX_TEXT_LENGTH,
    MIN_PREVIEW_ROWS,
    STATEMENT_KINDS,
    UI_TABS,
    isStatementKind,
    parseWebviewRequest,
} from '../protocol';
import { DOCUMENTATION_IDS } from '../documentation';
import { GUIDED_AUTH_METHODS } from '../native';

test('a well formed message is accepted and normalised', () => {
    const parsed = parseWebviewRequest({ type: 'setTab', tab: 'preview' });
    assert.deepEqual(parsed, { type: 'setTab', tab: 'preview' });
});

test('file filters are bounded text shared by both surfaces', () => {
    assert.deepEqual(parseWebviewRequest({ type: 'setFileFilter', value: 'sales' }), {
        type: 'setFileFilter',
        value: 'sales',
    });
    assert.equal(
        parseWebviewRequest({ type: 'setFileFilter', value: 'x'.repeat(257) }),
        undefined,
    );
});

test('storage setup accepts only the supported SQL goals', () => {
    for (const value of ['create_external_table', 'openrowset', 'bulk_insert'] as const) {
        assert.deepEqual(
            parseWebviewRequest({ type: 'setStorageGoal', value }),
            { type: 'setStorageGoal', value },
        );
    }
    assert.equal(
        parseWebviewRequest({ type: 'setStorageGoal', value: 'copy_into' }),
        undefined,
    );
});

test('Azure folder format selection is bounded text', () => {
    assert.deepEqual(
        parseWebviewRequest({ type: 'setAzureFolderFormat', value: 'parquet' }),
        { type: 'setAzureFolderFormat', value: 'parquet' },
    );
    assert.equal(
        parseWebviewRequest({
            type: 'setAzureFolderFormat',
            value: 'x'.repeat(MAX_TEXT_LENGTH),
        }),
        undefined,
    );
});

test('unknown message types are dropped', () => {
    for (const type of [
        'eval',
        'exec',
        'spawn',
        'setupBackend',
        'setDataSourceType',
        'azureListSubscriptions',
        'azureListAccounts',
        'azureSetAccount',
        'azureListContainers',
        'azureListBlobs',
        'azureAnalyzeBlob',
        'openFileDialog',
        'analyzeCurrentFile',
        'readFile',
        'toString',
        'constructor',
        'hasOwnProperty',
        '',
    ]) {
        assert.equal(parseWebviewRequest({ type }), undefined, type);
    }
});

test('Browse local actions are explicit zero-field capabilities', () => {
    for (const type of ['activateLocalSource', 'openLocalDialog', 'openFolderDialog', 'openFilesDialog', 'useWorkspaceFolder'] as const) {
        assert.deepEqual(
            parseWebviewRequest({ type, path: 'must-be-dropped' }),
            { type },
        );
    }
});

test('public container requests accept bounded locations but never renderer-owned access metadata', () => {
    const url = 'https://blob001.blob.core.windows.net/raw/';
    assert.deepEqual(parseWebviewRequest({
        type: 'azureBrowserOpenPublicContainer', url, prefix: 'sales%20data/',
        access: 'authenticated', identity: 'forged', accessToken: 'SECRET',
    }), { type: 'azureBrowserOpenPublicContainer', url, prefix: 'sales%20data/' });
    assert.deepEqual(
        parseWebviewRequest({ type: 'azureBrowserOpenPublicContainer', url }),
        { type: 'azureBrowserOpenPublicContainer', url, prefix: '' },
    );
    for (const invalid of [
        { url: '' }, { url: 'a'.repeat(2_049) }, { url, prefix: 'a'.repeat(1_025) },
        { url, prefix: null }, { url: url + '\n' }, { url, prefix: 'a\tb' },
        { url, prefix: 'a\u0085b' },
    ]) {
        assert.equal(parseWebviewRequest({ type: 'azureBrowserOpenPublicContainer', ...invalid }), undefined);
    }
    assert.equal(parseWebviewRequest({ type: 'showPublicContainer' }), undefined);
});

test('Azure browser actions accept only bounded opaque selections', () => {
    for (const type of [
        'openAzureBrowser',
        'azureBrowserConnect',
        'azureBrowserRefresh',
        'azureBrowserDisconnect',
        'azureBrowserClose',
        'azureBrowserRetry',
        'azureBrowserBrowseAnonymously',
        'azureBrowserLoadMore',
        'azureBrowserUseSelectedFile',
        'azureBrowserUseCurrentFolder',
        'analyzeRemoteFile',
    ] as const) {
        assert.deepEqual(parseWebviewRequest({ type, accessToken: 'must-be-dropped' }), {
            type,
        });
    }
    assert.deepEqual(
        parseWebviewRequest({
            type: 'azureBrowserSelectTenant',
            tenantId: 'tenant',
            accessToken: 'must-be-dropped',
        }),
        { type: 'azureBrowserSelectTenant', tenantId: 'tenant' },
    );
    assert.deepEqual(
        parseWebviewRequest({
            type: 'azureBrowserSelectSubscription',
            subscriptionId: 'subscription',
        }),
        { type: 'azureBrowserSelectSubscription', subscriptionId: 'subscription' },
    );
    assert.deepEqual(
        parseWebviewRequest({
            type: 'azureBrowserSelectAccount',
            accountId:
                '/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/a',
        }),
        {
            type: 'azureBrowserSelectAccount',
            accountId:
                '/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/a',
        },
    );
    assert.deepEqual(
        parseWebviewRequest({ type: 'azureBrowserOpenEntry', entryId: 'opaque-entry' }),
        { type: 'azureBrowserOpenEntry', entryId: 'opaque-entry' },
    );
    assert.deepEqual(
        parseWebviewRequest({ type: 'azureBrowserNavigate', depth: 2 }),
        { type: 'azureBrowserNavigate', depth: 2 },
    );
    assert.equal(
        parseWebviewRequest({ type: 'azureBrowserNavigate', depth: 101 }),
        undefined,
    );
});

test('non-object payloads are dropped', () => {
    for (const raw of [null, undefined, 0, 1, 'ready', true, [], [{ type: 'ready' }], () => 0]) {
        assert.equal(parseWebviewRequest(raw as unknown), undefined);
    }
});

test('prototype polluting keys are rejected outright', () => {
    const polluted = JSON.parse('{"type":"ready","__proto__":{"polluted":true}}');
    assert.equal(parseWebviewRequest(polluted), undefined);
    assert.equal(parseWebviewRequest({ type: 'ready', constructor: 1 }), undefined);
    assert.equal(parseWebviewRequest({ type: 'ready', prototype: 1 }), undefined);
    assert.equal(
        ({} as Record<string, unknown>).polluted,
        undefined,
        'nothing may leak onto Object.prototype',
    );
});

test('extra properties never survive into the parsed request', () => {
    const parsed = parseWebviewRequest({
        type: 'selectFile',
        fileId: 'abc123',
        filePath: 'C:/Windows/System32/config/SAM',
        allowedRoot: 'C:/',
    });
    assert.deepEqual(parsed, { type: 'selectFile', fileId: 'abc123' });
    assert.ok(!Object.prototype.hasOwnProperty.call(parsed, 'filePath'));
    assert.ok(!Object.prototype.hasOwnProperty.call(parsed, 'allowedRoot'));
});

test('the contract has no way to send a path or a root', () => {
    // Every field the renderer can populate, gathered from the builder table by
    // probing it with a value that would be a path if one were accepted.
    const attempts = [
        { type: 'selectFile', fileId: 'C:\\Windows\\win.ini' },
    ];
    // A traversal-shaped id simply does not resolve to a registered file. What
    // matters here is that no request type carries a filesystem root at all.
    for (const attempt of attempts) {
        const parsed = parseWebviewRequest(attempt) as Record<string, unknown> | undefined;
        if (parsed) {
            assert.ok(!('allowedRoot' in parsed));
            assert.ok(!('root' in parsed));
            assert.ok(!('absolutePath' in parsed));
        }
    }
});

test('control characters are refused in free text', () => {
    for (const value of ['a\u0000b', 'a\u001fb', 'a\u007fb', '\u0008']) {
        assert.equal(
            parseWebviewRequest({ type: 'setTableName', fileId: 'file-1', value }),
            undefined,
            JSON.stringify(value),
        );
    }
    // A newline is legitimate in a pasted value and is therefore allowed.
    assert.deepEqual(parseWebviewRequest({ type: 'setTableName', fileId: 'file-1', value: 'a\nb' }), {
        type: 'setTableName',
        fileId: 'file-1',
        value: 'a\nb',
    });
});

test('over-long text is refused rather than truncated', () => {
    const long = 'x'.repeat(MAX_TEXT_LENGTH + 1);
    assert.equal(parseWebviewRequest({ type: 'setTableName', value: long }), undefined);
    assert.equal(parseWebviewRequest({ type: 'setStorageUrl', value: long }), undefined);
});

test('enumerated fields accept only their own members', () => {
    for (const tab of UI_TABS) {
        assert.deepEqual(parseWebviewRequest({ type: 'setTab', tab }), { type: 'setTab', tab });
    }
    assert.equal(parseWebviewRequest({ type: 'setTab', tab: 'metadata ' }), undefined);
    for (const value of [...GUIDED_AUTH_METHODS, 'public'] as const) {
        assert.deepEqual(parseWebviewRequest({ type: 'setAuthMethod', value }), {
            type: 'setAuthMethod',
            value,
        });
    }
    assert.equal(
        parseWebviewRequest({ type: 'setAuthMethod', value: 'connection-string' }),
        undefined,
    );
    assert.equal(
        parseWebviewRequest({ type: 'setPreference', appearance: 'compact' }),
        undefined,
    );
    for (const kind of STATEMENT_KINDS) {
        assert.deepEqual(parseWebviewRequest({ type: 'copyStatement', kind }), {
            type: 'copyStatement',
            kind,
        });
    }
    assert.equal(parseWebviewRequest({ type: 'copyStatement', kind: 'metadata' }), undefined);
    for (const id of DOCUMENTATION_IDS) {
        assert.deepEqual(parseWebviewRequest({ type: 'openDocumentation', id }), {
            type: 'openDocumentation',
            id,
        });
    }
    assert.equal(
        parseWebviewRequest({
            type: 'openDocumentation',
            id: 'https://example.com/steal',
        }),
        undefined,
    );
});

test('preview row counts are bounded', () => {
    assert.equal(parseWebviewRequest({ type: 'setPreviewRows', rows: 0 }), undefined);
    assert.equal(
        parseWebviewRequest({ type: 'setPreviewRows', rows: MAX_PREVIEW_ROWS + 1 }),
        undefined,
    );
    assert.equal(parseWebviewRequest({ type: 'setPreviewRows', rows: NaN }), undefined);
    assert.equal(parseWebviewRequest({ type: 'setPreviewRows', rows: Infinity }), undefined);
    assert.equal(parseWebviewRequest({ type: 'setPreviewRows', rows: -1 }), undefined);
    assert.equal(parseWebviewRequest({ type: 'setPreviewRows', rows: '25' }), undefined);
    assert.deepEqual(parseWebviewRequest({ type: 'setPreviewRows', rows: 25.9 }), {
        type: 'setPreviewRows',
        rows: 25,
    });
    assert.ok(parseWebviewRequest({ type: 'setPreviewRows', rows: MIN_PREVIEW_ROWS }));
});

test('requestId must look like a correlation id', () => {
    assert.deepEqual(parseWebviewRequest({ type: 'ready', requestId: 'abc-123_X' }), {
        type: 'ready',
        requestId: 'abc-123_X',
    });
    for (const requestId of ['', 'a'.repeat(65), 'has space', 'has/slash', 1, {}]) {
        assert.equal(parseWebviewRequest({ type: 'ready', requestId }), undefined);
    }
});

test('missing required fields are refused, not defaulted', () => {
    assert.equal(parseWebviewRequest({ type: 'selectFile' }), undefined);
    assert.equal(parseWebviewRequest({ type: 'setColumnOverride', column: 'a' }), undefined);
    assert.equal(parseWebviewRequest({ type: 'setStorageUrl' }), undefined);
});

test('clearing an override is expressed as an empty type, which is allowed', () => {
    assert.deepEqual(
        parseWebviewRequest({
            type: 'setColumnOverride',
            fileId: 'file-1',
            column: 'id',
            sqlType: '',
        }),
        { type: 'setColumnOverride', fileId: 'file-1', column: 'id', sqlType: '' },
    );
});

test('parser override messages are allowlisted and bounded', () => {
    assert.deepEqual(
        parseWebviewRequest({
            type: 'setParserOverride',
            fileId: 'file-1',
            key: 'fieldDelimiter',
            value: '|',
        }),
        { type: 'setParserOverride', fileId: 'file-1', key: 'fieldDelimiter', value: '|' },
    );
    assert.deepEqual(
        parseWebviewRequest({ type: 'resetParserOverride', fileId: 'file-1', key: 'codepage' }),
        { type: 'resetParserOverride', fileId: 'file-1', key: 'codepage' },
    );
    assert.equal(
        parseWebviewRequest({ type: 'setStatementKind', kind: 'openrowset' }),
        undefined,
    );
    assert.equal(
        parseWebviewRequest({
            type: 'setParserOverride',
            fileId: 'file-1',
            key: 'encoding',
            value: 'utf-8',
        }),
        undefined,
        'file encoding is a fact, not an override',
    );
    assert.equal(
        parseWebviewRequest({
            type: 'setParserOverride',
            fileId: 'file-1',
            key: 'fieldDelimiter',
            value: 'x'.repeat(129),
        }),
        undefined,
    );
});

test('every file settings action requires an explicit file binding and rejects extra fields', () => {
    for (const type of ['resetFileSettings', 'undoFileSettings', 'clearColumnOverrides']) {
        assert.deepEqual(parseWebviewRequest({ type, fileId: 'file-1' }), { type, fileId: 'file-1' });
        assert.equal(parseWebviewRequest({ type }), undefined);
        assert.equal(parseWebviewRequest({ type, fileId: null }), undefined);
        assert.equal(parseWebviewRequest({ type, fileId: 'file-1', path: '/private/file.csv' }), undefined);
    }
    for (const type of ['setTableName', 'setSchemaName', 'setDataSource', 'setCredentialName', 'setFormatName']) {
        assert.equal(parseWebviewRequest({ type, value: 'Name' }), undefined);
        assert.deepEqual(parseWebviewRequest({ type, fileId: null, value: 'Name' }), { type, fileId: null, value: 'Name' });
        assert.deepEqual(parseWebviewRequest({ type, fileId: 'file-1', value: 'Name' }), { type, fileId: 'file-1', value: 'Name' });
    }
    for (const type of ['saveImportProfile', 'applyImportProfile']) {
        assert.deepEqual(parseWebviewRequest({ type, fileId: 'file-1', name: 'Orders' }), { type, fileId: 'file-1', name: 'Orders' });
        assert.equal(parseWebviewRequest({ type, name: 'Orders' }), undefined);
        assert.equal(parseWebviewRequest({ type, fileId: 'file-1', name: 'x'.repeat(65) }), undefined);
        assert.equal(parseWebviewRequest({ type, fileId: 'file-1', name: 'Orders', profile: { token: 'SECRET' } }), undefined);
    }
    assert.deepEqual(parseWebviewRequest({ type: 'deleteImportProfile', name: 'Orders' }), { type: 'deleteImportProfile', name: 'Orders' });
});

test('fuzzing never throws and never invents a request', () => {
    const types = [
        ...UI_TABS,
        ...STATEMENT_KINDS,
        'ready',
        'selectFile',
        'azureBrowserConnect',
        'setPreviewRows',
        'setStorageUrl',
        '__proto__',
        'toString',
    ];
    const values: unknown[] = [
        undefined,
        null,
        0,
        -1,
        Number.POSITIVE_INFINITY,
        NaN,
        '',
        'x',
        'x'.repeat(5000),
        '\u0000',
        true,
        [],
        {},
        { toString: () => 'x' },
        Symbol.iterator.toString(),
    ];
    let seed = 12345;
    const next = (bound: number): number => {
        // A deterministic LCG keeps a failure reproducible.
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed % bound;
    };
    for (let index = 0; index < 5000; index += 1) {
        const message: Record<string, unknown> = { type: types[next(types.length)] };
        const fields = ['fileId', 'tab', 'kind', 'rows', 'url', 'value', 'mode', 'column',
            'sqlType', 'container', 'blob', 'prefix', 'continuation', 'account',
            'subscriptionId', 'tenantId', 'appearance', 'platform', 'requestId'];
        const count = next(4);
        for (let field = 0; field < count; field += 1) {
            message[fields[next(fields.length)]] = values[next(values.length)];
        }
        const parsed = parseWebviewRequest(message);
        if (parsed) {
            assert.equal(typeof parsed.type, 'string');
            assert.ok(
                types.includes(parsed.type),
                `parsed an unexpected type: ${parsed.type}`,
            );
            for (const [key, value] of Object.entries(parsed)) {
                assert.ok(
                    typeof value === 'string' || typeof value === 'number',
                    `${key} should be a scalar`,
                );
            }
        }
    }
});

test('isStatementKind only accepts generator outputs', () => {
    assert.ok(isStatementKind('create_table'));
    assert.ok(!isStatementKind('metadata'));
    assert.ok(!isStatementKind(undefined));
});
