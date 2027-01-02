/**
 * Tests for the webview document shell and the bundled renderer assets.
 *
 * The shell is the security envelope for everything the user sees, so the CSP,
 * the extension-only source and absence of any inline or remote execution path are asserted
 * directly, and the bundled script is scanned for the APIs it has promised not
 * to use.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { buildWebviewHtml, contentSecurityPolicy } from '../ui/webviewShell';

const mediaDir = path.join(__dirname, '..', '..', 'media', 'webview');
const script = fs.readFileSync(path.join(mediaDir, 'main.js'), 'utf8');
const styles = fs.readFileSync(path.join(mediaDir, 'main.css'), 'utf8');

/**
 * The script with comments removed.
 *
 * The file documents the APIs it refuses to use, so a naive substring scan
 * would match its own prose. Only executable text is checked.
 */
const scriptCode = script
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');

test('progressive preview and sampled SQL remain visibly provisional, including after cancellation', () => {
    assert.match(script, /Sample preview — analyzing file…/);
    assert.match(script, /Sample preview only — analysis incomplete\./);
    assert.match(script, /metadata\.analysis_stage === 'provisional'/);
    assert.match(script, /Template: sampled schema/);
    assert.match(script, /preview\.total_rows_estimated/);
    assert.match(script, /Showing the first/);
    assert.match(script, /provenance\.setAttribute\('role', 'status'\)/);
    const readiness = script.slice(script.indexOf('function storageSetupReadiness()'), script.indexOf('function renderCredentialSetup('));
    assert.ok(readiness.indexOf("analysis_stage === 'provisional'") < readiness.indexOf("title: 'Ready to run'"));
});

function render(surface: 'sidebar' | 'panel' = 'sidebar'): string {
    return buildWebviewHtml({
        cspSource: 'vscode-webview://abc',
        scriptUri: 'vscode-webview://abc/media/webview/main.js',
        styleUri: 'vscode-webview://abc/media/webview/main.css',
        surface,
    });
}

test('the CSP denies everything by default and allows no inline or remote code', () => {
    const policy = contentSecurityPolicy('vscode-webview://abc');
    assert.match(policy, /default-src 'none'/);
    assert.match(policy, /script-src vscode-webview:\/\/abc/);
    assert.match(policy, /style-src vscode-webview:\/\/abc/);
    assert.ok(!policy.includes('unsafe-inline'));
    assert.ok(!policy.includes('unsafe-eval'));
    assert.ok(!policy.includes('*'));
    assert.ok(!policy.includes('http:'));
    assert.ok(!policy.includes('https:'));
    assert.ok(
        !policy.includes('connect-src'),
        'omitting connect-src leaves default-src none, so the renderer cannot call out',
    );
});

test('the document carries the CSP and restricts its only script to the extension origin', () => {
    const html = render();
    assert.match(html, /<meta http-equiv="Content-Security-Policy"/);
    assert.match(html, /script-src vscode-webview:\/\/abc/);
    const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
    assert.equal(scripts.length, 1, 'exactly one script tag');
    assert.doesNotMatch(scripts[0], /nonce=/);
    assert.match(scripts[0], /src="vscode-webview:\/\/abc\/media\/webview\/main\.js"/);
});

