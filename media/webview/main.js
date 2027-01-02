/*
 * The native SQL File Detection Tool webview.
 *
 * Runs inside a VS Code webview under a strict CSP: this file is the only
 * script the document may load, restricted to the extension's own origin. It
 * therefore avoids, on purpose and permanently:
 *
 *   * `innerHTML`, `outerHTML`, `insertAdjacentHTML` and `document.write`
 *   * `eval`, `new Function`, `setTimeout('string')`
 *   * inline event handler attributes
 *   * `fetch`, `XMLHttpRequest`, `WebSocket` and any other network API
 *
 * Every value that comes from the host is placed with `textContent` or as a
 * form control `value`, so analysed file content can never become markup. All
 * markup comes from cloning the `<template>` elements in the shell document.
 *
 * Product state always comes from the host snapshot. The renderer keeps only
 * transient view state such as pending edits, focus, scroll and collapsed
 * folders, so the Activity Bar view and editor panel cannot disagree on data.
 */

/* eslint-env browser */
(function () {
    'use strict';

    const vscode = acquireVsCodeApi();
    const restored = vscode.getState();
    const restoredViewState = restored && typeof restored === 'object' ? restored : {};

    const TABS = [
        { id: 'preview', label: 'Preview' },
        { id: 'schema', label: 'Schema' },
        { id: 'sql', label: 'SQL' },
        { id: 'credential_setup', label: 'Storage setup' },
    ];
    const SQL_KINDS = [
        { id: 'create_table', label: 'Create table' },
        { id: 'bulk_insert', label: 'Bulk insert' },
        { id: 'openrowset', label: 'OPENROWSET' },
        { id: 'create_external_table', label: 'External table' },
        { id: 'external_file_format', label: 'File format' },
    ];
    const LEGACY_SQL_KINDS = new Map([
        ['copy_into', 'openrowset'], ['json_functions', 'openrowset'],
        ['for_json', 'openrowset'], ['best_practices', 'create_table'],
    ]);
    let lastSqlKind = restoredViewState.sqlKind || restoredViewState.activeTab || '';
    let fileDetailsOpen = false;
    const expandedSqlComments = new Set();

    const SUPPORT_LABEL = {
        supported: 'Fully analysed',
        recognition_only: 'Recognised only',
        unsupported_native: 'Not analysed natively',
    };

    const AZURE_FORMATS = [
        'all',
        'CSV',
        'TSV',
        'JSON',
        'JSONL',
        'NDJSON',
        'PARQUET',
        'ORC',
        'RC',
    ];

    function restoredText(value, maximumLength) {
        return typeof value === 'string' ? value.slice(0, maximumLength) : '';
    }

    function sanitizeStorageUrlDraft(value) {
        const text = restoredText(value, 4096);
        const query = text.indexOf('?');
        const fragment = text.indexOf('#');
        const suffixes = [query, fragment].filter(function (index) {
            return index >= 0;
        });
        return suffixes.length === 0 ? text : text.slice(0, Math.min.apply(null, suffixes));
    }

    let state = null;
    /** Values the user is mid-edit, so a state push cannot yank the caret. */
    const pendingEdits = new Map();
    const debounceTimers = new Map();
    const collapsedFolders = new Set(
        Array.isArray(restoredViewState.collapsedFolders)
            ? restoredViewState.collapsedFolders
                .filter(function (value) {
                    return typeof value === 'string';
                })
                .slice(0, 200)
            : [],
    );
    /** Renderer-only view state: the Explorer filter query and its source. */
    let fileFilter = restoredText(restoredViewState.fileFilter, 256);
    let lastSourceLabel = restoredText(restoredViewState.lastSourceLabel, 1024) || null;
    let azureSubscriptionQuery = restoredText(restoredViewState.azureSubscriptionQuery, 256);
    let azureAccountQuery = restoredText(restoredViewState.azureAccountQuery, 256);
    let azureEntryQuery = restoredText(restoredViewState.azureEntryQuery, 256);
    let azureFormat = AZURE_FORMATS.includes(restoredViewState.azureFormat)
        ? restoredViewState.azureFormat
        : 'all';
    let azureReturnFocus = null;
    let azureEntryFocus = null;
    let azureView = null;
    let renderingPanel = false;
    const submittedSqlSource = new Map();
    let publicContainerFormOpen = false;
    let publicContainerUrlDraft = '';
    let publicContainerPrefixDraft = '';
    let advancedObjectNamesOpen = restoredViewState.advancedObjectNamesOpen === true;
    let fileSettingsOpen = restoredViewState.fileSettingsOpen === true;
    let parserSettingsOpen = restoredViewState.parserSettingsOpen === true;
    let profileNameDraft = '';
    let selectedImportProfile = '';
    const restoredStorageUrlDraft = sanitizeStorageUrlDraft(
        restoredViewState.storageUrlDraft,
    );
    if (restoredStorageUrlDraft) {
        pendingEdits.set('knownStorageUrl', restoredStorageUrlDraft);
    }
    const restoredPreviewRows = restoredText(restoredViewState.previewRowsDraft, 8);
    if (restoredPreviewRows) {
        pendingEdits.set('previewRows', restoredPreviewRows);
    }

    // -- helpers -------------------------------------------------------------

    function byId(id) {
        return document.getElementById(id);
    }

    function post(message) {
        vscode.postMessage(message);
    }

    function persistViewState() {
        vscode.setState({
            sqlKind: lastSqlKind,
            fileFilter: fileFilter,
            lastSourceLabel: lastSourceLabel,
            collapsedFolders: Array.from(collapsedFolders).slice(0, 200),
            azureSubscriptionQuery: azureSubscriptionQuery,
            azureAccountQuery: azureAccountQuery,
            azureEntryQuery: azureEntryQuery,
            azureFormat: azureFormat,
            advancedObjectNamesOpen: advancedObjectNamesOpen,
            fileSettingsOpen: fileSettingsOpen,
            parserSettingsOpen: parserSettingsOpen,
            storageUrlDraft: sanitizeStorageUrlDraft(
                pendingEdits.get('knownStorageUrl') || '',
            ),
            previewRowsDraft: restoredText(
                pendingEdits.get('previewRows'),
                8,
            ),
        });
    }

    function acknowledgePendingEdits(nextState) {
        const scalarFields = {
            tableName: 'tableName',
            schemaName: 'schemaName',
            dataSource: 'dataSource',
            credentialName: 'credentialName',
            formatName: 'formatName',
        };
        Object.keys(scalarFields).forEach(function (key) {
            const active = document.activeElement;
            const editing = active && active.dataset && active.dataset.edit === key;
            const draft = pendingEdits.get(key);
            const accepted = String(nextState[scalarFields[key]] || '');
            if (
                pendingEdits.has(key)
                && (accepted === draft || (!editing && accepted === draft.trim()))
            ) {
                pendingEdits.delete(key);
            }
        });
        if (
            pendingEdits.has('previewRows')
            && String(nextState.previewRows) === pendingEdits.get('previewRows')
        ) {
            pendingEdits.delete('previewRows');
        }
        for (const key of Array.from(pendingEdits.keys())) {
            if (key.startsWith('parser:')) {
                const option = key.slice('parser:'.length);
                if (String(nextState.parserOverrides[option] ?? '') === pendingEdits.get(key)) {
                    pendingEdits.delete(key);
                }
            } else if (key.startsWith('override:')) {
                const column = key.slice('override:'.length);
                if (
                    String(nextState.columnOverrides[column] ?? '').replace(/ +/g, '').toUpperCase()
                    === pendingEdits.get(key).trim().replace(/ +/g, '').toUpperCase()
                ) {
                    pendingEdits.delete(key);
                }
            }
        }
        persistViewState();
    }

    function renderDocumentationLinks(container, links) {
        if (!links || links.length === 0) {
            return;
        }
        const group = element('div', 'documentation-links');
        links.forEach(function (link) {
            const button = element('button', 'documentation-link', link.label + ' (external)');
            button.type = 'button';
            button.dataset.documentation = link.id;
            button.title = link.label + ' - opens Microsoft Learn externally';
            button.setAttribute('aria-label', link.label + ' (opens externally)');
            group.appendChild(button);
        });
        container.appendChild(group);
    }

    function debounce(key, fn, ms) {
        const existing = debounceTimers.get(key);
        if (existing !== undefined) {
            clearTimeout(existing);
        }
        debounceTimers.set(
            key,
            setTimeout(function () {
                debounceTimers.delete(key);
                fn();
            }, ms),
        );
    }

    function cancelDebounce(key) {
        const timer = debounceTimers.get(key);
        if (timer !== undefined) {
            clearTimeout(timer);
            debounceTimers.delete(key);
        }
    }

    function clearFileEdits() {
        function fileEdit(key) {
            return ['tableName', 'schemaName', 'dataSource', 'credentialName', 'formatName'].includes(key)
                || key.startsWith('parser:') || key.startsWith('override:');
        }
        for (const key of Array.from(debounceTimers.keys())) {
            if (fileEdit(key)) {
                cancelDebounce(key);
            }
        }
        for (const key of Array.from(pendingEdits.keys())) {
            if (fileEdit(key)) {
                pendingEdits.delete(key);
            }
        }
        persistViewState();
    }

    function clear(node) {
        while (node.firstChild) {
            node.removeChild(node.firstChild);
        }
    }

    function template(id) {
        const tpl = byId(id);
        return tpl.content.firstElementChild.cloneNode(true);
    }

    function element(tag, className, text) {
        const node = document.createElement(tag);
        if (className) {
            node.className = className;
        }
        if (text !== undefined && text !== null) {
            node.textContent = String(text);
        }
        return node;
    }

    function formatBytes(bytes) {
        if (typeof bytes !== 'number' || !isFinite(bytes) || bytes < 0) {
            return '';
        }
        const units = ['B', 'KB', 'MB', 'GB', 'TB'];
        let value = bytes;
        let unit = 0;
        while (value >= 1024 && unit < units.length - 1) {
            value /= 1024;
            unit += 1;
        }
        return (unit === 0 ? value : value.toFixed(1)) + ' ' + units[unit];
    }

    function cellText(value) {
        if (value === null || value === undefined) {
            return 'NULL';
        }
        if (typeof value === 'boolean') {
            return value ? 'true' : 'false';
        }
        return String(value);
    }

    function editable(key, fallback) {
        return pendingEdits.has(key) ? pendingEdits.get(key) : fallback;
    }

    function commitSqlSourceEdit(edit) {
        if (pendingEdits.has(edit)) {
            const value = pendingEdits.get(edit);
            pendingEdits.delete(edit);
            submittedSqlSource.set(edit, value);
            post({ type: 'setSqlSource', field: edit.slice(4), value: value });
        }
    }

    function captureFocus() {
        const active = document.activeElement;
        if (!active || !active.dataset) {
            return null;
        }
        const identity = {
            id: active.id || '',
            edit: active.dataset.edit || '',
            column: active.dataset.column || '',
            parserOption: active.dataset.parserOption || '',
        };
        if (!identity.id && !identity.edit && !identity.parserOption) {
            return null;
        }
        let start = null;
        let end = null;
        let direction = null;
        if (typeof active.selectionStart === 'number') {
            start = active.selectionStart;
            end = active.selectionEnd;
            direction = active.selectionDirection;
        }
        return { identity: identity, start: start, end: end, direction: direction };
    }

    function restoreFocus(snapshot) {
        if (!snapshot) {
            return;
        }
        const identity = snapshot.identity;
        let control = identity.id ? byId(identity.id) : null;
        if (!control) {
            const controls = document.querySelectorAll('[data-edit], [data-parser-option]');
            control = Array.prototype.find.call(controls, function (candidate) {
                return (
                    (candidate.dataset.edit || '') === identity.edit
                    && (candidate.dataset.column || '') === identity.column
                    && (candidate.dataset.parserOption || '') === identity.parserOption
                );
            });
        }
        if (!control) {
            return;
        }
        control.focus({ preventScroll: true });
        if (
            snapshot.start !== null
            && snapshot.end !== null
            && typeof control.setSelectionRange === 'function'
        ) {
            const length = typeof control.value === 'string' ? control.value.length : 0;
            control.setSelectionRange(
                Math.min(snapshot.start, length),
                Math.min(snapshot.end, length),
                snapshot.direction || 'none',
            );
        }
    }

    // -- rendering -----------------------------------------------------------

    function renderHeader() {
        byId('app-version').textContent = state.version ? 'v' + state.version : '';

        const platform = byId('platform');
        if (platform.options.length !== state.platforms.length) {
            clear(platform);
            state.platforms.forEach(function (entry) {
                const option = element('option', null, entry.label);
                option.value = entry.id;
                platform.appendChild(option);
            });
        }
        platform.value = state.platform;
    }

    function renderStatus() {
        byId('progress').textContent = state.progress || '';
        byId('error').textContent = state.error || '';
        byId('notice').textContent = state.notice || '';
        byId('cancel').hidden = !state.busy;
        byId('dismiss').hidden = !state.error && !state.notice;
        document.querySelectorAll('.toolbar .btn').forEach(function (button) {
            button.disabled = state.busy;
        });
    }

    function azureStateCard(title, detail, primaryLabel, primaryAction) {
        const card = element('section', 'azure-state-card');
        card.appendChild(element('div', 'azure-cloud-mark', '☁'));
        card.appendChild(element('h2', null, title));
        card.appendChild(element('p', null, detail));
        if (primaryLabel && primaryAction) {
            card.appendChild(actionButton(primaryLabel, primaryAction, 'btn primary'));
        }
        return card;
    }

    function azureSelect(label, id, items, selected, key) {
        const field = element('label', 'field azure-identity-field');
        field.appendChild(element('span', null, label));
        const select = document.createElement('select');
        select.id = id;
        select.dataset.azureSelect = key;
        items.forEach(function (item) {
            const option = element('option', null, item.label);
            option.value = item.id;
            option.selected = item.id === selected;
            select.appendChild(option);
        });
        select.disabled = state.azure.phase === 'loading' || items.length === 0;
        field.appendChild(select);
        return field;
    }

    function azureSubscriptionSelect(items, selected) {
        const field = element('label', 'field azure-identity-field azure-subscription-field');
        field.appendChild(element('span', null, 'Subscription'));

        const search = document.createElement('input');
        search.id = 'azure-subscription-search';
        search.type = 'search';
        search.placeholder = 'Search subscriptions';
        search.autocomplete = 'off';
        search.spellcheck = false;
        search.value = azureSubscriptionQuery;
        search.disabled = state.azure.phase === 'loading' || items.length === 0;
        search.setAttribute('aria-label', 'Search subscriptions');
        field.appendChild(search);

        const query = azureSubscriptionQuery.trim().toLocaleLowerCase();
        const filtered = items.filter(function (item) {
            return (
                !query
                || item.id === selected
                || item.label.toLocaleLowerCase().includes(query)
            );
        });
        const select = document.createElement('select');
        select.id = 'azure-browser-subscription';
        select.dataset.azureSelect = 'subscription';
        filtered.forEach(function (item) {
            const option = element('option', null, item.label);
            option.value = item.id;
            option.selected = item.id === selected;
            select.appendChild(option);
        });
        select.disabled = state.azure.phase === 'loading' || filtered.length === 0;
        field.appendChild(select);

        if (query) {
            const matchCount = filtered.filter(function (item) {
                return item.label.toLocaleLowerCase().includes(query);
            }).length;
            field.appendChild(
                element(
                    'span',
                    'azure-subscription-count',
                    matchCount + ' of ' + items.length + ' subscriptions',
                ),
            );
        }
        return field;
    }

    function selectedAzureAccount() {
        return state.azure.accounts.find(function (account) {
            return account.id === state.azure.selectedAccountId;
        }) || null;
    }

    function publicContainerForm() {
        const form = element('form', 'azure-public-form');
        form.id = 'azure-public-container-form';
        form.appendChild(element('h2', null, 'Open public container'));
        const help = element(
            'p',
            'help',
            'Use a known Azure Blob container. Container-level public access is required to list it; Blob-level access only permits reading known blobs. Accounts and containers cannot be discovered anonymously. No Microsoft sign-in, SAS, or key is used.',
        );
        help.id = 'azure-public-container-help';
        form.appendChild(help);
        [
            {
                id: 'azure-public-container-url',
                label: 'HTTPS or ABS container URL',
                placeholder: 'https://account.blob.core.windows.net/container',
                value: publicContainerUrlDraft,
                maxLength: 2048,
            },
            {
                id: 'azure-public-container-prefix',
                label: 'Folder prefix (optional)',
                placeholder: 'folder/subfolder/',
                value: publicContainerPrefixDraft,
                maxLength: 1024,
            },
        ].forEach(function (config) {
            const field = element('label', 'field');
            field.appendChild(element('span', null, config.label));
            const input = document.createElement('input');
            input.id = config.id;
            input.type = 'text';
            input.value = config.value;
            input.placeholder = config.placeholder;
            input.maxLength = config.maxLength;
            input.autocomplete = 'off';
            input.spellcheck = false;
            input.setAttribute('aria-describedby', help.id);
            field.appendChild(input);
            form.appendChild(field);
        });
        const submit = actionButton(
            'Browse public container',
            'azureBrowserOpenPublicContainer',
            'btn primary',
        );
        submit.type = 'submit';
        form.appendChild(submit);
        form.appendChild(element(
            'p',
            'help',
            'Only listing metadata is read. URLs with credentials, explicit ports, query strings (including SAS), or fragments are rejected. Nothing entered here is saved.',
        ));
        return form;
    }

    function submitPublicContainer() {
        const url = byId('azure-public-container-url');
        const prefix = byId('azure-public-container-prefix');
        if (!url || !prefix) {
            return;
        }
        const request = {
            type: 'azureBrowserOpenPublicContainer',
            url: url.value,
            prefix: prefix.value,
            preserveSource: true,
        };
        publicContainerFormOpen = false;
        publicContainerUrlDraft = '';
        publicContainerPrefixDraft = '';
        post(request);
    }

    function renderAzureBrowser() {
        const browser = byId('azure-browser');
        const standard = byId('standard-layout');
        const azure = state.azure;
        const view = azureView || azure.mode;
        const publicMode = view === 'public';
        const hostPublicMode = azure.mode === 'public';
        browser.hidden = !azure.open;
        standard.hidden = azure.open;
        byId('app-title').hidden = azure.open;
        if (!azure.open) {
            return;
        }
        const overflowOpen = Boolean(byId('azure-overflow')?.open);
        clear(browser);

        const bar = element('div', 'azure-browser-bar');
        const back = actionButton('← Back', 'azureBrowserClose', 'btn subtle');
        back.id = 'azure-back';
        bar.appendChild(back);
        const modes = element('div', 'azure-modes');
        modes.setAttribute('role', 'group');
        modes.setAttribute('aria-label', 'Azure browsing mode');
        [['authenticated', 'Signed in'], ['public', 'Public container']].forEach(function ([mode, label]) {
            const button = actionButton(label, 'switchAzureView', 'btn');
            button.id = 'azure-mode-' + mode;
            button.dataset.mode = mode;
            button.setAttribute('aria-pressed', mode === view ? 'true' : 'false');
            modes.appendChild(button);
        });
        bar.appendChild(modes);
        const hasListing = publicMode === hostPublicMode && azure.phase !== 'signedOut'
            && (!publicMode || azure.publicContainer);
        if (hasListing) {
            const overflow = element('details', 'action-menu azure-overflow');
            overflow.id = 'azure-overflow';
            overflow.open = overflowOpen;
            const summary = element('summary', 'btn subtle', '⋯');
            summary.id = 'azure-overflow-trigger';
            summary.setAttribute('aria-label', 'Azure account details and actions');
            overflow.appendChild(summary);
            const actions = element('div', 'action-menu-items');
            const account = publicMode ? azure.publicContainer.accountName : azure.identity?.label;
            if (account) {
                actions.appendChild(element('p', 'azure-account-details', account));
            }
            actions.appendChild(element('p', 'help', publicMode
                ? 'Read-only listing · no anonymous account or container discovery'
                : 'Azure public cloud · read-only browsing'));
            const refresh = actionButton('Refresh', 'azureBrowserRefresh', 'btn');
            refresh.disabled = azure.phase === 'loading';
            actions.appendChild(refresh);
            if (publicMode) {
                actions.appendChild(actionButton('Change container', 'editPublicContainer', 'btn'));
            } else {
                actions.appendChild(actionButton('Connect to Azure', 'azureBrowserConnect', 'btn'));
            }
            actions.appendChild(actionButton('Disconnect', 'azureBrowserDisconnect', 'btn'));
            overflow.appendChild(actions);
            bar.appendChild(overflow);
        }
        browser.appendChild(bar);

        if (publicMode && (publicContainerFormOpen || !hasListing)) {
            browser.appendChild(publicContainerForm());
            if (!hostPublicMode || !azure.errorKind) {
                return;
            }
        }

        if (!publicMode && (azure.phase === 'signedOut' || hostPublicMode)) {
            const signedOut = azureStateCard(
                'Browse Azure Storage',
                (!hostPublicMode && azure.message) || 'Connect with VS Code Microsoft authentication to browse Azure public cloud read-only.',
                'Connect to Azure',
                'azureBrowserConnect',
            );
            signedOut.appendChild(
                element(
                    'p',
                    'azure-privacy-copy',
                    'Tokens remain in the extension host and are never stored, logged, or sent to this webview.',
                ),
            );
            signedOut.appendChild(
                element(
                    'p',
                    'azure-privacy-copy',
                    'Subscription Reader access lists accounts; account-level Storage Blob Data Reader is required to list containers and files.',
                ),
            );
            browser.appendChild(signedOut);
            return;
        }

        if (!publicMode) {
            const identity = element('div', 'azure-identity-bar');
            identity.appendChild(
                azureSelect(
                    'Tenant',
                    'azure-browser-tenant',
                    azure.tenants,
                    azure.selectedTenantId,
                    'tenant',
                ),
            );
            identity.appendChild(
                azureSubscriptionSelect(
                    azure.subscriptions,
                    azure.selectedSubscriptionId,
                ),
            );
            browser.appendChild(identity);
        }

        if (!publicMode && azure.phase === 'loading' && azure.accounts.length === 0) {
            browser.appendChild(
                azureStateCard(
                    'Loading Azure…',
                    azure.message || 'Reading Azure metadata.',
                    null,
                    null,
                ),
            );
            return;
        }

        const layout = element('div', publicMode ? 'azure-layout azure-public-layout' : 'azure-layout');
        const accountsPane = element('aside', 'azure-accounts-pane');
        const accountsHeading = element('div', 'azure-pane-heading');
        accountsHeading.appendChild(element('h2', null, 'Storage accounts'));
        accountsHeading.appendChild(
            element('span', 'azure-count', String(azure.accounts.length)),
        );
        accountsPane.appendChild(accountsHeading);
        const accountSearch = document.createElement('input');
        accountSearch.type = 'search';
        accountSearch.id = 'azure-account-search';
        accountSearch.placeholder = 'Name, resource group, or region';
        accountSearch.setAttribute('aria-label', 'Search Storage accounts');
        accountSearch.value = azureAccountQuery;
        accountsPane.appendChild(accountSearch);
        const accountList = element('div', 'azure-account-list');
        const accountQuery = azureAccountQuery.trim().toLowerCase();
        const matchingAccounts = azure.accounts.filter(function (account) {
            return [
                account.name,
                account.resourceGroup,
                account.location,
                account.hns ? 'ADLS Gen2' : 'Blob Storage',
            ].join(' ').toLowerCase().includes(accountQuery);
        });
        matchingAccounts.forEach(function (account) {
            const button = element('button', 'azure-account-card');
            button.type = 'button';
            button.dataset.azureAccount = account.id;
            button.setAttribute(
                'aria-pressed',
                account.id === azure.selectedAccountId ? 'true' : 'false',
            );
            button.appendChild(element('strong', null, account.name));
            button.appendChild(
                element(
                    'span',
                    'azure-account-kind',
                    account.hns ? 'ADLS Gen2 / HNS' : 'Blob Storage',
                ),
            );
            button.appendChild(
                element(
                    'span',
                    'azure-account-meta',
                    account.resourceGroup + ' · ' + account.location,
                ),
            );
            accountList.appendChild(button);
        });
        if (matchingAccounts.length === 0) {
            accountList.appendChild(
                element('p', 'azure-empty', 'No Storage accounts match this filter.'),
            );
        }
        accountsPane.appendChild(accountList);
        if (!publicMode) {
            layout.appendChild(accountsPane);
        }

        const browsePane = element('section', 'azure-browse-pane');
        const selectedAccount = publicMode && azure.publicContainer
            ? {
                name: azure.publicContainer.accountName,
                hns: false,
                resourceGroup: 'Known public container',
                location: 'No sign-in',
            }
            : selectedAzureAccount();
        if (azure.phase === 'error' && !selectedAccount) {
            const title =
                publicMode
                    ? 'Could not open public container'
                    : azure.errorKind === 'controlAccess'
                    ? 'Azure management access denied'
                    : 'Could not list Azure resources';
            browsePane.appendChild(
                azureStateCard(
                    title,
                    azure.message || 'Retry the request.',
                    publicMode ? null : 'Retry',
                    publicMode ? null : 'azureBrowserRetry',
                ),
            );
            layout.appendChild(browsePane);
            browser.appendChild(layout);
            return;
        }
        if (!selectedAccount) {
            browsePane.appendChild(
                azureStateCard(
                    'Choose a Storage account',
                    azure.message
                        || 'Select an account to request its existing read-only data access.',
                    null,
                    null,
                ),
            );
            layout.appendChild(browsePane);
            browser.appendChild(layout);
            return;
        }

        const browseHeading = element('div', 'azure-browse-heading');
        const headingCopy = element('div');
        headingCopy.appendChild(
            element('p', 'azure-eyebrow', selectedAccount.resourceGroup),
        );
        headingCopy.appendChild(element('h2', null, selectedAccount.name));
        browseHeading.appendChild(headingCopy);
        const badges = element('div', 'azure-badges');
        badges.appendChild(
            element(
                'span',
                'azure-badge',
                selectedAccount.hns ? 'ADLS Gen2 / HNS' : 'Blob Storage',
            ),
        );
        badges.appendChild(
            element('span', 'azure-badge', selectedAccount.location),
        );
        browseHeading.appendChild(badges);
        browsePane.appendChild(browseHeading);

        const breadcrumbs = element('nav', 'azure-breadcrumbs');
        breadcrumbs.setAttribute('aria-label', 'Azure Storage location');
        const root = element('button', 'azure-breadcrumb');
        root.type = 'button';
        root.dataset.azureDepth = '0';
        root.textContent = selectedAccount.name;
        root.disabled = publicMode;
        if (publicMode) {
            root.title = 'Public browsing cannot list accounts or containers.';
        }
        breadcrumbs.appendChild(root);
        azure.path.forEach(function (segment, index) {
            breadcrumbs.appendChild(
                element('span', 'azure-breadcrumb-separator', '›'),
            );
            const crumb = element('button', 'azure-breadcrumb', segment);
            crumb.type = 'button';
            crumb.dataset.azureDepth = String(index + 1);
            crumb.disabled = index === azure.path.length - 1;
            breadcrumbs.appendChild(crumb);
        });
        browsePane.appendChild(breadcrumbs);
        if (azure.path.length > 0) {
            const folderActions = element('div', 'azure-folder-actions');
            const useFolder = actionButton(
                'Use this folder for setup',
                'azureBrowserUseCurrentFolder',
                'btn primary',
            );
            useFolder.disabled = azure.phase !== 'ready';
            folderActions.appendChild(useFolder);
            folderActions.appendChild(
                element(
                    'span',
                    'help',
                    'Uses this folder URL and lists its contents without downloading files.',
                ),
            );
            browsePane.appendChild(folderActions);
        }

        if (azure.phase === 'error') {
            const storageConsent = !publicMode && azure.errorKind === 'storageConsent';
            let title = 'Could not list this Azure location';
            if (azure.errorKind === 'controlAccess') {
                title = 'Azure management access denied';
            } else if (storageConsent) {
                title = 'Authorize Storage browsing';
            } else if (azure.errorKind === 'dataAccess') {
                title = 'Storage data access denied';
            } else if (azure.errorKind === 'publicAccess') {
                title = 'Public container listing unavailable';
            } else if (azure.errorKind === 'accountDisabled') {
                title = 'Storage account disabled';
            } else if (azure.errorKind === 'network') {
                title = 'Check Storage network access';
            } else if (azure.errorKind === 'storageAuthentication') {
                title = 'Storage credential not accepted';
            } else if (azure.errorKind === 'notFound') {
                title = 'Storage location not found or not visible';
            }
            const publicAccess = !publicMode && azure.errorKind === 'dataAccess'
                ? azure.containerPublicAccess : null;
            const card = azureStateCard(
                title,
                azure.message || 'Retry the request or choose another account.',
            );
            if (publicAccess === 'Container') {
                card.appendChild(element('p', null,
                    'This container allows anonymous access. Your account can manage the storage account but has no data role (Storage Blob Data Reader).'));
                card.appendChild(actionButton('Browse anonymously (public container)', 'azureBrowserBrowseAnonymously', 'btn primary'));
            } else if (publicAccess === 'Blob') {
                card.appendChild(element('p', null, 'Files are publicly readable by URL, but cannot be listed anonymously.'));
            }
            if (azure.errorKind !== 'accountDisabled') {
                card.appendChild(actionButton(storageConsent ? 'Authorize storage access' : 'Retry',
                    'azureBrowserRetry', publicAccess === 'Container' ? 'btn' : 'btn primary'));
            }
            browsePane.appendChild(card);
            layout.appendChild(browsePane);
            browser.appendChild(layout);
            return;
        }

        const filters = element('div', 'azure-entry-filters');
        const entrySearch = document.createElement('input');
        entrySearch.type = 'search';
        entrySearch.id = 'azure-entry-search';
        entrySearch.placeholder = 'Filter this location';
        entrySearch.setAttribute(
            'aria-label',
            'Filter containers, folders, and files',
        );
        entrySearch.value = azureEntryQuery;
        filters.appendChild(entrySearch);
        const format = document.createElement('select');
        format.id = 'azure-format-filter';
        format.setAttribute('aria-label', 'Filter by supported file format');
        AZURE_FORMATS.forEach(function (value) {
            const option = element(
                'option',
                null,
                value === 'all' ? 'All supported formats' : value,
            );
            option.value = value;
            option.selected = value === azureFormat;
            format.appendChild(option);
        });
        filters.appendChild(format);
        browsePane.appendChild(filters);

        const entryList = element('div', 'azure-entry-list');
        entryList.setAttribute('role', 'list');
        const entryQuery = azureEntryQuery.trim().toLowerCase();
        const entries = azure.entries.filter(function (entry) {
            const matchesText = entry.name.toLowerCase().includes(entryQuery);
            const matchesFormat =
                entry.kind !== 'file'
                || (
                    entry.supported
                    && (azureFormat === 'all' || entry.format === azureFormat)
                );
            return matchesText && matchesFormat;
        });
        entries.forEach(function (entry) {
            const button = element('button', 'azure-entry');
            button.type = 'button';
            button.dataset.azureEntry = entry.id;
            button.setAttribute(
                'aria-pressed',
                entry.id === azure.selectedEntryId ? 'true' : 'false',
            );
            button.appendChild(
                element(
                    'span',
                    'azure-entry-icon',
                    entry.kind === 'container'
                        ? '▣'
                        : entry.kind === 'folder'
                            ? '▸'
                            : '◇',
                ),
            );
            const copy = element('span', 'azure-entry-copy');
            copy.appendChild(element('strong', null, entry.name));
            const meta = [];
            if (entry.kind === 'file') {
                meta.push(entry.format || 'FILE');
                if (entry.sizeBytes !== null) {
                    meta.push(formatBytes(entry.sizeBytes));
                }
                if (entry.modifiedAt) {
                    meta.push(new Date(entry.modifiedAt).toLocaleString());
                }
                if (!entry.supported) {
                    meta.push('Not a supported SQL source');
                }
            } else {
                meta.push(entry.kind);
            }
            copy.appendChild(
                element('span', 'azure-entry-meta', meta.join(' · ')),
            );
            button.appendChild(copy);
            entryList.appendChild(button);
        });
        if (entries.length === 0) {
            entryList.appendChild(
                element(
                    'p',
                    'azure-empty',
                    azure.message || 'No matching items in this location.',
                ),
            );
        }
        browsePane.appendChild(entryList);
        if (azure.hasMore) {
            browsePane.appendChild(
                actionButton('Load more', 'azureBrowserLoadMore', 'btn subtle'),
            );
        }
        if (azure.phase === 'loading') {
            browsePane.appendChild(
                element('p', 'azure-loading', azure.message || 'Loading…'),
            );
        }

        const selectedEntry = azure.entries.find(function (entry) {
            return entry.id === azure.selectedEntryId;
        });
        if (selectedEntry && selectedEntry.kind === 'file') {
            const details = element('aside', 'azure-selection');
            details.appendChild(element('strong', null, selectedEntry.name));
            details.appendChild(
                element(
                    'p',
                    null,
                    selectedEntry.supported
                        ? 'Use this remote location in Storage SQL. Selecting it does not download its bytes; for public containers you can then choose Analyze remote file to inspect a size-limited copy.'
                        : 'This file format is not supported as a SQL source.',
                ),
            );
            const use = actionButton(
                'Use selected file',
                'azureBrowserUseSelectedFile',
                'btn primary',
            );
            use.disabled = !selectedEntry.supported;
            details.appendChild(use);
            browsePane.appendChild(details);
        }

        layout.appendChild(browsePane);
        browser.appendChild(layout);
    }

    function rerenderAzureBrowser() {
        const focus = captureFocus();
        renderAzureBrowser();
        restoreFocus(focus);
    }

    function renderFiles() {
        const list = byId('file-list');
        const scrollTop = list.scrollTop;
        clear(list);
        const azureSource = state.sourceMode === 'azure';
        const location = azureSource
            ? state.storageUrl && (state.locationLabel || state.storageUrl)
            : state.locationLabel || state.sourceLabel;
        const sourceLabel = byId('source-label');
        sourceLabel.textContent = location || 'None';
        sourceLabel.title = (azureSource ? state.storageUrl : state.locationTitle) || '';
        const pathDetails = byId('source-paths');
        const pathText = byId('source-path-text');
        pathDetails.hidden = !sourceLabel.title;
        if (pathText.textContent !== sourceLabel.title) {
            pathDetails.open = false;
            pathText.textContent = sourceLabel.title;
        }

        // A new source starts with a clean filter: a leftover query that hides
        // every file in a folder the user just chose reads as "nothing found".
        if (state.sourceLabel !== lastSourceLabel) {
            lastSourceLabel = state.sourceLabel;
            collapsedFolders.clear();
            persistViewState();
        }
        const filterRow = byId('file-filter-row');
        const filterInput = byId('file-filter');
        filterRow.hidden = state.files.length === 0;
        if (filterInput.value !== fileFilter) {
            filterInput.value = fileFilter;
        }

        const query = fileFilter.trim().toLowerCase();
        const matches = query
            ? state.files.filter(function (file) {
                  return (
                      String(file.label || '').toLowerCase().indexOf(query) > -1
                      || String(file.fileType || '').toLowerCase().indexOf(query) > -1
                      || String(file.folderLabel || '').toLowerCase().indexOf(query) > -1
                  );
              })
            : state.files;

        byId('file-empty').hidden = state.files.length === 0 || matches.length > 0;

        function treeNode() {
            return { folders: new Map(), files: [] };
        }

        function renderFile(parent, file) {
            const item = template('tpl-file-item');
            item.dataset.fileId = file.id;
            if (file.isDirectory) {
                item.classList.add('table-item');
                item.querySelector('.file-icon').className = 'table-icon';
            }
            item.setAttribute(
                'aria-selected',
                file.id === state.selectedFileId ? 'true' : 'false',
            );
            const name = item.querySelector('.file-name');
            name.textContent = file.label;
            name.title = file.label;
            const parts = [];
            parts.push(file.fileType);
            if (file.sizeBytes > 0) {
                parts.push(formatBytes(file.sizeBytes));
            }
            if (file.nativeSupport && file.nativeSupport !== 'supported') {
                parts.push(SUPPORT_LABEL[file.nativeSupport] || file.nativeSupport);
            }
            item.querySelector('.file-meta').textContent = parts.join(' · ');
            parent.appendChild(item);
        }

        function renderFolder(parent, name, node, folderPath) {
            const item = element('li', 'tree-folder');
            item.setAttribute('role', 'treeitem');
            const expanded = query ? true : !collapsedFolders.has(folderPath);
            item.setAttribute('aria-expanded', expanded ? 'true' : 'false');

            const button = element('button', 'tree-folder-label');
            button.type = 'button';
            button.dataset.folderPath = folderPath;
            button.setAttribute('aria-expanded', expanded ? 'true' : 'false');
            button.appendChild(element('span', 'folder-chevron'));
            button.appendChild(element('span', 'folder-icon'));
            button.appendChild(element('span', 'folder-name', name));
            item.appendChild(button);

            const group = element('ul', 'tree-group');
            group.setAttribute('role', 'group');
            group.hidden = !expanded;
            Array.from(node.folders.keys())
                .sort(function (left, right) {
                    return left.localeCompare(right);
                })
                .forEach(function (childName) {
                    renderFolder(
                        group,
                        childName,
                        node.folders.get(childName),
                        folderPath ? folderPath + '/' + childName : childName,
                    );
                });
            node.files
                .slice()
                .sort(function (left, right) {
                    return left.label.localeCompare(right.label);
                })
                .forEach(function (file) {
                    renderFile(group, file);
                });
            item.appendChild(group);
            parent.appendChild(item);
        }

        const root = treeNode();
        matches.forEach(function (file) {
            let node = root;
            String(file.folderLabel || '')
                .split('/')
                .filter(function (segment) {
                    return segment && segment !== '.' && segment !== '..';
                })
                .forEach(function (segment) {
                    if (!node.folders.has(segment)) {
                        node.folders.set(segment, treeNode());
                    }
                    node = node.folders.get(segment);
                });
            node.files.push(file);
        });

        Array.from(root.folders.keys())
            .sort(function (left, right) {
                return left.localeCompare(right);
            })
            .forEach(function (name) {
                renderFolder(list, name, root.folders.get(name), name);
            });
        root.files
            .slice()
            .sort(function (left, right) {
                return left.label.localeCompare(right.label);
            })
            .forEach(function (file) {
                renderFile(list, file);
            });
        list.scrollTop = scrollTop;
    }

    function visibleFileItems() {
        const list = byId('file-list');
        return Array.prototype.filter.call(list.querySelectorAll('.file-item'), function (item) {
            const hiddenGroup = item.closest('.tree-group[hidden]');
            return !hiddenGroup;
        });
    }

    function visibleSqlKinds() {
        const statements = state.statements || {};
        return SQL_KINDS.filter(function (kind) {
            return typeof statements[kind.id] === 'string' && statements[kind.id].trim().length > 0;
        });
    }

    function preferredSqlKind(requested) {
        const kinds = visibleSqlKinds();
        const kind = LEGACY_SQL_KINDS.get(requested) || requested;
        return kinds.find(function (entry) { return entry.id === kind; }) || kinds[0];
    }

    function resultTab() {
        const tab = state.activeTab;
        if (tab === 'metadata' || tab === 'schema') {
            return 'schema';
        }
        if (tab === 'credential_setup') {
            return tab;
        }
        return tab !== 'preview' && visibleSqlKinds().length ? 'sql' : 'preview';
    }

    function selectResultTab(tab) {
        const kind = tab === 'sql' ? preferredSqlKind(lastSqlKind) : null;
        post({ type: 'setTab', tab: kind ? kind.id : tab });
    }

    function renderTabs() {
        const bar = byId('tablist');
        clear(bar);
        TABS.filter(function (tab) {
            return tab.id !== 'sql' || visibleSqlKinds().length > 0;
        }).forEach(function (tab) {
            const button = template('tpl-tab');
            button.textContent = tab.label;
            button.dataset.tab = tab.id;
            button.id = 'tab-' + tab.id;
            button.setAttribute('aria-controls', 'panel');
            const selected = tab.id === resultTab();
            button.setAttribute('aria-selected', selected ? 'true' : 'false');
            button.tabIndex = selected ? 0 : -1;
            bar.appendChild(button);
        });
    }

    function appendKv(list, label, value) {
        if (value === null || value === undefined || value === '') {
            return;
        }
        const row = template('tpl-kv');
        row.querySelector('dt').textContent = label;
        row.querySelector('dd').textContent = String(value);
        list.appendChild(row);
    }

    function renderLimitation(container) {
        if (!state.limitation) {
            return;
        }
        const node = template('tpl-limitation');
        node.querySelector('h3').textContent = state.limitation.title;
        node.querySelector('.limitation-detail').textContent = state.limitation.detail;
        node.querySelector('.limitation-workaround').textContent =
            state.limitation.manualWorkaround || '';
        container.appendChild(node);
    }

    function renderMetadata(container) {
        renderLimitation(container);
        const metadata = state.metadata;
        if (!metadata) {
            container.appendChild(
                element('p', 'empty', 'Choose a file to see its detected metadata.'),
            );
            return;
        }

        const list = element('dl', 'kv-list');
        appendKv(list, 'File', metadata.file_path);
        appendKv(list, 'Type', metadata.file_type);
        appendKv(list, 'Size', formatBytes(metadata.file_size));
        appendKv(list, 'Columns', metadata.column_count);
        appendKv(
            list,
            'Rows',
            metadata.row_count === null || metadata.row_count === undefined
                ? null
                : metadata.row_count + (metadata.row_count_estimated ? ' (estimated)' : ''),
        );
        appendKv(list, 'Delimiter', metadata.delimiter);
        appendKv(list, 'Header row', metadata.has_header ? 'Yes' : 'No');
        appendKv(list, 'Encoding', metadata.encoding);
        appendKv(list, 'Code page', metadata.codepage);
        appendKv(list, 'Compression', metadata.compression);
        appendKv(list, 'Schema source', metadata.schema_inference);
        appendKv(list, 'Sample size', metadata.schema_sample_size);
        appendKv(list, 'JSON shape', metadata.json_format);
        appendKv(list, 'Native support', SUPPORT_LABEL[metadata.native_support] || null);
        appendKv(list, 'Warning', metadata.warning);
        appendKv(list, 'Encoding warning', metadata.encoding_warning);
        appendKv(list, 'Error', metadata.error);
        if (state.lastAnalysisMs !== null && state.lastAnalysisMs !== undefined) {
            appendKv(list, 'Analysis time', state.lastAnalysisMs + ' ms');
        }
        container.appendChild(list);

        if (metadata.parquet_metadata) {
            container.appendChild(element('h3', null, 'Parquet footer'));
            const parquet = element('dl', 'kv-list');
            appendKv(parquet, 'Created by', metadata.parquet_metadata.created_by);
            appendKv(parquet, 'Row groups', metadata.parquet_metadata.num_row_groups);
            appendKv(parquet, 'Format version', metadata.parquet_metadata.format_version);
            container.appendChild(parquet);
        }
        if (metadata.delta_metadata) {
            container.appendChild(element('h3', null, 'Delta table'));
            const delta = element('dl', 'kv-list');
            appendKv(delta, 'Version', metadata.delta_metadata.version);
            appendKv(delta, 'Name', metadata.delta_metadata.name);
            appendKv(
                delta,
                'Partition columns',
                (metadata.delta_metadata.partition_columns || []).join(', '),
            );
            container.appendChild(delta);
        }
        if (metadata.iceberg_metadata) {
            container.appendChild(element('h3', null, 'Iceberg table'));
            const iceberg = element('dl', 'kv-list');
            appendKv(iceberg, 'Format version', metadata.iceberg_metadata.format_version);
            appendKv(iceberg, 'Metadata file', metadata.iceberg_metadata.metadata_file);
            appendKv(iceberg, 'Snapshots', metadata.iceberg_metadata.snapshot_count);
            container.appendChild(iceberg);
        }
    }

    function renderPreview(container) {
        if (state.azureFolderPreview) {
            const folder = state.azureFolderPreview;
            const summary = element('section', 'azure-folder-preview');
            summary.appendChild(element('h2', null, folder.label));
            summary.appendChild(
                element(
                    'p',
                    'help',
                    'Azure folder setup · files are listed from metadata only and are not downloaded.',
                ),
            );
            summary.appendChild(element('code', 'azure-folder-url', folder.url));
            container.appendChild(summary);

            const scroll = element('div', 'table-scroll');
            const table = document.createElement('table');
            const caption = element(
                'caption',
                null,
                'Showing ' + folder.items.length + ' browsed items'
                    + (folder.truncated ? ' · more items are available' : ''),
            );
            table.appendChild(caption);
            const thead = document.createElement('thead');
            const headRow = document.createElement('tr');
            ['Name', 'Kind', 'Format', 'Size', 'Modified'].forEach(function (label) {
                const cell = element('th', null, label);
                cell.scope = 'col';
                headRow.appendChild(cell);
            });
            thead.appendChild(headRow);
            table.appendChild(thead);
            const tbody = document.createElement('tbody');
            folder.items.forEach(function (item) {
                const row = document.createElement('tr');
                [
                    item.name,
                    item.kind,
                    item.format || '—',
                    item.sizeBytes === null ? '—' : formatBytes(item.sizeBytes),
                    item.modifiedAt ? new Date(item.modifiedAt).toLocaleString() : '—',
                ].forEach(function (value) {
                    row.appendChild(element('td', null, value));
                });
                tbody.appendChild(row);
            });
            table.appendChild(tbody);
            scroll.appendChild(table);
            container.appendChild(scroll);
            return;
        }
        if (!state.selectedFileId && !(state.sourceMode === 'azure' && state.metadata)) {
            if (state.remoteAnalyzable) {
                const start = element('div', 'start-state');
                start.appendChild(renderAnalyzeRemoteAction());
                container.appendChild(start);
            } else if (!state.busy) {
                container.appendChild(element('p', 'empty', state.sourceMode === 'azure'
                    ? 'Select an Azure source to begin.'
                    : 'No data file is available to preview.'));
            }
            return;
        }

        const preview = state.preview;
        const rowsField = element('label', 'field');
        rowsField.appendChild(element('span', null, 'Preview rows'));
        const rowsInput = document.createElement('input');
        rowsInput.type = 'number';
        rowsInput.min = '1';
        rowsInput.max = '500';
        rowsInput.value = String(state.previewRows);
        rowsInput.dataset.edit = 'previewRows';
        rowsField.appendChild(rowsInput);
        container.appendChild(rowsField);

        if (!preview) {
            container.appendChild(
                element('p', 'empty', 'No preview is available for this file.'),
            );
            return;
        }
        if (preview.error) {
            container.appendChild(element('p', 'error', preview.error));
            if (preview.rows.length === 0) {
                return;
            }
        }

        const scroll = element('div', 'table-scroll preview-table-scroll');
        scroll.tabIndex = 0;
        scroll.setAttribute('role', 'region');
        scroll.setAttribute('aria-label', 'Data preview table');
        const table = document.createElement('table');
        const caption = element(
            'caption',
            null,
            preview.total_rows == null
                ? 'Showing the first ' + preview.rows.length + ' rows'
                : 'Showing ' + preview.rows.length + ' of '
                    + (preview.total_rows_estimated ? 'about ' : '') + preview.total_rows + ' rows',
        );
        table.appendChild(caption);

        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        preview.columns.forEach(function (column) {
            const cell = element('th', null, column.name);
            const sqlTypes = state.previewSqlTypes || {};
            if (Object.prototype.hasOwnProperty.call(sqlTypes, column.name)) {
                cell.appendChild(element('span', 'preview-sql-type', sqlTypes[column.name]));
            }
            cell.title = 'Detected type: ' + column.type;
            cell.scope = 'col';
            headRow.appendChild(cell);
        });
        thead.appendChild(headRow);
        table.appendChild(thead);

        const tbody = document.createElement('tbody');
        preview.rows.forEach(function (row) {
            const tr = document.createElement('tr');
            row.forEach(function (value) {
                tr.appendChild(element('td', null, cellText(value)));
            });
            tbody.appendChild(tr);
        });
        table.appendChild(tbody);
        scroll.appendChild(table);
        container.appendChild(scroll);
    }

    function renderSchema(container) {
        const metadata = state.metadata;
        if (metadata) {
            const details = element('details', 'file-details');
            details.open = fileDetailsOpen || state.activeTab === 'metadata';
            details.addEventListener('toggle', function () { fileDetailsOpen = details.open; });
            details.appendChild(element('summary', null, 'File details'));
            renderMetadata(details);
            container.appendChild(details);
        }
        if (!metadata || !metadata.schema || metadata.schema.length === 0) {
            renderLimitation(container);
            container.appendChild(
                element('p', 'empty', 'No schema was detected for this file.'),
            );
            return;
        }
        const remoteCopy = !state.selectedFileId;
        container.appendChild(
            element(
                'p',
                'help',
                remoteCopy
                    ? 'Recommended SQL types are generated from the schema of the downloaded remote copy.'
                    : 'Recommended SQL types are generated from the detected schema. Edit a value to customize the generated SQL.',
            ),
        );

        const scroll = element('div', 'table-scroll');
        const table = document.createElement('table');
        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        ['Column', 'Source type', 'SQL Type'].forEach(function (label) {
            const cell = element('th', null, label);
            cell.scope = 'col';
            headRow.appendChild(cell);
        });
        thead.appendChild(headRow);
        table.appendChild(thead);

        const tbody = document.createElement('tbody');
        metadata.schema.forEach(function (field) {
            const row = template('tpl-schema-row');
            row.querySelector('.col-name').textContent = field[0];
            row.querySelector('.col-detected').textContent = field[1];
            const input = row.querySelector('.override-input');
            input.dataset.edit = 'override';
            input.dataset.column = field[0];
            input.dataset.fileId = state.selectedFileId || '';
            input.readOnly = remoteCopy;
            input.setAttribute('aria-label', 'SQL type for ' + field[0]);
            input.value = editable(
                'override:' + field[0],
                (Object.prototype.hasOwnProperty.call(state.columnOverrides, field[0])
                    ? state.columnOverrides[field[0]] : '')
                    || (state.recommendedSqlTypes || {})[field[0]]
                    || '',
            );
            tbody.appendChild(row);
        });
        table.appendChild(tbody);
        scroll.appendChild(table);
        container.appendChild(scroll);

        if (Object.keys(state.columnOverrides || {}).length > 0) {
            const clearButton = element('button', 'btn subtle', 'Reset SQL types');
            clearButton.type = 'button';
            clearButton.dataset.action = 'clearColumnOverrides';
            clearButton.dataset.fileId = state.selectedFileId;
            container.appendChild(clearButton);
        }
    }

    function renderNamingOptions(container) {
        const row = element('div', 'option-row');
        [
            { key: 'tableName', label: 'Table name', value: state.tableName },
            { key: 'schemaName', label: 'Schema', value: state.schemaName },
            { key: 'dataSource', label: 'External data source', value: state.dataSource },
            {
                key: 'formatName',
                label: 'External file format',
                value: state.formatName,
            },
            {
                key: 'credentialName',
                label: 'Credential name',
                value: state.credentialName,
            },
        ].forEach(function (field) {
            const label = element('label', 'field');
            label.appendChild(element('span', null, field.label));
            const input = document.createElement('input');
            input.type = 'text';
            input.spellcheck = false;
            input.autocomplete = 'off';
            input.dataset.edit = field.key;
            input.dataset.fileId = state.selectedFileId || '';
            input.maxLength = 128;
            input.value = editable(field.key, field.value || '');
            label.appendChild(input);
            row.appendChild(label);
        });

        container.appendChild(row);
    }

    function settingsButton(label, action) {
        const button = element('button', 'btn subtle', label);
        button.type = 'button';
        button.dataset.action = action;
        button.dataset.fileId = state.selectedFileId || '';
        return button;
    }

    function renderFileSettings(container) {
        const profiles = state.importProfiles || [];
        if (!state.selectedFileId && profiles.length === 0) {
            return;
        }
        const section = element('details', 'file-settings');
        section.open = fileSettingsOpen;
        section.addEventListener('toggle', function () {
            fileSettingsOpen = section.open;
            persistViewState();
        });
        section.appendChild(element('summary', null, 'File settings and import profiles'));
        if (state.selectedFileId) {
            section.appendChild(element(
                'p', 'help',
                'Settings stay with this local file for this session. Reset removes your overrides; it does not reanalyze or deselect the file.',
            ));
            const actions = element('div', 'settings-actions');
            actions.appendChild(settingsButton('Reset settings', 'resetFileSettings'));
            const undo = settingsButton('Undo settings change', 'undoFileSettings');
            undo.disabled = !state.canUndoSettings;
            actions.appendChild(undo);
            section.appendChild(actions);
            renderNamingOptions(section);

            const parser = element('details', 'parser-settings');
            parser.open = parserSettingsOpen;
            parser.addEventListener('toggle', function () {
                if (parser.isConnected) {
                    parserSettingsOpen = parser.open;
                    persistViewState();
                }
            });
            parser.appendChild(element('summary', null, 'SQL parser overrides'));
            parser.appendChild(element(
                'p', 'help',
                'These options change generated SQL, not detected metadata or preview rows. Select the file again to reanalyze without clearing settings.',
            ));
            const grid = element('div', 'parser-grid');
            state.quickAnalyze.options.filter(function (option) {
                return option.label !== 'File encoding';
            }).forEach(function (option) {
                const field = element('label', 'field parser-option');
                field.appendChild(element('span', null, option.label));
                let input;
                if (option.key === 'format') {
                    input = document.createElement('select');
                    state.formats.filter(function (format) {
                        return format.fileType !== 'excel' && format.fileType !== 'unknown';
                    }).forEach(function (format) {
                        const choice = element('option', null, format.fileType);
                        choice.value = format.fileType;
                        input.appendChild(choice);
                    });
                } else {
                    input = document.createElement('input');
                    input.type = option.key === 'firstRow' ? 'number' : 'text';
                    input.maxLength = 128;
                    input.autocomplete = 'off';
                    input.spellcheck = false;
                    if (option.key === 'firstRow') {
                        input.min = '1';
                        input.max = '1000000';
                    }
                }
                input.dataset.parserOption = option.key;
                input.dataset.fileId = state.selectedFileId;
                // Derived option labels may lag the snapshot that acknowledged this edit.
                const overridden = Object.prototype.hasOwnProperty.call(state.parserOverrides, option.key);
                const value = overridden ? state.parserOverrides[option.key] : option.value;
                input.value = editable('parser:' + option.key, String(value ?? ''));
                field.appendChild(input);
                field.appendChild(element('span', 'provenance', option.provenance));
                if (option.overridden) {
                    const reset = settingsButton('Use detected/default value', 'resetParserOverride');
                    reset.dataset.parserKey = option.key;
                    field.appendChild(reset);
                }
                grid.appendChild(field);
            });
            parser.appendChild(grid);
            section.appendChild(parser);
        }

        section.appendChild(element('h3', null, 'Reusable import profiles'));
        section.appendChild(element(
            'p', 'help',
            'Profiles save object names and parser and SQL type overrides across reloads. They never save file paths, contents, storage URLs, credentials, sign-in, or the target platform. Saving an existing name replaces that profile.',
        ));
        const controls = element('div', 'import-profile-controls');
        const nameField = textControl('Profile name', 'importProfileName', profileNameDraft);
        nameField.querySelector('input').maxLength = 64;
        controls.appendChild(nameField);
        const save = settingsButton('Save current settings', 'saveImportProfile');
        save.id = 'save-import-profile';
        save.disabled = !state.selectedFileId || !profileNameDraft.trim();
        controls.appendChild(save);
        if (!profiles.includes(selectedImportProfile)) {
            selectedImportProfile = '';
        }
        controls.appendChild(selectControl(
            'Saved profile',
            'importProfile',
            profiles.map(function (name) { return { id: name, label: name }; }),
            selectedImportProfile,
        ));
        const apply = settingsButton('Apply selected profile', 'applyImportProfile');
        const provisional = state.metadata && state.metadata.analysis_stage === 'provisional';
        apply.disabled = !selectedImportProfile || !state.selectedFileId || !state.metadata || provisional;
        controls.appendChild(apply);
        if (provisional) {
            controls.appendChild(
                element('p', 'help', 'Wait for file analysis to finish before applying a profile.'),
            );
        }
        const remove = settingsButton('Delete profile', 'deleteImportProfile');
        remove.disabled = !selectedImportProfile;
        controls.appendChild(remove);
        section.appendChild(controls);
        container.appendChild(section);
    }

    const SQL_KEYWORDS = new Set((
        'AS BEGIN BULK COLLATE CREATE CREDENTIAL DATA_SOURCE DATABASE DECLARE DEFAULT DELETE DROP ' +
        'ELSE END EXEC EXTERNAL FILE FILE_FORMAT FORMAT FROM GO IF INSERT INTO LOCATION MAX NOT NULL ' +
        'OPENJSON OPENROWSET SELECT TABLE TOP TRY_CAST TYPE UNION UPDATE USE VALUES WHERE WITH ' +
        'BIGINT BIT CHAR DATE DATETIME2 DATETIMEOFFSET DECIMAL FLOAT INT NCHAR NUMERIC NVARCHAR ' +
        'REAL SMALLINT TIME TINYINT UNIQUEIDENTIFIER VARBINARY VARCHAR'
    ).split(' '));

    function renderSqlTokens(node, text) {
        const pattern = /(--[^\r\n]*|\/\*[\s\S]*?\*\/)|(N?'(?:''|[^'])*')|(\[(?:\]\]|[^\]])*\])|(\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b)|([A-Z_][A-Z_0-9]*)/gi;
        const fragment = document.createDocumentFragment();
        let cursor = 0;
        for (const match of text.matchAll(pattern)) {
            const type = match[1] ? 'comment' : match[2] ? 'string' : match[3] ? 'identifier'
                : match[4] ? 'number' : SQL_KEYWORDS.has(match[0].toUpperCase()) ? 'keyword' : null;
            if (type) {
                fragment.append(text.slice(cursor, match.index));
                fragment.appendChild(element('span', 'sql-token-' + type, match[0]));
                cursor = match.index + match[0].length;
            }
        }
        fragment.append(text.slice(cursor));
        node.appendChild(fragment);
    }

    function renderSqlBlock(container, kind, text) {
        if (!text) {
            container.appendChild(
                element(
                    'p',
                    'empty',
                    state.remoteSchema && state.remoteSchema.status === 'format_required'
                        ? 'Choose a file format before generating SQL for this folder.'
                        : 'Analyze a file to generate this statement.',
                ),
            );
            return;
        }
        const block = template('tpl-sql');
        block.dataset.kind = kind;
        if (kind === 'credential_setup') {
            block.querySelector('[data-sql-action="copy"]').textContent =
                'Copy full T-SQL';
            block.querySelector('[data-sql-action="open"]').textContent =
                'Open in MSSQL editor';
            block.querySelector('[data-sql-action="open"]').classList.add('primary');
        }
        const banner = /^(?:[ \t]*(?:--[^\r\n]*)?\r?\n)+/.exec(text);
        const body = banner ? text.slice(banner[0].length) : text;
        if (banner && body.trim()) {
            const details = element('details', 'sql-about');
            details.open = expandedSqlComments.has(kind);
            details.addEventListener('toggle', function () {
                if (details.open) {
                    expandedSqlComments.add(kind);
                } else {
                    expandedSqlComments.delete(kind);
                }
            });
            details.appendChild(element('summary', null, 'About this statement'));
            details.appendChild(element('pre', 'sql-token-comment', banner[0].trimEnd()));
            block.insertBefore(details, block.querySelector('pre'));
        }
        renderSqlTokens(block.querySelector('code'), body.trim() ? body : text);
        block.querySelector('pre').setAttribute('aria-label', kind + ' statement');
        container.appendChild(block);
    }

    function renderStatement(container, selected) {
        const kind = selected.id;
        const picker = selectControl('Statement', 'sqlKind', visibleSqlKinds(), kind);
        picker.querySelector('select').setAttribute('aria-label', 'Statement');
        container.appendChild(picker);
        const source = state.sqlSource || {};
        const sourceFields = element('div', 'sql-source-fields');
        for (const field of [
            { key: 'name', label: 'Data source name', placeholder: 'MyDataSource' },
            { key: 'url', label: 'Storage location', placeholder: 'abs://container@account.blob.core.windows.net' },
        ]) {
            const edit = 'sql-' + field.key;
            const error = source[field.key + 'Error'];
            const value = error ? submittedSqlSource.get(edit) ?? '' : source[field.key];
            const label = textControl(field.label, edit, value, field.placeholder);
            const input = label.querySelector('input');
            input.setAttribute('aria-label', field.label);
            input.maxLength = 2048;
            if (error) {
                const message = element('span', 'error', error);
                message.id = edit + '-error';
                message.setAttribute('role', 'alert');
                input.setAttribute('aria-invalid', 'true');
                input.setAttribute('aria-describedby', message.id);
                label.appendChild(message);
            }
            sourceFields.appendChild(label);
        }
        container.appendChild(sourceFields);
        if (!state.selectedFileId) {
            renderNamingOptions(container);
        }
        renderLimitation(container);
        renderDocumentationLinks(container, (state.sqlDocumentation || {})[kind] || []);
        renderSqlBlock(container, kind, (state.statements || {})[kind]);
    }

    function selectControl(labelText, edit, options, selected) {
        const label = element('label', 'field wizard-field');
        label.appendChild(element('span', null, labelText));
        const select = document.createElement('select');
        select.dataset.edit = edit;
        if (selected === null || selected === undefined || selected === '') {
            const placeholder = document.createElement('option');
            placeholder.value = '';
            placeholder.textContent = 'Choose an option';
            placeholder.disabled = true;
            placeholder.selected = true;
            select.appendChild(placeholder);
        }
        options.forEach(function (option) {
            const node = document.createElement('option');
            node.value = option.id;
            node.textContent = option.label;
            node.selected = option.id === selected;
            select.appendChild(node);
        });
        label.appendChild(select);
        return label;
    }

    function textControl(labelText, edit, value, placeholder) {
        const label = element('label', 'field wizard-field');
        label.appendChild(element('span', null, labelText));
        const input = document.createElement('input');
        input.type = 'text';
        input.spellcheck = false;
        input.autocomplete = 'off';
        input.dataset.edit = edit;
        if (['tableName', 'schemaName', 'dataSource', 'credentialName', 'formatName'].includes(edit)) {
            input.dataset.fileId = state.selectedFileId || '';
            input.maxLength = 128;
        }
        input.value = editable(edit, value || '');
        if (placeholder) {
            input.placeholder = placeholder;
        }
        label.appendChild(input);
        return label;
    }

    function wizardStep(number, title, detail) {
        const card = element('section', 'wizard-step');
        const heading = element('div', 'wizard-step-heading');
        heading.appendChild(element('span', 'wizard-step-number', number));
        const copy = element('div');
        copy.appendChild(element('h3', null, title));
        copy.appendChild(element('p', 'wizard-step-detail', detail));
        heading.appendChild(copy);
        card.appendChild(heading);
        return card;
    }

    function actionButton(label, action, className) {
        const button = element('button', className || 'btn', label);
        button.type = 'button';
        button.dataset.action = action;
        return button;
    }

    function renderAnalyzeRemoteAction() {
        const wrapper = element('div', 'remote-analyze-action');
        const button = actionButton('Analyze remote file', 'analyzeRemoteFile', 'btn primary');
        button.disabled = !!state.busy;
        wrapper.appendChild(button);
        wrapper.appendChild(
            element(
                'span',
                'help',
                'Downloads a size-limited copy (up to 256 MiB) anonymously from a public container for metadata, schema, and preview. Private storage: download the file and analyze it locally.',
            ),
        );
        return wrapper;
    }

    function renderStorageSource() {
        const step = wizardStep(
            '1',
            'Storage URL',
            'Paste the location SQL should use. The connector is inferred from the URL.',
        );
        step.classList.add('storage-source-step');

        const options = element('div', 'storage-source-options');
        const known = element('section', 'storage-source-option');
        known.appendChild(
            element(
                'h4',
                null,
                state.storageUrl ? 'Selected storage location' : 'Provide a storage location',
            ),
        );
        known.appendChild(
            element(
                'p',
                'source-option-detail',
                state.storageUrl
                    ? 'Storage location selected. Readiness and required changes are shown below.'
                    : 'Use an abs://, adls://, or abfss:// location. Azure HTTPS and s3:// locations remain supported.',
            ),
        );
        const urlLabel = element('label', 'field');
        urlLabel.appendChild(element('span', null, 'Storage URL'));
        const urlInput = document.createElement('input');
        urlInput.type = 'text';
        urlInput.className = 'storage-url-input';
        urlInput.spellcheck = false;
        urlInput.autocomplete = 'off';
        urlInput.placeholder = 'abs://container@account.blob.core.windows.net/path';
        urlInput.dataset.edit = 'knownStorageUrl';
        urlInput.value = editable('knownStorageUrl', state.storageUrl || '');
        urlInput.readOnly = state.sourceMode === 'azure';
        urlLabel.appendChild(urlInput);
        known.appendChild(urlLabel);
        const urlActions = element('div', 'storage-url-actions');
        if (!urlInput.readOnly) {
            urlActions.appendChild(actionButton('Use URL', 'useStorageUrl', 'btn primary'));
        }
        const clearUrl = actionButton('Clear', 'clearStorageUrl', 'btn subtle');
        clearUrl.hidden = !state.storageUrl;
        urlActions.appendChild(clearUrl);
        known.appendChild(urlActions);
        known.appendChild(
            element(
                'p',
                'help',
                'The URL determines ABS, ADLS, or ABFSS formatting. Query strings and fragments are removed before SQL generation.',
            ),
        );
        options.appendChild(known);
        step.appendChild(options);
        return step;
    }

    function selectedStorageFileType() {
        return String(
            (state.remoteSchema && state.remoteSchema.selectedFormat)
            || (state.metadata && state.metadata.file_type)
            || '',
        ).toLowerCase();
    }

    function storageGoalAvailability(goal) {
        if (goal !== 'bulk_insert') {
            return { available: true, reason: '' };
        }
        if (state.platform === 'fabric_sql_db') {
            return {
                available: false,
                reason: 'BULK INSERT is not available on Fabric SQL Database.',
            };
        }
        if (state.dataSourceType === 's3' || state.dataSourceType === 'fabric_onelake') {
            return {
                available: false,
                reason: 'BULK INSERT requires an Azure Blob Storage source.',
            };
        }
        const fileType = selectedStorageFileType();
        if (fileType && fileType !== 'csv' && fileType !== 'text') {
            return {
                available: false,
                reason: 'BULK INSERT supports delimited text; use OPENROWSET or External Table for this format.',
            };
        }
        return { available: true, reason: '' };
    }

    function storageSetupReadiness() {
        if (state.metadata && (
            state.metadata.analysis_stage === 'provisional'
            || state.metadata.schema_inference === 'sampled'
        )) {
            return {
                kind: 'template',
                title: state.metadata.analysis_stage === 'provisional'
                    ? 'Sample only: analysis incomplete'
                    : 'Template: sampled schema',
                detail: 'Schema and total row count are not verified. Finish analysis before using this SQL.',
            };
        }
        if (state.selectedFileId && state.busy) {
            return {
                kind: 'blocked',
                title: 'Analysis in progress',
                detail: 'Wait for metadata and SQL refinement to finish.',
            };
        }
        if (!state.storageUrl) {
            return {
                kind: 'blocked',
                title: 'Blocked: storage source required',
                detail: 'Choose an Azure location or provide a supported storage URL.',
            };
        }
        const goal = storageGoalAvailability(state.storageGoal);
        if (!goal.available) {
            return { kind: 'blocked', title: 'Blocked: incompatible goal', detail: goal.reason };
        }
        const sql = (state.statements && state.statements.credential_setup) || '';
        if (/NOT AVAILABLE|not supported|was not replaced/i.test(sql)) {
            return {
                kind: 'blocked',
                title: 'Blocked: unsupported configuration',
                detail: 'Change the goal, source, or target platform.',
            };
        }
        if (state.remoteSchema && state.remoteSchema.status === 'format_required') {
            return {
                kind: 'blocked',
                title: 'Blocked: choose a file format',
                detail: 'The selected folder contains no single safe format to target.',
            };
        }
        if (!sql) {
            return {
                kind: 'blocked',
                title: 'Blocked: no generated SQL',
                detail: 'Complete the source and format choices.',
            };
        }
        const executableSql = sql
            .split(/\r?\n/)
            .filter(function (line) {
                return !line.trimStart().startsWith('--');
            })
            .join('\n');
        const operationPattern = state.storageGoal === 'bulk_insert'
            ? /\bBULK\s+INSERT\b/i
            : state.storageGoal === 'openrowset'
                ? /\bOPENROWSET\s*\(/i
                : /\bCREATE\s+EXTERNAL\s+TABLE\b/i;
        if (!operationPattern.test(executableSql)) {
            return {
                kind: 'blocked',
                title: 'Blocked: selected operation was not generated',
                detail: 'Change the source format, goal, or target platform.',
            };
        }
        if (state.remoteSchema && state.remoteSchema.status === 'not_analyzed') {
            return {
                kind: 'template',
                title: 'Template: schema required',
                detail: 'Replace the placeholder column definitions before executing this script.',
            };
        }
        if (/<[^>\r\n]+>|replace_with_actual/i.test(sql)) {
            return {
                kind: 'template',
                title: 'Template: replace placeholders',
                detail: 'Add the required credential values or object details before execution.',
            };
        }
        return {
            kind: 'ready',
            title: 'Ready to run',
            detail: 'No generated placeholders remain. Confirm Azure permissions and object names before execution.',
        };
    }

    function renderCredentialSetup(container) {
        const wizard = state.credentialSetup;
        const intro = element('div', 'credential-intro');
        intro.appendChild(element('div', 'credential-mark', 'SQL'));
        const introCopy = element('div');
        introCopy.appendChild(element('h2', null, 'Generate storage SQL'));
        introCopy.appendChild(
            element(
                'p',
                null,
                'Generate the SQL objects and access clauses for a storage location. This does not change Azure RBAC, firewalls, or private endpoints.',
            ),
        );
        intro.appendChild(introCopy);
        container.appendChild(intro);

        const steps = element('div', 'credential-steps');
        const goalStep = wizardStep(
            '1',
            'Goal',
            'Choose the SQL operation you want to configure.',
        );
        goalStep.classList.add('storage-goal-step');
        const goals = [
            {
                id: 'create_external_table',
                label: 'External Table',
                detail: 'Create a persistent virtual table over the file.',
            },
            {
                id: 'openrowset',
                label: 'OPENROWSET',
                detail: 'Query the file directly without creating a table.',
            },
            {
                id: 'bulk_insert',
                label: 'BULK INSERT',
                detail: 'Load delimited rows into an existing table.',
            },
        ];
        const goalOptions = element('div', 'storage-goal-options');
        goals.forEach(function (goal) {
            const availability = storageGoalAvailability(goal.id);
            const label = element(
                'label',
                'storage-goal-option'
                    + (state.storageGoal === goal.id ? ' selected' : '')
                    + (!availability.available ? ' unavailable' : ''),
            );
            const input = document.createElement('input');
            input.type = 'radio';
            input.name = 'storage-goal';
            input.value = goal.id;
            input.dataset.edit = 'storageGoal';
            input.checked = state.storageGoal === goal.id;
            input.disabled = !availability.available;
            label.setAttribute('aria-disabled', availability.available ? 'false' : 'true');
            label.appendChild(input);
            const copy = element('span');
            copy.appendChild(element('strong', null, goal.label));
            copy.appendChild(
                element('small', null, availability.available ? goal.detail : availability.reason),
            );
            label.appendChild(copy);
            goalOptions.appendChild(label);
        });
        goalStep.appendChild(goalOptions);
        steps.appendChild(goalStep);

        const sourceStep = renderStorageSource();
        sourceStep.querySelector('.wizard-step-number').textContent = '2';
        steps.appendChild(sourceStep);

        if (state.remoteSchema) {
            const analyzed = state.remoteSchema.status === 'analyzed';
            const schemaState = element(
                'section',
                'remote-schema-state'
                    + (state.remoteSchema.status === 'format_required'
                        ? ' blocking'
                        : analyzed ? ' analyzed' : ''),
            );
            schemaState.setAttribute('role', analyzed ? 'status' : 'alert');
            schemaState.appendChild(
                element(
                    'h3',
                    null,
                    state.remoteSchema.status === 'format_required'
                        ? 'Format selection required'
                        : analyzed
                            ? 'Remote schema analyzed from a downloaded copy'
                            : 'Remote schema has not been analyzed',
                ),
            );
            schemaState.appendChild(element('p', null, state.remoteSchema.message));
            schemaState.appendChild(
                element(
                    'p',
                    'remote-schema-impact',
                    state.remoteSchema.status === 'format_required'
                        ? 'SQL generation is blocked to prevent a mixed-folder guess.'
                        : analyzed
                            ? 'Review the detected columns in Schema and Preview. The copy is deleted when you choose another location.'
                            : 'Generated schema-bound SQL contains a placeholder column and is not ready to execute until you replace it with the real schema.',
                ),
            );
            if (state.remoteAnalyzable && !analyzed) {
                schemaState.appendChild(renderAnalyzeRemoteAction());
            }
            if (state.remoteSchema.formats.length > 1) {
                schemaState.appendChild(
                    selectControl(
                        'File format to target',
                        'azureFolderFormat',
                        state.remoteSchema.formats.map(function (format) {
                            return {
                                id: format,
                                label: format.toUpperCase(),
                            };
                        }),
                        state.remoteSchema.selectedFormat,
                    ),
                );
            }
            steps.appendChild(schemaState);
        }

        const platformStep = wizardStep(
            '3',
            'SQL runtime access',
            'Choose the identity or credential used when the generated T-SQL runs.',
        );
        const accessFields = element('div', 'wizard-object-fields');
        const platform = state.platforms.find(function (option) {
            return option.id === state.platform;
        });
        const target = element('div', 'runtime-target');
        target.appendChild(element('span', null, 'Target platform'));
        target.appendChild(element('strong', null, platform ? platform.label : state.platform));
        accessFields.appendChild(target);
        const authOption = wizard.authOptions.find(function (option) {
            return option.id === wizard.authMethod;
        });
        accessFields.appendChild(
            selectControl(
                'SQL runtime identity',
                'authMethod',
                wizard.authOptions,
                wizard.authMethod,
            ),
        );
        platformStep.appendChild(accessFields);
        platformStep.appendChild(
            element(
                'p',
                'identity-boundary',
                'This controls storage access from SQL. It does not reuse or change the account used by Browse Azure in VS Code.',
            ),
        );
        const connectorSummary = element('p', 'connector-summary');
        connectorSummary.textContent = state.storageUrl
            ? 'Connector: '
                + (state.storageGoal === 'bulk_insert'
                    ? 'HTTPS + BLOB_STORAGE'
                    : wizard.locationPrefix)
                + (authOption ? ' · ' + authOption.label : '')
            : 'Add a storage source to determine the connector.';
        platformStep.appendChild(connectorSummary);
        steps.appendChild(platformStep);

        const objectStep = element('details', 'wizard-step advanced-object-step');
        objectStep.open = advancedObjectNamesOpen;
        objectStep.addEventListener('toggle', function () {
            advancedObjectNamesOpen = objectStep.open;
            persistViewState();
        });
        const objectSummary = element('summary', 'advanced-object-summary');
        objectSummary.appendChild(element('span', 'wizard-step-number', '4'));
        const objectSummaryCopy = element('span');
        objectSummaryCopy.appendChild(element('strong', null, 'Advanced object names'));
        objectSummaryCopy.appendChild(
            element('small', null, 'Override generated credential and data source names.'),
        );
        objectSummary.appendChild(objectSummaryCopy);
        objectStep.appendChild(objectSummary);
        const objectFields = element('div', 'wizard-object-fields');
        objectFields.appendChild(
            textControl('External data source name', 'dataSource', state.dataSource),
        );
        objectFields.appendChild(
            textControl(
                'Database scoped credential name',
                'credentialName',
                state.credentialName,
                'cred_' + (state.dataSource || 'storage'),
            ),
        );
        objectStep.appendChild(objectFields);
        steps.appendChild(objectStep);

        container.appendChild(steps);

        const readiness = storageSetupReadiness();
        const readinessState = element(
            'section',
            'storage-readiness ' + readiness.kind,
        );
        readinessState.setAttribute('role', 'status');
        readinessState.appendChild(element('strong', null, readiness.title));
        readinessState.appendChild(element('p', null, readiness.detail));
        container.appendChild(readinessState);

        const note = element('aside', 'wizard-note');
        note.appendChild(element('strong', null, 'Platform guidance'));
        note.appendChild(element('p', null, wizard.note));
        note.appendChild(
            element(
                'p',
                'secret-note',
                'Secrets stay out of the extension; generated SQL uses placeholders.',
            ),
        );
        container.appendChild(note);

        renderLimitation(container);
        renderDocumentationLinks(container, state.quickAnalyze.documentation);
        container.appendChild(
            element(
                'h2',
                'generated-goal-heading',
                readiness.kind === 'ready'
                    ? 'Generated T-SQL'
                    : readiness.kind === 'template'
                        ? 'T-SQL template'
                        : 'T-SQL preview',
            ),
        );
        renderSqlBlock(
            container,
            'credential_setup',
            (state.statements || {}).credential_setup,
        );
    }

    function renderPanel() {
        const panel = byId('panel-results');
        const tab = resultTab();
        const showLocalStart = tab === 'preview' && state.sourceMode === 'local' && !state.sourceLabel;
        byId('local-start').hidden = !showLocalStart;
        byId('start-workspace-folder').hidden = !state.hasWorkspaceFolder;
        byId('change-source').hidden = showLocalStart;
        byId('return-to-local').hidden = !state.hasRetainedLocalSource;
        byId('change-workspace-folder').hidden = !state.hasWorkspaceFolder;
        byId('panel').setAttribute('aria-labelledby', 'tab-' + tab);
        const parser = panel.querySelector('.parser-settings');
        if (parser) {
            parserSettingsOpen = parser.open;
        }
        clear(panel);
        if (state.metadata && state.metadata.analysis_stage === 'provisional') {
            const provenance = element(
                'p',
                'notice',
                state.busy
                    ? 'Sample preview — analyzing file…'
                    : 'Sample preview only — analysis incomplete.',
            );
            provenance.setAttribute('role', 'status');
            panel.appendChild(provenance);
        } else if (state.metadata && state.metadata.schema_inference === 'sampled') {
            panel.appendChild(element('p', 'notice', 'Sampled schema — the full source has not been verified.'));
        }
        renderFileSettings(panel);
        if (showLocalStart) {
            return;
        }
        if (tab === 'preview') {
            renderPreview(panel);
        } else if (tab === 'schema') {
            renderSchema(panel);
        } else if (tab === 'credential_setup') {
            renderCredentialSetup(panel);
        } else {
            const selected = preferredSqlKind(state.activeTab);
            if (selected) {
                if (lastSqlKind !== state.activeTab && visibleSqlKinds().some(({ id }) => id === state.activeTab)) {
                    lastSqlKind = state.activeTab;
                    persistViewState();
                }
                renderStatement(panel, selected);
            }
        }
    }

    function render() {
        if (!state) {
            return;
        }
        const focus = captureFocus();
        const start = byId('local-start');
        const browser = byId('azure-browser');
        const focusWasInStart = start.contains(document.activeElement);
        const focusWasInAzure = browser.contains(document.activeElement);
        const wasAzureOpen = !browser.hidden;
        renderHeader();
        renderStatus();
        renderAzureBrowser();
        renderFiles();
        renderTabs();
        renderingPanel = true;
        try {
            renderPanel();
        } finally {
            renderingPanel = false;
        }
        restoreFocus(focus);
        if (state.azure.open && !wasAzureOpen) {
            (byId(azureEntryFocus) || byId('azure-back')).focus({ preventScroll: true });
            azureEntryFocus = null;
        } else if (state.azure.open && focusWasInAzure && !browser.contains(document.activeElement)) {
            browser.querySelector('[data-action="switchAzureView"][aria-pressed="true"]')
                .focus({ preventScroll: true });
        } else if (wasAzureOpen && !state.azure.open) {
            const menu = byId(azureReturnFocus);
            (menu && !menu.closest('[hidden]') ? menu.querySelector('summary') : byId('panel'))
                .focus({ preventScroll: true });
            azureReturnFocus = null;
            azureView = null;
            publicContainerFormOpen = false;
            publicContainerUrlDraft = '';
            publicContainerPrefixDraft = '';
        } else if (focusWasInStart && start.hidden) {
            byId('panel').focus({ preventScroll: true });
        }
    }

    // -- events --------------------------------------------------------------

    function switchAzureView(mode) {
        azureView = mode;
        rerenderAzureBrowser();
        byId('azure-mode-' + mode).focus({ preventScroll: true });
    }

    document.addEventListener('mousedown', function (event) {
        if (event.button === 0 && event.target instanceof Element
            && event.target.closest('[data-sql-action], [data-action="exportAllSql"]')
            && document.activeElement?.matches('[data-edit="sql-name"], [data-edit="sql-url"]')) {
            event.preventDefault();
        }
    });

    document.addEventListener('click', function (event) {
        const target = event.target;
        if (!(target instanceof Element)) {
            return;
        }

        const clickedMenu = target.closest('.action-menu');
        document.querySelectorAll('.action-menu[open]').forEach(function (menu) {
            if (menu !== clickedMenu) {
                menu.open = false;
            }
        });

        const fileItem = target.closest('.file-item');
        if (fileItem && fileItem.dataset.fileId) {
            post({ type: 'selectFile', fileId: fileItem.dataset.fileId });
            return;
        }

        const azureAccount = target.closest('[data-azure-account]');
        if (azureAccount && azureAccount.dataset.azureAccount) {
            post({
                type: 'azureBrowserSelectAccount',
                accountId: azureAccount.dataset.azureAccount,
            });
            return;
        }

        const azureEntry = target.closest('[data-azure-entry]');
        if (azureEntry && azureEntry.dataset.azureEntry) {
            post({
                type: 'azureBrowserOpenEntry',
                entryId: azureEntry.dataset.azureEntry,
            });
            return;
        }

        const azureCrumb = target.closest('[data-azure-depth]');
        if (azureCrumb && azureCrumb.dataset.azureDepth !== undefined) {
            post({
                type: 'azureBrowserNavigate',
                depth: Number(azureCrumb.dataset.azureDepth),
            });
            return;
        }

        const folder = target.closest('[data-folder-path]');
        if (folder && folder.dataset.folderPath) {
            // While filtering, every folder is force-expanded so matches stay
            // visible. Recording a toggle here would apply to state the user
            // cannot see and would surface later as folders they never
            // collapsed, so the click is ignored instead.
            if (fileFilter.trim() !== '') {
                return;
            }
            const folderPath = folder.dataset.folderPath;
            if (collapsedFolders.has(folderPath)) {
                collapsedFolders.delete(folderPath);
            } else {
                collapsedFolders.add(folderPath);
            }
            persistViewState();
            renderFiles();
            byId('file-list').focus({ preventScroll: true });
            return;
        }

        const tab = target.closest('.tab');
        if (tab && tab.dataset.tab) {
            selectResultTab(tab.dataset.tab);
            return;
        }

        const sqlAction = target.closest('[data-sql-action]');
        if (sqlAction) {
            sqlAction.focus({ preventScroll: true });
            commitSqlSourceEdit('sql-name');
            commitSqlSourceEdit('sql-url');
            const block = sqlAction.closest('.sql-block');
            const kind = block ? block.dataset.kind : null;
            if (kind) {
                post({
                    type:
                        sqlAction.dataset.sqlAction === 'copy'
                            ? 'copyStatement'
                            : 'openStatementInEditor',
                    kind: kind,
                });
            }
            return;
        }

        const documentation = target.closest('[data-documentation]');
        if (documentation) {
            post({ type: 'openDocumentation', id: documentation.dataset.documentation });
            return;
        }

        const action = target.closest('[data-action]');
        if (!action) {
            return;
        }
        const name = action.dataset.action;
        if (name === 'exportAllSql') {
            action.focus({ preventScroll: true });
            commitSqlSourceEdit('sql-name');
            commitSqlSourceEdit('sql-url');
        }
        if (clickedMenu) {
            clickedMenu.open = false;
            clickedMenu.querySelector('summary').focus();
        }
        if (name === 'openPublicSource' || name === 'openAzureBrowser') {
            publicContainerFormOpen = name === 'openPublicSource';
            azureView = publicContainerFormOpen ? 'public' : 'authenticated';
            azureReturnFocus = clickedMenu?.id || null;
            azureEntryFocus = publicContainerFormOpen ? 'azure-public-container-url' : 'azure-back';
            post({ type: 'openAzureBrowser', preserveSource: true });
            return;
        }
        if (name === 'switchAzureView') {
            switchAzureView(action.dataset.mode);
            return;
        }
        if (name === 'editPublicContainer') {
            publicContainerFormOpen = true;
            rerenderAzureBrowser();
            byId('azure-public-container-url').focus();
            return;
        }
        if (name === 'azureBrowserOpenPublicContainer') {
            event.preventDefault();
            submitPublicContainer();
            return;
        }
        if (name === 'azureBrowserBrowseAnonymously') {
            azureView = null;
            publicContainerFormOpen = false;
            post({ type: name });
            return;
        }
        if (['azureBrowserClose', 'azureBrowserDisconnect', 'azureBrowserConnect', 'activateLocalSource'].includes(name)) {
            publicContainerFormOpen = false;
            publicContainerUrlDraft = '';
            publicContainerPrefixDraft = '';
        }
        if (name === 'saveImportProfile') {
            post({ type: name, fileId: action.dataset.fileId, name: profileNameDraft });
            return;
        }
        if (name === 'applyImportProfile') {
            clearFileEdits();
            post({ type: name, fileId: action.dataset.fileId, name: selectedImportProfile });
            return;
        }
        if (name === 'deleteImportProfile') {
            post({ type: name, name: selectedImportProfile });
            return;
        }
        if (['resetFileSettings', 'undoFileSettings', 'clearColumnOverrides'].includes(name)) {
            clearFileEdits();
            post({ type: name, fileId: action.dataset.fileId });
            return;
        }
        if (name === 'resetParserOverride') {
            clearFileEdits();
            post({ type: name, fileId: action.dataset.fileId, key: action.dataset.parserKey });
            return;
        }
        if (name === 'useStorageUrl') {
            const input = document.querySelector('.storage-url-input');
            pendingEdits.delete('knownStorageUrl');
            persistViewState();
            post({ type: 'setStorageUrl', value: input ? input.value.trim() : '' });
            return;
        }
        if (name === 'clearStorageUrl') {
            pendingEdits.delete('knownStorageUrl');
            persistViewState();
            post({ type: 'setStorageUrl', value: '' });
            return;
        }
        post({ type: name });
    });

    document.addEventListener('submit', function (event) {
        if (event.target instanceof Element && event.target.id === 'azure-public-container-form') {
            event.preventDefault();
            submitPublicContainer();
        }
    });

    document.addEventListener('change', function (event) {
        const target = event.target;
        if (!(target instanceof Element)) {
            return;
        }
        const sqlEdit = target.dataset.edit;
        if (sqlEdit === 'sqlKind') {
            post({ type: 'setTab', tab: target.value });
            return;
        }
        if (target.id === 'platform') {
            post({ type: 'setPlatform', platform: target.value });
            return;
        }
        if (target.dataset && target.dataset.azureSelect === 'tenant') {
            post({
                type: 'azureBrowserSelectTenant',
                tenantId: target.value,
            });
            return;
        }
        if (target.dataset && target.dataset.azureSelect === 'subscription') {
            post({
                type: 'azureBrowserSelectSubscription',
                subscriptionId: target.value,
            });
            return;
        }
        if (target.id === 'azure-format-filter') {
            azureFormat = target.value;
            persistViewState();
            rerenderAzureBrowser();
            return;
        }
        const edit = target.dataset ? target.dataset.edit : null;
        if (edit === 'importProfile') {
            selectedImportProfile = target.value;
            render();
            return;
        }
        if (edit === 'authMethod') {
            post({ type: 'setAuthMethod', value: target.value });
            return;
        }
        if (edit === 'storageGoal') {
            post({ type: 'setStorageGoal', value: target.value });
            return;
        }
        if (edit === 'azureFolderFormat') {
            post({ type: 'setAzureFolderFormat', value: target.value });
            return;
        }
        if (edit === 'previewRows') {
            const rows = Number(target.value);
            if (isFinite(rows)) {
                cancelDebounce('previewRows');
                pendingEdits.delete('previewRows');
                persistViewState();
                post({ type: 'setPreviewRows', rows: Math.trunc(rows) });
            }
            return;
        }
    });

    document.addEventListener('input', function (event) {
        const target = event.target;
        if (target instanceof Element && target.id === 'azure-public-container-url') {
            publicContainerUrlDraft = target.value;
            return;
        }
        if (target instanceof Element && target.id === 'azure-public-container-prefix') {
            publicContainerPrefixDraft = target.value;
            return;
        }
        if (target instanceof Element && target.id === 'file-filter') {
            const value = target.value;
            fileFilter = value;
            persistViewState();
            renderFiles();
            post({ type: 'setFileFilter', value: value });
            return;
        }
        if (target instanceof Element && target.id === 'azure-account-search') {
            azureAccountQuery = target.value;
            persistViewState();
            rerenderAzureBrowser();
            return;
        }
        if (target instanceof Element && target.id === 'azure-subscription-search') {
            azureSubscriptionQuery = target.value;
            persistViewState();
            rerenderAzureBrowser();
            return;
        }
        if (target instanceof Element && target.id === 'azure-entry-search') {
            azureEntryQuery = target.value;
            persistViewState();
            rerenderAzureBrowser();
            return;
        }
        if (
            !(target instanceof Element) ||
            !target.dataset ||
            (!target.dataset.edit && !target.dataset.parserOption)
        ) {
            return;
        }
        const edit = target.dataset.edit;
        const value = target.value;

        if (edit === 'importProfileName') {
            profileNameDraft = value;
            byId('save-import-profile').disabled = !state.selectedFileId || !value.trim();
            return;
        }
        if (
            target.dataset.fileId !== undefined
            && target.dataset.fileId !== (state.selectedFileId || '')
        ) {
            return;
        }
        if (target.dataset.parserOption) {
            const parserKey = target.dataset.parserOption;
            const fileId = target.dataset.fileId;
            pendingEdits.set('parser:' + parserKey, value);
            post({
                type: 'setParserOverride',
                fileId: fileId,
                key: parserKey,
                value: value,
            });
            return;
        }

        if (edit === 'override') {
            const column = target.dataset.column;
            const fileId = target.dataset.fileId;
            pendingEdits.set('override:' + column, value);
            post({
                type: 'setColumnOverride',
                fileId: fileId,
                column: column,
                sqlType: value,
            });
            return;
        }
        if (edit === 'previewRows') {
            const rows = Number(value);
            if (!isFinite(rows)) {
                return;
            }
            pendingEdits.set('previewRows', value);
            persistViewState();
            debounce('previewRows', function () {
                pendingEdits.delete('previewRows');
                persistViewState();
                post({ type: 'setPreviewRows', rows: Math.trunc(rows) });
            }, 350);
            return;
        }
        if (edit === 'knownStorageUrl') {
            pendingEdits.set(edit, value);
            persistViewState();
            return;
        }
        if (edit === 'sql-name' || edit === 'sql-url') {
            pendingEdits.set(edit, value);
            return;
        }

        const messageType = {
            tableName: 'setTableName',
            schemaName: 'setSchemaName',
            dataSource: 'setDataSource',
            credentialName: 'setCredentialName',
            formatName: 'setFormatName',
        }[edit];
        if (!messageType) {
            return;
        }
        pendingEdits.set(edit, value);
        post({ type: messageType, fileId: target.dataset.fileId || null, value: value });
    });

    document.addEventListener('focusout', function (event) {
        if (!renderingPanel && event.target instanceof HTMLInputElement
            && ['sql-name', 'sql-url'].includes(event.target.dataset.edit)) {
            commitSqlSourceEdit(event.target.dataset.edit);
        }
    });

    document.addEventListener('keydown', function (event) {
        const result = event.target instanceof Element ? event.target.closest('#tablist .tab') : null;
        if (result && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
            const tabs = Array.from(byId('tablist').children);
            const current = tabs.indexOf(result);
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
                : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
            event.preventDefault();
            tabs[next].focus({ preventScroll: true });
            selectResultTab(tabs[next].dataset.tab);
            return;
        }
        if (event.key === 'Enter' && event.target instanceof HTMLInputElement
            && ['sql-name', 'sql-url'].includes(event.target.dataset.edit)) {
            event.preventDefault();
            commitSqlSourceEdit(event.target.dataset.edit);
            return;
        }
        const mode = event.target instanceof Element
            ? event.target.closest('[data-action="switchAzureView"]') : null;
        if (mode && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
            event.preventDefault();
            switchAzureView(event.key === 'Home' || (event.key !== 'End' && mode.dataset.mode === 'public')
                ? 'authenticated' : 'public');
            return;
        }
        const menu = event.target instanceof Element ? event.target.closest('.action-menu') : null;
        if (menu && event.key === 'Escape' && menu.open) {
            event.preventDefault();
            menu.open = false;
            menu.querySelector('summary').focus();
            return;
        }
        if (menu && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
            event.preventDefault();
            menu.open = true;
            const items = Array.from(menu.querySelectorAll('button:not([hidden]):not(:disabled)'));
            if (items.length) {
                const current = items.indexOf(event.target);
                const next = event.key === 'ArrowDown' ? (current + 1) % items.length
                    : (current <= 0 ? items.length - 1 : current - 1);
                items[next].focus();
            }
            return;
        }
        if (event.key === 'Escape' && state && state.azure.open) {
            event.preventDefault();
            post({ type: 'azureBrowserClose' });
            return;
        }
        if (
            event.key === 'Enter'
            && event.target instanceof Element
            && event.target.matches('.storage-url-input')
        ) {
            event.preventDefault();
            pendingEdits.delete('knownStorageUrl');
            post({ type: 'setStorageUrl', value: event.target.value.trim() });
            return;
        }
        const list = byId('file-list');
        if (!list || !list.contains(event.target)) {
            return;
        }
        const items = visibleFileItems();
        if (items.length === 0) {
            return;
        }
        let index = items.findIndex(function (item) {
            return item.getAttribute('aria-selected') === 'true';
        });
        if (event.key === 'ArrowDown') {
            index = Math.min(items.length - 1, index + 1);
        } else if (event.key === 'ArrowUp') {
            index = Math.max(0, index - 1);
        } else if (event.key === 'Home') {
            index = 0;
        } else if (event.key === 'End') {
            index = items.length - 1;
        } else {
            return;
        }
        event.preventDefault();
        post({ type: 'selectFile', fileId: items[index].dataset.fileId });
    });

    window.addEventListener('message', function (event) {
        const message = event.data;
        if (!message || message.type !== 'state' || !message.state) {
            return;
        }
        if (state && (
            state.selectedFileId !== message.state.selectedFileId
            || state.sourceMode !== message.state.sourceMode
            || state.settingsRevision !== message.state.settingsRevision
        )) {
            clearFileEdits();
        }
        acknowledgePendingEdits(message.state);
        fileFilter = message.state.fileFilter || '';
        state = message.state;
        render();
    });

    post({ type: 'ready' });
})();
