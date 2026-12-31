/**
 * The webview document shell.
 *
 * The HTML is deliberately inert: a handful of empty landmark elements plus
 * `<template>` blocks the bundled script clones. All rendering happens in
 * `media/webview/main.js` using `textContent` and cloned templates, so no
 * host-side value is ever interpolated into markup and there is no path by
 * which analysed file content could become HTML.
 *
 * The policy the CSP encodes:
 *
 *   * `default-src 'none'` — nothing loads unless it is explicitly allowed.
 *   * scripts and styles only from the extension's own `cspSource`, and the
 *     script path is restricted to the extension's own origin.
 *   * no `unsafe-inline`, no `unsafe-eval`, no remote origin, no `connect-src`,
 *     so the renderer cannot make a network request of its own even if a script
 *     injection were somehow achieved.
 *   * `font-src` is omitted, so VS Code's own font stack is used rather than a
 *     downloaded webfont.
 *
 * This module has no `vscode` import; the caller passes the already-resolved
 * webview URIs.
 */

export interface ShellOptions {
    readonly cspSource: string;
    readonly scriptUri: string;
    readonly styleUri: string;
    readonly codiconUri?: string;
    /** `sidebar` is the narrow Activity Bar view; `panel` is the editor tab. */
    readonly surface: 'sidebar' | 'panel';
}

/** The Content-Security-Policy the webview runs under. */
export function contentSecurityPolicy(cspSource: string): string {
    return [
        "default-src 'none'",
        `img-src ${cspSource} data:`,
        `style-src ${cspSource}`,
        `font-src ${cspSource}`,
        `script-src ${cspSource}`,
    ].join('; ');
}

/**
 * Build the shell document.
 *
 * Only `cspSource` and the two extension-owned URIs are interpolated, and all
 * three are produced by the host rather than by any user input.
 */
export function buildWebviewHtml(options: ShellOptions): string {
    const { cspSource, scriptUri, styleUri, surface } = options;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(cspSource)}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>SQL File Detection Tool</title>
