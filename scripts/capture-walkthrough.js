/**
 * `npm run capture:gif` records the packaged webview UI with the real extension
 * and demo data. The VS Code API is mocked only at the host boundary (including
 * the native folder dialog). Requires an installed Edge or Chrome.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const Module = require('node:module');

const REPO = path.resolve(__dirname, '..');
const MEDIA = path.join(REPO, 'media');
const IMAGES = path.join(REPO, 'docs', 'images');
const { version } = require('../package.json');
const WIDTH = 960;
const HEIGHT = 640;
const FILE = 'employees.csv';
const BROWSERS = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/microsoft-edge',
    '/usr/bin/google-chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];

const COLORS = {
    'font-family': "'Segoe UI', system-ui, sans-serif",
    'font-size': '14px',
    foreground: '#ddd',
    descriptionForeground: '#aaa',
    'editor-background': '#1f1f1f',
    'editor-font-family': "'Cascadia Mono', Consolas, monospace",
    'editor-font-size': '13px',
    'sideBar-background': '#252526',
    'panel-border': '#444',
    focusBorder: '#58a6ff',
    'button-background': '#1876b9',
    'button-foreground': '#fff',
    'button-hoverBackground': '#2685ca',
    'button-secondaryBackground': '#363636',
    'button-secondaryForeground': '#eee',
    'button-secondaryHoverBackground': '#444',
    'input-background': '#313131',
    'input-foreground': '#eee',
    'input-border': '#555',
    'list-activeSelectionBackground': '#094771',
    'list-activeSelectionForeground': '#fff',
    'list-hoverBackground': '#303030',
    'textCodeBlock-background': '#181818',
    'textLink-foreground': '#6eb9ff',
    'textPreformat-foreground': '#d7ba7d',
    'debugTokenExpression-number': '#b5cea8',
    'debugTokenExpression-string': '#ce9178',
    'symbolIcon-fieldForeground': '#9cdcfe',
    'symbolIcon-keywordForeground': '#70abeb',
};

function loadExtension(mock) {
    const load = Module._load;
    Module._load = function patched(request, parent, isMain) {
        return request === 'vscode' ? mock.module : load.call(this, request, parent, isMain);
    };
    try {
        return require('../out/extension');
    } finally {
        Module._load = load;
    }
}

function capturePage(work) {
    const { buildWebviewHtml } = require('../out/ui/webviewShell');
    const shell = buildWebviewHtml({
        nonce: 'capture', cspSource: 'self', scriptUri: './main.js', styleUri: './main.css', surface: 'panel',
    });
    // The capture runs from file://, not the VS Code webview origin.
    const html = shell.replace(/<meta[^>]*http-equiv="Content-Security-Policy"[^>]*>/i, '')
        .replace('</head>', '<link rel="stylesheet" href="./capture.css"></head>');
    assert.notEqual(html, shell);
    fs.writeFileSync(path.join(work, 'index.html'), html);
    for (const file of ['main.js', 'main.css']) {
        fs.copyFileSync(path.join(MEDIA, 'webview', file), path.join(work, file));
    }
    fs.writeFileSync(path.join(work, 'capture.css'), `
        :root { ${Object.entries(COLORS).map(([key, value]) => `--vscode-${key}:${value};`).join('\n')} }
        body { background: var(--vscode-editor-background); padding-bottom: 42px; }
        #capture-caption { position: fixed; inset: auto 0 0; padding: 10px 18px; z-index: 100;
            background: #21262d; color: #f0f6fc; border-top: 1px solid #444; font-size: 15px; }
        #capture-cursor { position: fixed; pointer-events: none; z-index: 101;
            width: 26px; height: 26px; border: 2px solid #f0c674; border-radius: 50%;
            box-shadow: 0 0 0 1px #222; transform: translate(-50%, -50%); }
    `);
    return pathToFileURL(path.join(work, 'index.html')).href;
}

async function record(page, view, url) {
    const { PNG } = require('pngjs');
    const frames = [];
    await page.addInitScript(() => {
        let stored = {};
        window.captureMessages = [];
        window.acquireVsCodeApi = () => ({
            postMessage: (message) => window.captureMessages.push(message),
            getState: () => stored,
            setState: (value) => { stored = value; },
        });
    });
    await page.goto(url);
    const replay = async (ready) => {
        const deadline = Date.now() + 10_000;
        let state;
        do {
            state = view.webview.posted.at(-1)?.state;
            if (state?.error) {
                throw new Error(`The extension reported an error during capture: ${state.error}`);
            }
            if (state && !state.busy && ready(state)) {
                await page.evaluate((snapshot) => window.postMessage({ type: 'state', state: snapshot }, '*'), state);
                return state;
            }
            await new Promise((resolve) => setTimeout(resolve, 25));
        } while (Date.now() < deadline);
        throw new Error(`Timed out waiting for the expected capture state (tab: ${state?.activeTab}).`);
    };
    const action = async (type, interact) => {
        await page.evaluate(() => { window.captureMessages.length = 0; });
        await interact();
        await page.waitForFunction((name) => window.captureMessages.some((message) => message.type === name), type);
        const request = await page.evaluate((name) => window.captureMessages.find((message) => message.type === name), type);
        await view.receive(request);
    };
    const shoot = async (caption, delay, target) => {
        const bounds = target ? await target.boundingBox() : null;
        assert.ok(!target || bounds, `The highlighted control is not visible: ${caption}`);
        await page.evaluate(({ caption, bounds }) => {
            for (const id of ['capture-caption', 'capture-cursor']) {
                document.getElementById(id)?.remove();
                if (id === 'capture-caption' || bounds) {
                    const overlay = document.createElement('div');
                    overlay.id = id;
                    document.body.appendChild(overlay);
                }
            }
            document.getElementById('capture-caption').textContent = caption;
            if (bounds) {
                const cursor = document.getElementById('capture-cursor');
                cursor.style.left = `${bounds.x + bounds.width - 8}px`;
                cursor.style.top = `${bounds.y + bounds.height - 4}px`;
            }
        }, { caption, bounds });
        frames.push({ png: PNG.sync.read(await page.screenshot()), delay });
    };
    const still = async (name) => {
        await page.evaluate(() => {
            document.getElementById('capture-caption')?.remove();
            document.getElementById('capture-cursor')?.remove();
        });
        await page.screenshot({ path: path.join(IMAGES, `extension-${name}.png`) });
    };

    await view.receive({ type: 'setPlatform', platform: 'sql_server_2025' });
    await replay((state) => state.platform === 'sql_server_2025');
    const openFolder = page.locator('#local-start button[data-action="openFolderDialog"]');
    await openFolder.waitFor();
    assert.equal(await page.locator('#app-version').textContent(), `v${version}`);
    await shoot('1. Start with Open folder to browse your local files', 3200, openFolder);
    await action('openFolderDialog', () => openFolder.click());
    await replay((state) => state.files.some((file) => file.label === FILE) && state.preview);
    const change = page.locator('#change-source summary');
    await change.click();
    await page.locator('#change-source[open] [data-action="openFolderDialog"]').waitFor();
    await shoot('Use the single Change menu whenever you want to switch sources', 2700, change);
    await change.click();

    const file = page.locator('[data-file-id]').filter({ hasText: FILE });
    await shoot(`2. Select ${FILE} in the Explorer`, 2300, file);
    await action('selectFile', () => file.click());
    await replay((state) => state.files.some((entry) => entry.label === FILE && entry.id === state.selectedFileId)
        && state.preview?.total_rows === 50);
    await page.locator('.preview-sql-type').first().waitFor();
    await page.getByText('Showing 25 of 50 rows', { exact: true }).waitFor();
    await page.getByRole('columnheader').filter({ hasText: 'emp_id' }).waitFor();
    await shoot('Preview rows and see the SQL types for the selected target', 4200);
    await still('preview');

    const platform = page.locator('#platform');
    await shoot('3. Change the target from SQL Server 2025 to Azure SQL Database', 2800, platform);
    await action('setPlatform', () => platform.selectOption('azure_sql_db'));
    await replay((state) => state.platform === 'azure_sql_db');
    const sql = page.getByRole('tab', { name: 'SQL', exact: true });
    await shoot('Open SQL to see the statements for Azure SQL Database', 2000, sql);
    await action('setTab', () => sql.click());
    await replay((state) => state.activeTab === 'create_table');
    await page.getByRole('textbox', { name: 'Data source name' }).waitFor();
    await page.getByRole('textbox', { name: 'Storage location' }).waitFor();
    await page.locator('.sql-token-keyword').first().waitFor();
    assert.equal(await page.locator('.sql-about').getAttribute('open'), null);
    await shoot('Read highlighted T-SQL, with statement notes folded and optional source inputs above', 5700);
    await still('sql');
    return frames;
}

async function main() {
    const { chromium } = require('playwright-core');
    const { GIFEncoder, quantize, applyPalette } = require('gifenc');
    const { createMockVscode } = require('../out/test/mocks/vscode');
    const executablePath = BROWSERS.find((file) => fs.existsSync(file));
    if (!executablePath) {
        throw new Error('No installed Edge or Chrome found to capture with.');
    }
    const mock = createMockVscode();
    mock.state.context.extension = { packageJSON: { version } };
    const samples = path.join(REPO, 'data sample');
    mock.state.workspaceRoot = samples;
    mock.module.window.showOpenDialog = async (options) => {
        assert.equal(options.canSelectFolders, true);
        assert.equal(options.canSelectFiles, false);
        return [mock.module.Uri.file(path.join(samples, 'csv'))];
    };
    const extension = loadExtension(mock);
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sfdt-gif-'));
    let browser;
    try {
        extension.activate(mock.state.context);
        const view = mock.state.makeView();
        await mock.state.views.get('sqlFileDetectionTool.sidebar').resolveWebviewView(view, {},
            { isCancellationRequested: false });
        browser = await chromium.launch({ executablePath });
        const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT } });
        const pageErrors = [];
        page.on('pageerror', (error) => pageErrors.push(error.message));
        const url = capturePage(work);
        const frames = await record(page, view, url);
        assert.deepEqual(pageErrors, []);
        const encoder = GIFEncoder();
        for (const { png, delay } of frames) {
            const palette = quantize(png.data, 256, { format: 'rgb565' });
            encoder.writeFrame(applyPalette(png.data, palette, 'rgb565'), WIDTH, HEIGHT, { palette, delay });
        }
        encoder.finish();
        const bytes = Buffer.from(encoder.bytes());
        assert.ok(bytes.length < 1.5 * 1024 * 1024, 'The walkthrough exceeds 1.5 MiB.');
        const target = path.join(MEDIA, `sql-file-detection-tool-walkthrough-${version}.gif`);
        fs.writeFileSync(target, bytes);
        const seconds = frames.reduce((sum, { delay }) => sum + delay, 0) / 1000;
        console.log(`Wrote ${path.relative(REPO, target)}: ${WIDTH}x${HEIGHT}, ${seconds}s, ${bytes.length} bytes.`);
    } finally {
        await browser?.close();
        extension.deactivate();
        fs.rmSync(work, { recursive: true, force: true });
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