test('the document has no inline handlers, inline styles or javascript: urls', () => {
    const html = render();
    assert.ok(!/\son[a-z]+\s*=\s*"/i.test(html), 'no inline event handler attributes');
    assert.ok(!/<style\b/i.test(html), 'no inline style element');
    assert.ok(!/\sstyle\s*=/i.test(html), 'no style attributes');
    assert.ok(!/javascript:/i.test(html));
    // The only external references are the two extension-owned webview URIs.
    const references = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
    for (const reference of references) {
        assert.ok(
            reference.startsWith('vscode-webview://') || reference.startsWith('#'),
            `unexpected resource reference: ${reference}`,
        );
    }
    assert.ok(!/http:\/\//i.test(html), 'no plaintext http reference anywhere');
});

test('both surfaces render the same inert shell with a surface marker', () => {
    const sidebar = render('sidebar');
    const panel = render('panel');
    assert.match(sidebar, /<body class="surface-sidebar" data-surface="sidebar">/);
    assert.match(panel, /<body class="surface-panel" data-surface="panel">/);
    const normalise = (html: string, surface: string): string =>
        html.replace(
            `<body class="surface-${surface}" data-surface="${surface}">`,
            '<body>',
        );
    assert.equal(
        normalise(sidebar, 'sidebar'),
        normalise(panel, 'panel'),
        'the two surfaces must not diverge structurally',
    );
});

test('the shell ships templates rather than rendered data', () => {
    const html = render();
    for (const id of [
        'tpl-file-item',
        'tpl-tab',
        'tpl-kv',
        'tpl-sql',
        'tpl-limitation',
        'tpl-schema-row',
    ]) {
        assert.ok(html.includes(`id="${id}"`), `${id} template is missing`);
    }
});

test('the shell exposes the whole product workflow, not a launcher', () => {
    const html = render();
    for (const action of [
        'activateLocalSource',
        'openFolderDialog',
        'openFilesDialog',
        'useWorkspaceFolder',
        'openAzureBrowser',
        'exportAllSql',
        'openInEditor',
        'useStorageUrl',
        'clearStorageUrl',
        'showOrcGuidance',
        'azureBrowserConnect',
        'azureBrowserRefresh',
        'azureBrowserRetry',
        'azureBrowserBrowseAnonymously',
        'azureBrowserDisconnect',
        'azureBrowserClose',
        'azureBrowserLoadMore',
        'azureBrowserUseSelectedFile',
        'azureBrowserUseCurrentFolder',
        'analyzeRemoteFile',
    ]) {
        assert.ok(
            html.includes(`data-action="${action}"`) || script.includes(`'${action}'`),
            `${action} is not reachable`,
        );
    }
    assert.doesNotMatch(script, /azureList|azureSetAccount|azureAnalyzeBlob/);
});

test('the Azure surface states its read-only browser boundary', () => {
    const html = render();
    assert.doesNotMatch(html, /Azure connection check|id="azure-connection"/);
    assert.match(html, /data-action="openAzureBrowser"[^>]*>Browse Azure…</);
    assert.match(script, /Connect to Azure/);
    assert.match(script, /azureBrowserConnect/);
    assert.match(script, /azureBrowserRefresh/);
    assert.match(script, /azure\.message \|\|/);
    assert.doesNotMatch(script, /Connect with Microsoft/);
    assert.match(script, /Authorize Storage browsing/);
    assert.match(script, /Authorize storage access/);
    assert.match(script, /Storage data access denied/);
    assert.match(script, /Storage Blob Data Reader/);
    assert.match(script, /Use selected file/);
    assert.match(script, /Use this folder for setup/);
    assert.match(script, /Selecting it does not download its bytes/);
    assert.match(script, /Analyze remote file/);
    assert.match(script, /Selected storage location/);
    assert.match(script, /Use this remote location in Storage SQL/);
    assert.match(script, /Search subscriptions/);
    assert.match(script, /azure-subscription-search/);
    assert.match(script, /actionButton\('← Back', 'azureBrowserClose'/);
    assert.match(script, /'Azure account details and actions'/);
    assert.match(script, /event\.key === 'Escape' && state && state\.azure\.open/);
    assert.match(script, /\['ArrowLeft', 'ArrowRight', 'Home', 'End'\]/);
    assert.match(script, /menu\.querySelector\('summary'\)\.focus/);
    assert.match(script, /azureReturnFocus = clickedMenu\?\.id/);
    assert.match(
        styles,
        /\[hidden\]\s*\{\s*display:\s*none\s*!important/,
        'Azure browsing and credential setup must not render at the same time',
    );
});

test('public browsing is an explicit non-persisted form with no renderer authentication or network access', () => {
    for (const selector of [
        'switchAzureView', 'azure-public-container-form', 'azure-public-container-url',
        'azure-public-container-prefix', 'azureBrowserOpenPublicContainer',
    ]) {
        assert.ok(script.includes(selector));
    }
    assert.match(script, /'authenticated', 'Signed in'.*'public', 'Public container'/);
    assert.match(script, /Container-level public access is required to list/);
    assert.match(script, /Blob-level access only permits reading known blobs/);
    assert.match(script, /root\.disabled = publicMode/);
    assert.match(script, /if \(!publicMode\) \{\s*layout\.appendChild\(accountsPane\)/);
    assert.match(script, /useFolder\.disabled = azure\.phase !== 'ready'/);
    const persistence = script.slice(script.indexOf('function persistViewState()'), script.indexOf('function acknowledgePendingEdits'));
    assert.doesNotMatch(persistence, /publicContainer|azure-public/);
    const openForm = script.slice(script.indexOf('function switchAzureView('), script.indexOf("document.addEventListener('click'"));
    assert.doesNotMatch(openForm, /post\(/);
    assert.match(script, /document\.addEventListener\('submit'/);
    assert.match(script, /maxLength: 2048/);
    assert.match(script, /maxLength: 1024/);
});

test('Preview is primary and Storage SQL exposes readiness and runtime access', () => {
    const html = render();
    assert.match(script, /Generate storage SQL/);
    assert.doesNotMatch(script, /setDataSourceType/);
    assert.match(script, /SQL runtime access/);
    assert.match(script, /SQL runtime identity/);
    assert.match(script, /does not reuse or change the account used by Browse Azure/);
    assert.doesNotMatch(script, /wizardPlatform/);
    assert.match(script, /Secrets stay out of the extension/);
    assert.match(script, /openDocumentation/);
    assert.match(script, /opens Microsoft Learn externally/);
    assert.match(script, /dataset\.documentation/);
    assert.match(html, />Explorer</);
    assert.match(script, /label: 'Storage setup'/);
    assert.doesNotMatch(html, /Appearance|id="appearance"/);
    assert.doesNotMatch(script, /setPreference|density-compact/);
    assert.match(script, /label: 'External table'/);
    assert.match(script, /\['Column', 'Source type', 'SQL Type'\]/);
    assert.match(script, /recommendedSqlTypes/);
    assert.match(script, /captureFocus/);
    assert.match(script, /setSelectionRange/);
    assert.match(script, /tree-folder/);
    assert.match(script, /Provide a storage location/);
    assert.match(script, /abs:\/\/, adls:\/\/, or abfss:\/\//);
    assert.match(script, /Advanced object names/);
    assert.match(script, /element\('details', 'wizard-step advanced-object-step'\)/);
    assert.match(script, /Blocked: storage source required/);
    assert.match(script, /Template: schema required/);
    assert.match(script, /Ready to run/);
    assert.match(script, /BULK INSERT supports delimited text/);
    assert.match(script, /Remote schema has not been analyzed/);
    assert.match(script, /SQL generation is blocked to prevent a mixed-folder guess/);
    assert.match(script, /Copy full T-SQL/);
    assert.match(script, /Open in MSSQL editor/);
    assert.match(script, /External Table/);
    assert.match(script, /OPENROWSET/);
    assert.match(script, /BULK INSERT/);
    assert.match(script, /setStorageGoal/);
    assert.doesNotMatch(script, /Sign in with Microsoft Entra|Browse Microsoft storage/);
    assert.doesNotMatch(script, /Directory \(tenant\)|Storage account name|Container name/);
    assert.doesNotMatch(script, /label: 'Azure & URLs'/);
    assert.match(
        script,
        /id: 'openrowset'[\s\S]*id: 'create_external_table'[\s\S]*id: 'external_file_format'/,
    );
    assert.match(
        script,
        /renderDocumentationLinks\(container, \(state\.sqlDocumentation \|\| \{\}\)\[kind\] \|\| \[\]\)/,
    );

    const explorer = html.slice(
        html.indexOf('<nav class="file-pane"'),
        html.indexOf('<main class="content"'),
    );
    assert.match(explorer, /Show full paths/);
    assert.doesNotMatch(explorer, /openFolderDialog|openFilesDialog|Change Azure selection/);
    assert.doesNotMatch(explorer, /Choose a source to preview/);

    const toolbar = html.slice(
        html.indexOf('<div class="toolbar"'),
        html.indexOf('</header>'),
    );
    assert.match(toolbar, /Source: <span id="source-label"/);
    assert.match(toolbar, /id="change-source"[\s\S]*>Change<[\s\S]*Target platform[\s\S]*Export all SQL/);
    assert.deepEqual([...toolbar.matchAll(/data-action="([^"]+)"/g)].map((match) => match[1]), [
        'activateLocalSource', 'openFolderDialog', 'openFilesDialog', 'useWorkspaceFolder', 'openAzureBrowser',
        'openPublicSource', 'exportAllSql', 'openInEditor',
    ]);
    assert.match(toolbar, /id="return-to-local"[^>]+hidden/);
    assert.doesNotMatch(toolbar, /role="tab"/);
    assert.doesNotMatch(toolbar, /Storage SQL|default target|Generate T-SQL/);
    assert.doesNotMatch(toolbar, /Current file|analyzeCurrentFile/);
    assert.doesNotMatch(html, /openLocalDialog|analyzeCurrentFile/);
});

test('the local start state offers keyboard-reachable source actions on either surface', () => {
    for (const surface of ['sidebar', 'panel'] as const) {
        const html = render(surface);
        const panel = html.slice(html.indexOf('id="panel"'), html.indexOf('</main>'));
        assert.match(panel, /role="tabpanel"[^>]+aria-labelledby="tab-preview"/);
        const start = panel.slice(panel.indexOf('id="local-start"'), panel.indexOf('id="panel-results"'));
        assert.match(start, /Choose a source to preview data and generate SQL\./);
        assert.deepEqual([...start.matchAll(/data-action="([^"]+)"/g)].map((match) => match[1]), [
            'openFolderDialog', 'openFilesDialog', 'useWorkspaceFolder', 'openAzureBrowser', 'openPublicSource',
        ]);
        assert.match(start, /<summary[^>]*>More sources<[\s\S]*Browse Azure…[\s\S]*Public container URL…/);
        assert.equal((start.match(/class="btn primary"/g) ?? []).length, 2);
        assert.match(start, /aria-label="Open folder to analyze"/);
        assert.match(start, /aria-label="Open files to analyze"/);
        assert.match(start, /aria-label="Use workspace folder as the source"/);
    }
    assert.match(script, /byId\('start-workspace-folder'\)\.hidden = !state\.hasWorkspaceFolder/);
    assert.match(script, /sourceLabel\.title = .*state\.locationTitle/);
    assert.match(render(), /<summary>Show full paths<\/summary>/);
    assert.match(styles, /:focus-visible\s*\{[^}]*--vscode-focusBorder/);
});

test('result tabs consolidate legacy states and bind SQL actions to the selected kind', () => {
    assert.match(script, /id: 'preview'[\s\S]+id: 'schema'[\s\S]+id: 'sql'[\s\S]+id: 'credential_setup'/);
    assert.match(script, /tab === 'metadata' \|\| tab === 'schema'/);
    assert.match(script, /element\('summary', null, 'File details'\)/);
    assert.match(script, /element\('summary', null, 'About this statement'\)/);
    assert.match(script, /element\('span', 'sql-token-' \+ type, match\[0\]\)/);
    assert.match(script, /const kind = block \? block\.dataset\.kind/);
    assert.match(script, /Detected type: /);
    assert.match(script, /'Showing the first '/);
    assert.doesNotMatch(script, /of more rows/);
});

test('the shell has no trace of the removed server flow', () => {
    const html = render().toLowerCase();
    for (const banned of [
        /localhost/,
        /127\.0\.0\.1/,
        /simplebrowser/,
        /\bflask\b/,
        /\bpython\b/,
        /\bpip\b/,
        /\bvenv\b/,
        /\bbackend\b/,
        /\bport\b/,
        /\bspawn\b/,
    ]) {
        assert.ok(!banned.test(html), `the shell still mentions ${banned}`);
    }
});

test('accessibility landmarks and live regions are present', () => {
    const html = render();
    assert.match(html, /class="skip-link"/);
    assert.match(html, /role="status"[^>]*aria-live="polite"/);
    assert.match(html, /id="error" class="error" role="alert"/);
    assert.match(html, /<header class="app-header"[^>]+aria-label="SQL File Detection Tool"/);
    assert.match(html, /role="tablist"/);
    assert.match(html, /role="tabpanel"/);
    assert.match(html, /role="tree"/);
    assert.match(html, /<main class="content" id="main" tabindex="-1">/);
});

// -- bundled renderer -------------------------------------------------------

test('the renderer never constructs markup from strings', () => {
    for (const banned of [
        'innerHTML',
        'outerHTML',
        'insertAdjacentHTML',
        'document.write',
        'eval(',
        'new Function',
        "setAttribute('on",
    ]) {
        assert.ok(!scriptCode.includes(banned), `main.js uses ${banned}`);
    }
});

test('the renderer has no network capability of its own', () => {
    for (const banned of [
        'fetch(',
        'XMLHttpRequest',
        'WebSocket',
        'EventSource',
        'navigator.sendBeacon',
        'import(',
        'localStorage',
        'sessionStorage',
        'document.cookie',
    ]) {
        assert.ok(!scriptCode.includes(banned), `main.js uses ${banned}`);
    }
});

test('the renderer uses the VS Code API only for host messages and bounded view state', () => {
    assert.ok(script.includes('acquireVsCodeApi()'));
    assert.ok(script.includes('vscode.postMessage(message)'));
    assert.ok(script.includes('vscode.getState()'));
    assert.ok(script.includes('vscode.setState({'));
    assert.match(script, /storageUrlDraft:\s*sanitizeStorageUrlDraft/);
    assert.match(script, /function sanitizeStorageUrlDraft/);
    assert.ok(
        script.includes("window.addEventListener('message'"),
        'the renderer must listen for host state',
    );
    assert.ok(
        script.includes("message.type !== 'state'"),
        'the renderer must ignore anything that is not a state envelope',
    );
});

test('the renderer renders values as text, never as markup', () => {
    assert.ok(script.includes('textContent'));
    // Templates are cloned rather than built.
    assert.ok(script.includes('cloneNode(true)'));
});

test('both surfaces expose scoped settings and profile actions without persisting drafts or file identities', () => {
    for (const action of [
        'resetFileSettings', 'undoFileSettings', 'saveImportProfile',
        'applyImportProfile', 'deleteImportProfile', 'resetParserOverride',
    ]) {
        assert.ok(script.includes(`'${action}'`), `${action} is not reachable`);
    }
    assert.match(script, /fileId: target\.dataset\.fileId \|\| null/);
    assert.match(script, /fileId: action\.dataset\.fileId/);
    assert.match(script, /state\.settingsRevision !== message\.state\.settingsRevision/);
    assert.match(script, /function clearFileEdits[\s\S]*'tableName', 'schemaName', 'dataSource', 'credentialName', 'formatName'/);
    assert.match(script, /Reset removes your overrides; it does not reanalyze or deselect the file/);
    const persistedViewState = script.slice(script.indexOf('function persistViewState()'), script.indexOf('function acknowledgePendingEdits'));
    assert.doesNotMatch(persistedViewState, /profileNameDraft|selectedImportProfile|parserOverrides|columnOverrides|fileId|tableName/);
});

test('the stylesheet uses theme variables rather than fixed colours', () => {
    assert.ok(styles.includes('var(--vscode-foreground)'));
    assert.ok(styles.includes('var(--vscode-button-background)'));
    assert.ok(
        !/#[0-9a-f]{3,8}\b/i.test(styles),
        'a literal colour would break light, dark or high contrast themes',
    );
    assert.ok(styles.includes('prefers-reduced-motion'), 'reduced motion must be honoured');
    assert.ok(styles.includes('--vscode-contrastBorder'), 'high contrast borders must be used');
    assert.ok(
        !styles.includes('@import') && !styles.includes('url(http'),
        'the stylesheet must not pull a remote resource',
    );
});

test('the explorer gives the filename its own readable row', () => {
    assert.match(styles, /grid-template-areas:\s*'icon name'\s*'\. meta'/);
    assert.match(styles, /\.file-name[\s\S]*overflow-wrap: anywhere/);
    assert.match(script, /name\.title = file\.label/);
});

test('the sidebar bounds and scrolls its Explorer without clipping actions', () => {
    assert.match(
        styles,
        /body\.surface-sidebar \.layout\s*\{[^}]*min-height:\s*0[^}]*overflow:\s*visible/s,
    );
    assert.match(
        styles,
        /body\.surface-sidebar \.file-pane\s*\{[^}]*min-height:\s*0[^}]*max-height:\s*min\(34vh, 320px\)[^}]*overflow-y:\s*auto/s,
    );
    assert.match(
        styles,
        /body\.surface-sidebar \.file-list\s*\{[^}]*max-height:\s*min\(26vh, 240px\)/s,
    );
});

test('the explorer offers a filter that narrows the listing', () => {
    const html = render();
    assert.match(html, /id="file-filter"/);
    assert.match(html, /aria-label="Filter files by name, folder or format"/);
    assert.match(script, /type:\s*'setFileFilter'/);
    assert.match(script, /fileFilter/);
    assert.match(script, /collapsedFolders:\s*Array\.from/);
    assert.match(script, /persistViewState\(\)/);
    assert.match(html, /No files match this filter/);
    assert.match(script, /byId\('file-empty'\)\.hidden = state\.files\.length === 0 \|\| matches\.length > 0/);
});

test('the renderer keeps the keyboard workflow', () => {
    assert.ok(script.includes("'ArrowDown'"));
    assert.ok(script.includes("'ArrowUp'"));
    assert.ok(script.includes("'Home'"));
    assert.ok(script.includes("'End'"));
    assert.ok(script.includes('aria-selected'));
});