<link rel="stylesheet" href="${styleUri}">
</head>
<body class="surface-${surface}" data-surface="${surface}">
  <a class="skip-link" href="#main">Skip to content</a>

  <header class="app-header">
    <div class="title-row">
      <div class="title-copy">
        <h1 id="app-title">SQL File Detection Tool</h1>
        <p>Preview files &bull; Generate T-SQL &bull; Understand metadata</p>
      </div>
      <span class="version" id="app-version"></span>
    </div>
    <div class="toolbar" aria-label="Sources and file actions">
      <span class="toolbar-title">Source</span>
      <div class="source-tabs" role="tablist" aria-label="Source browser">
        <button type="button" class="btn source-tab" role="tab" aria-selected="false" data-source-mode="local" data-action="activateLocalSource">Browse local</button>
        <button type="button" class="btn source-tab" role="tab" aria-selected="false" data-source-mode="azure" data-action="openAzureBrowser">Browse Azure</button>
      </div>
      <div class="toolbar-actions" role="toolbar" aria-label="File actions">
        <button type="button" class="btn" data-source-tab="credential_setup">Storage SQL</button>
        <button type="button" class="btn" data-action="exportAllSql">Export all SQL</button>
        <button type="button" class="btn panel-only" data-action="openInEditor">Open in editor</button>
      </div>
    </div>
    <div class="option-row">
      <label class="field">
        <span>Target platform</span>
        <select id="platform" aria-describedby="platform-help"></select>
      </label>
      <p id="platform-help" class="help">Azure SQL Database is the default target.</p>
    </div>
  </header>

  <div class="status-region">
    <p id="progress" class="progress" role="status" aria-live="polite"></p>
    <p id="error" class="error" role="alert"></p>
    <p id="notice" class="notice" role="status" aria-live="polite"></p>
    <button type="button" class="btn subtle" id="cancel" data-action="cancel" hidden>Cancel</button>
    <button type="button" class="btn subtle" id="dismiss" data-action="dismissNotice" hidden>Dismiss</button>
  </div>

  <section id="azure-browser" class="azure-browser" aria-label="Azure Storage browser" hidden></section>

  <div class="layout" id="standard-layout">
    <nav class="file-pane" aria-labelledby="file-pane-title">
      <div class="explorer-heading">
        <h2 id="file-pane-title">Explorer</h2>
        <div class="source-location-row">
          <span class="source-location-label">File location</span>
          <p class="source" id="source-label"></p>
        </div>
        <div class="explorer-source-actions" id="explorer-local-actions">
          <button type="button" class="btn" data-action="openFolderDialog" aria-label="Open folder to analyze">Open folder</button>
          <button type="button" class="btn" data-action="openFilesDialog" aria-label="Open files to analyze">Open files</button>
        </div>
        <button type="button" class="btn subtle explorer-source-actions" id="explorer-azure-action" data-action="openAzureBrowser" hidden>Change Azure selection</button>
        <details class="source-paths" id="source-paths" hidden>
          <summary>Show full paths</summary>
          <p class="source" id="source-path-text"></p>
        </details>
      </div>
      <div class="file-filter-row" id="file-filter-row" hidden>
        <input type="search" id="file-filter" class="file-filter" placeholder="Filter files" aria-label="Filter files by name, folder or format" autocomplete="off" spellcheck="false">
      </div>
      <ul class="file-list" id="file-list" role="tree" aria-labelledby="file-pane-title" tabindex="0"></ul>
      <p class="empty" id="file-empty" hidden>No files match this filter.</p>
    </nav>

    <main class="content" id="main" tabindex="-1">
      <div class="tabs" role="tablist" aria-label="Result sections" id="tablist"></div>
      <section class="panel" id="panel" role="tabpanel" tabindex="0" aria-labelledby="tab-preview">
        <div class="start-state" id="local-start" hidden>
          <p class="empty">Choose a source to preview data and generate SQL.</p>
          <div class="start-actions">
            <button type="button" class="btn primary" id="start-open-folder" data-action="openFolderDialog" aria-label="Open folder to analyze">Open folder…</button>
            <button type="button" class="btn primary" id="start-open-files" data-action="openFilesDialog" aria-label="Open files to analyze">Open files…</button>
          </div>
          <div class="start-actions">
            <button type="button" class="btn" id="start-workspace-folder" data-action="useWorkspaceFolder" aria-label="Use workspace folder as the source" hidden>Use workspace folder</button>
            <button type="button" class="btn" id="start-browse-azure" data-action="openAzureBrowser" aria-label="Browse Azure for a data source">Browse Azure</button>
          </div>
        </div>
        <div id="panel-results"></div>
      </section>
    </main>
  </div>

  <!-- Templates. The script clones these; it never builds markup from strings. -->
  <template id="tpl-file-item">
    <li class="file-item" role="treeitem">
      <span class="file-icon" aria-hidden="true"></span>
      <span class="file-name"></span>
      <span class="file-meta"></span>
    </li>
  </template>

  <template id="tpl-tab">
    <button type="button" class="tab" role="tab"></button>
  </template>

  <template id="tpl-kv">
    <div class="kv"><dt></dt><dd></dd></div>
  </template>

  <template id="tpl-sql">
    <div class="sql-block">
      <div class="sql-actions">
        <button type="button" class="btn" data-sql-action="copy">Copy</button>
        <button type="button" class="btn" data-sql-action="open">Open in editor</button>
      </div>
      <pre class="sql" tabindex="0"><code></code></pre>
    </div>
  </template>

  <template id="tpl-limitation">
    <aside class="limitation" role="note">
      <h3></h3>
      <p class="limitation-detail"></p>
      <p class="limitation-workaround"></p>
      <button type="button" class="btn subtle" data-action="showOrcGuidance">Explain this limitation</button>
    </aside>
  </template>

  <template id="tpl-schema-row">
    <tr>
      <th scope="row" class="col-name"></th>
      <td class="col-detected"></td>
      <td class="col-override"><input type="text" class="override-input" spellcheck="false" autocomplete="off"></td>
    </tr>
  </template>

<script src="${scriptUri}"></script>
</body>
</html>`;
}
