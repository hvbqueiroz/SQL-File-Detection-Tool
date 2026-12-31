/**
 * Semantic invariants for the ported SQL generator.
 *
 * The parity suite proves the port agrees with Python. This suite pins the
 * behaviours the product depends on directly, so a future refactor of *both*
 * implementations cannot quietly regress them. Assertions target structure
 * (statement present, option present, identifier escaped) rather than exact
 * whitespace.
 */

import * as assert from 'assert';
import { describe, it } from 'node:test';

import {
    deduplicateSharedPrerequisites,
    generateAllStatements,
    generateBestPractices,
    generateCredentialSetup,
    generateBulkInsert,
    generateCompleteDdl,
    generateCreateTable,
    generateExternalFileFormat,
    generateExternalTable,
    generateJsonFunctions,
    resolveTableName,
} from '../../native/sql/generator';
import { generateOpenrowset } from '../../native/sql/openrowset';
import { defaultExternalFormatName } from '../../native/sql/generatorHelpers';
import {
    azureBulkStorageParts,
    azureVirtualizationParts,
    fabricOnelakeParts,
    singleFileStorageUrl,
    sqlServerStorageParts,
} from '../../native/sql/storage';
import {
    DEFAULT_TARGET_PLATFORM,
    PLATFORMS,
    mapTypeToSql,
    normalizePlatform,
} from '../../native/sql/typeMapping';
import { analyzeFileMetadata } from '../../native/detector';
import { resolveWithinRoot } from '../../native/paths';
import { fixturePath, REPO_ROOT } from './parityInvariants';
import { TARGET_TABLE_MAX_COLUMNS } from '../../native/limits';
import type { GeneratorMetadata, TargetPlatform } from '../../native/types';

const STORAGE_URLS: Readonly<Record<string, string | null>> = {
    local: null,
    azure_blob: 'https://acct.blob.core.windows.net/container/folder/file.csv',
    adls: 'abfss://container@acct.dfs.core.windows.net/folder/file.csv',
    s3: 's3://bucket/folder/file.csv',
    onelake: 'abfss://ws@onelake.dfs.fabric.microsoft.com/lh/Files/f',
};

function csvMetadata(): GeneratorMetadata {
    return {
        file_path: 'C:/data/sales.csv',
        file_name: 'sales.csv',
        file_type: 'csv',
        file_size: 4096,
        encoding: 'utf-8',
        delimiter: ',',
        has_header: true,
        row_count: 100,
        column_count: 3,
        nullable_columns: ['note'],
        max_string_lengths: { note: 100 },
        schema: [
            ['id', 'int64'],
            ['amount', 'float64'],
            ['note', 'object'],
        ],
    };
}

function csvBooleanMetadata(): GeneratorMetadata {
    return {
        ...csvMetadata(),
        schema: [
            ['id', 'int64'],
            ['active', 'bool'],
        ],
        column_count: 2,
    };
}

function ndjsonMetadata(columnCount: number): GeneratorMetadata {
    return {
        file_path: 'C:/data/wide.ndjson',
        file_name: 'wide.ndjson',
        file_type: 'json',
        file_size: 1024,
        schema: Array.from(
            { length: columnCount },
            (_, index): [string, string] => [`field_${index}`, 'int32'],
        ),
        column_count: columnCount,
        nullable_columns: [],
        json_format: 'ndjson',
        json_typed_projection_safe: true,
        schema_inference: 'full',
    };
}

function executableSql(sql: string): string {
    return sql
        .split('\n')
        .filter((line) => line.trim() && !line.trim().startsWith('--'))
        .join('\n');
}

function parquetMetadata(): GeneratorMetadata {
    return {
        file_path: 'C:/data/sales.parquet',
        file_name: 'sales.parquet',
        file_type: 'parquet',
        file_size: 8192,
        encoding: 'binary',
        row_count: 50,
        column_count: 2,
        nullable_columns: [],
        compression: 'SNAPPY',
        schema: [
            ['id', 'int32'],
            ['ts', 'timestamp[us, tz=UTC]'],
        ],
    };
}

function jsonMetadata(): GeneratorMetadata {
    return {
        file_path: 'C:/data/orders.json',
        file_name: 'orders.json',
        file_type: 'json',
        file_size: 2048,
        encoding: 'utf-8',
        row_count: 10,
        column_count: 2,
        nullable_columns: [],
        json_format: 'array',
        schema: [
            ['order_id', 'int64'],
            ['customer', 'object'],
        ],
    };
}

function deltaMetadata(): GeneratorMetadata {
    return {
        file_path: 'C:/data/events_delta',
        file_name: 'events_delta',
        file_type: 'delta',
        file_size: 16384,
        encoding: 'binary',
        row_count: null,
        column_count: 2,
        nullable_columns: ['event_name'],
        sql_type_overrides: { event_name: 'NVARCHAR(255)' },
        schema: [
            ['event_id', 'int64'],
            ['event_name', 'string'],
        ],
    };
}

const FIXTURES: Readonly<Record<string, () => GeneratorMetadata>> = {
    csv: csvMetadata,
    parquet: parquetMetadata,
    json: jsonMetadata,
    delta: deltaMetadata,
};

describe('generator matrix: 6 targets x 4 formats x local/remote', () => {
    for (const platform of PLATFORMS) {
        for (const [format, build] of Object.entries(FIXTURES)) {
            for (const [label, storageUrl] of Object.entries(STORAGE_URLS)) {
                it(`${platform} / ${format} / ${label} produces every tab`, () => {
                    const statements = generateAllStatements(build(), {
                        targetPlatform: platform,
                        dataSource: 'MyDataSource',
                        schemaName: 'dbo',
                        storageUrl,
                    });

                    for (const [name, sql] of Object.entries(statements)) {
                        assert.strictEqual(
                            typeof sql,
                            'string',
                            `${name} must always be a string`,
                        );
                        assert.ok(
                            sql.length > 0,
                            `${name} must never be empty; use an explanatory ` +
                                'comment instead',
                        );
                        assert.ok(
                            !sql.includes('undefined') && !sql.includes('[object Object]'),
                            `${name} leaked a JavaScript value: ${sql.slice(0, 200)}`,
                        );
                        assert.ok(
                            !/\bNaN\b/.test(sql),
                            `${name} emitted NaN: ${sql.slice(0, 200)}`,
                        );
                    }
                });
            }
        }
    }
});

describe('delimited Boolean safety', () => {
    it('reads lexical True/False values as text instead of an invalid BIT conversion', () => {
        const metadata = csvBooleanMetadata();
        const createTable = generateCreateTable(metadata);
        const openrowset = generateOpenrowset(metadata, {
            targetPlatform: 'azure_sql_db',
            dataSource: 'MyDataSource',
            storageUrl: STORAGE_URLS.azure_blob,
        });
        const externalTable = generateExternalTable(metadata, {
            targetPlatform: 'azure_sql_db',
            dataSource: 'MyDataSource',
            storageUrl: STORAGE_URLS.azure_blob,
        });

        for (const sql of [createTable, openrowset, externalTable]) {
            assert.match(sql, /\[active\]\s+NVARCHAR\(5\)/);
            assert.doesNotMatch(sql, /\[active\]\s+BIT/);
        }
    });

    it('keeps native Boolean columns typed as BIT for schema-bearing formats', () => {
        const sql = generateCreateTable({
            ...parquetMetadata(),
            schema: [['active', 'bool']],
            column_count: 1,
        });
        assert.match(sql, /\[active\]\s+BIT/);
    });
});

describe('unsupported binary and table formats never fall through to CSV', () => {
    for (const platform of PLATFORMS) {
        for (const [fileType, fileName] of [
            ['orc', 'orders.orc'],
            ['rc', 'orders.rc'],
            ['iceberg', 'v1.metadata.json'],
        ] as const) {
            for (const storageUrl of Object.values(STORAGE_URLS)) {
                it(`${platform} / ${fileType} / ${storageUrl ?? 'local'}`, () => {
                    const metadata = {
                        ...csvMetadata(),
                        file_type: fileType,
                        file_name: fileName,
                        file_path: `C:/data/${fileName}`,
                    };
                    const statements = generateAllStatements(metadata, {
                        targetPlatform: platform,
                        storageUrl,
                    });
                    for (const key of ['bulk_insert', 'openrowset'] as const) {
                        const executable = statements[key]
                            .split('\n')
                            .filter((line) => !line.trimStart().startsWith('--'))
                            .join('\n');
                        assert.ok(!/FORMAT\s*=\s*'CSV'/i.test(executable), statements[key]);
                        assert.ok(!/\b(BULK INSERT|OPENROWSET)\b/i.test(executable), statements[key]);
                    }
                    const allSql = Object.values(statements).join('\n');
                    assert.ok(!/FORMAT\s*=\s*'CSV'/i.test(allSql), allSql);
                });
            }
        }
    }
});

describe('audited generated-SQL regressions', () => {
    it('declares MAX text in Azure SQL Database and SQL Server 2025 Parquet and Delta readers', () => {
        const parquet: GeneratorMetadata = {
            ...parquetMetadata(),
            schema: [['CountryID', 'int32'], ['Bord]er', 'string'], ['Label', 'string']],
            column_count: 3,
            sql_type_overrides: { Label: 'NVARCHAR(50)' },
        };
        const delta: GeneratorMetadata = {
            ...parquet,
            file_type: 'delta',
            file_name: 'countries',
            schema: [['CountryID', 'int32'], ['Bord]er', 'str'], ['Label', 'string']],
        };
        const projection = [
            'WITH (',
            '    [CountryID] INT,',
            '    [Bord]]er] VARCHAR(MAX),',
            '    [Label] VARCHAR(MAX)',
            ')',
        ].join('\n');
        const root = 'abs://datasets@acct.blob.core.windows.net/wwi';
        for (const [platform, metadata, path, reads] of [
            ['azure_sql_db', parquet, 'sales.parquet', 2],
            ['azure_sql_db', delta, 'countries/', 1],
            ['sql_server_2025', parquet, 'sales.parquet', 1],
            ['sql_server_2025', delta, 'countries/', 1],
        ] as const) {
            const options = { storageUrl: `${root}/${path}`, targetPlatform: platform };
            const sql = generateOpenrowset(metadata, options);
            assert.equal(sql.split(projection).length - 1, reads, `${platform} ${path}`);
            assert.equal(
                sql.includes('-- The WITH clause comes from the analyzed file'),
                reads === 2,
                `${platform} ${path} wildcard note`,
            );
            assert.ok(sql.includes(`BULK 'wwi/${path}'`), `${platform} ${path}`);
            assert.doesNotMatch(sql, /COLLATE/);
            assert.match(sql, /without a UTF-8 collation, characters outside its code page/);
            const ddl = generateCreateTable(metadata, options);
            // Destination overrides shape the table, never the file reader.
            assert.match(executableSql(ddl), /\[Bord\]\]er\] NVARCHAR\(MAX\)/);
            assert.match(executableSql(ddl), /\[Label\] +NVARCHAR\(50\)/);
            assert.match(ddl, /-- {5}\[Bord\]\]er\] VARCHAR\(MAX\),/);
            assert.match(ddl, /-- {5}\[Label\] VARCHAR\(MAX\)\n/);
            assert.doesNotMatch(generateOpenrowset(metadata, {
                ...options, targetPlatform: 'sql_server_2022',
            }), /\bWITH \(/);
        }
    });

    it('projects Parquet reader types, not destination types, next to MAX text', () => {
        const metadata: GeneratorMetadata = {
            ...parquetMetadata(),
            schema: [
                ['note', 'string'],
                ['ratio', 'float'],
                ['amount', 'double'],
                ['price', 'decimal128(20, 5)'],
                ['local_ts', 'timestamp[us]'],
                ['utc_ts', 'timestamp[ms, tz=UTC]'],
                ['spark_ts', 'timestamp[ns]'],
                ['day', 'date32[day]'],
                ['big', 'uint64'],
                ['flag', 'bool'],
                ['blob', 'large_binary'],
            ],
            parquet_physical_types: { spark_ts: 'INT96', local_ts: 'INT64', utc_ts: 'INT64' },
        };
        const sql = generateOpenrowset(metadata, {
            targetPlatform: 'sql_server_2025',
            storageUrl: STORAGE_URLS.azure_blob,
        });
        assert.ok(sql.includes([
            'WITH (',
            '    [note] VARCHAR(MAX),',
            '    [ratio] REAL,',
            '    [amount] FLOAT,',
            '    [price] DECIMAL(20,5),',
            '    [local_ts] DATETIME2(7),',
            '    [utc_ts] DATETIME2(7),',
            '    [spark_ts] DATETIME2(7),',
            '    [day] DATE,',
            '    [big] DECIMAL(20,0),',
            '    [flag] BIT,',
            '    [blob] VARBINARY(MAX)',
            ')',
        ].join('\n')), sql);
        // Delta's decimal spelling, and binary, which Delta never uses for ENUM or JSON.
        const delta = generateOpenrowset({
            ...metadata,
            file_type: 'delta',
            schema: [['note', 'str'], ['price', 'decimal(20,5)'], ['payload', 'binary']],
            parquet_physical_types: undefined,
        }, { targetPlatform: 'azure_sql_db', storageUrl: STORAGE_URLS.azure_blob });
        assert.ok(delta.includes(
            '    [note] VARCHAR(MAX),\n    [price] DECIMAL(20,5),\n    [payload] VARBINARY(MAX)\n)',
        ), delta);
    });

    it('projects real analyzer output for a Parquet file with decimal and text columns', async () => {
        const reference = await resolveWithinRoot(
            fixturePath('data sample/tables/events_iceberg/data/00000-0-demo.parquet'),
            REPO_ROOT,
        );
        const metadata = await analyzeFileMetadata(reference);
        for (const targetPlatform of ['azure_sql_db', 'sql_server_2025'] as const) {
            const options = { targetPlatform, storageUrl: STORAGE_URLS.azure_blob };
            const projection = '    [event_name] VARCHAR(MAX),';
            assert.ok(generateOpenrowset(metadata, options).includes(
                `${projection}\n    [event_value] FLOAT,\n    [is_test] BIT,\n`
                + '    [event_ts] DATETIME2(7),\n    [amount] DECIMAL(12,2)\n)',
            ), targetPlatform);
            assert.ok(generateCreateTable(metadata, options).includes(`-- ${projection}`), targetPlatform);
        }
    });

    it('uses reader types, not destination overrides, in quick-load without text', () => {
        const metadata: GeneratorMetadata = {
            ...parquetMetadata(),
            schema: [['r', 'float'], ['i', 'int32']],
            sql_type_overrides: { i: 'NVARCHAR(50)' },
        };
        for (const targetPlatform of ['azure_sql_db', 'sql_server_2025'] as const) {
            const options = { targetPlatform, storageUrl: STORAGE_URLS.azure_blob };
            const quickLoad = generateCreateTable(metadata, options).split('-- QUICK LOAD')[1] ?? '';
            assert.match(quickLoad, /-- {5}\[r\] REAL,\n-- {5}\[i\] INT\n/, targetPlatform);
            assert.doesNotMatch(quickLoad, /NVARCHAR\(50\)|error 16507|UTF-8 collation/, targetPlatform);
        }
    });

    it('keeps inference when any column has no known reader type', () => {
        const base = parquetMetadata();
        for (const [label, metadata] of [
            ['missing schema', { ...base, schema: null }],
            ['nested column', { ...base, schema: [['note', 'string'], ['nested', 'struct<id: int64>']] }],
            ['INT64 nanoseconds', {
                ...base,
                schema: [['note', 'string'], ['ns', 'timestamp[ns]']],
                parquet_physical_types: { ns: 'INT64' },
            }],
            ['fixed-length binary', { ...base, schema: [['note', 'string'], ['id', 'fixed_size_binary[16]']] }],
            ['decimal over 38', { ...base, schema: [['note', 'string'], ['wide', 'decimal(40,2)']] }],
            ['Parquet decimal over 38', { ...base, schema: [['note', 'string'], ['wide', 'decimal128(40, 2)']] }],
            ['Parquet binary, possibly ENUM or JSON', { ...base, schema: [['note', 'string'], ['status', 'binary']] }],
            ['nested column named like an Object member', {
                ...base,
                schema: [['note', 'string'], ['constructor', 'struct<id: int32>']],
                parquet_physical_types: { note: 'BYTE_ARRAY' },
            }],
            ['empty column name', { ...base, schema: [['note', 'string'], ['', 'int32']] }],
            ['column name over 128 characters', { ...base, schema: [['note', 'string'], ['n'.repeat(129), 'int32']] }],
            ['unknown Delta type', { ...base, file_type: 'delta', schema: [['note', 'str'], ['v', 'unknown<variant>']] }],
            ['control character name', { ...base, schema: [['note', 'string'], ['a\tb', 'int32']] }],
            ['Delta fallback schema', {
                ...base,
                file_type: 'delta',
                schema: [['note', 'string']],
                schema_inference: 'underlying_parquet_file',
            }],
        ] as const satisfies ReadonlyArray<readonly [string, GeneratorMetadata]>) {
            for (const targetPlatform of ['azure_sql_db', 'sql_server_2025'] as const) {
                const options = { targetPlatform, storageUrl: STORAGE_URLS.azure_blob };
                const sql = generateOpenrowset(metadata, options);
                assert.match(sql, /explicit WITH schema using VARCHAR\(MAX\) to avoid error 16507/, label);
                assert.doesNotMatch(executableSql(sql), /\bWITH \(/, label);
                if (metadata.schema) {
                    const quickLoad = generateCreateTable(metadata, options).split('-- QUICK LOAD')[1] ?? '';
                    assert.match(quickLoad, /avoid error 16507/, label);
                    assert.doesNotMatch(quickLoad, /WITH \(/, label);
                    // A positional SELECT * of a whole Delta table may not fit a one-file schema.
                    assert.equal(
                        /SELECT \*/.test(quickLoad),
                        metadata.schema_inference !== 'underlying_parquet_file',
                        label,
                    );
                    if (metadata.schema_inference === 'underlying_parquet_file') {
                        assert.match(quickLoad, /Verify the complete Delta schema before loading/, label);
                    }
                }
            }
        }
    });

    it('does not leave a trailing comma in SQL Server 2019 Blob OPENROWSET', () => {
        const sql = generateOpenrowset(csvMetadata(), {
            targetPlatform: 'sql_server_2019',
            storageUrl: STORAGE_URLS.azure_blob,
            dataSource: 'AuditDS',
        });
        assert.doesNotMatch(sql, /CODEPAGE[^\n]*,\s*--[^\n]*\n\)/);
        assert.match(sql, /CODEPAGE\s*=\s*'65001'\s+-- UTF-8\n\)/);
    });

    it('uses schemaless OPENJSON for unsafe single-object values', () => {
        const metadata: GeneratorMetadata = {
            ...jsonMetadata(),
            json_format: 'object',
            json_typed_projection_safe: false,
            schema: [['value', 'large_string']],
        };
        const sql = generateJsonFunctions(metadata, {
            targetPlatform: 'sql_server_2022',
        });
        assert.match(sql, /JSON_VALUE is limited to NVARCHAR\(4000\)/);
        assert.match(sql, /SELECT \[key\], \[value\], \[type\]\s+FROM OPENJSON\(@json\)/);
        assert.doesNotMatch(executableSql(sql), /\bJSON_VALUE\s*\(/i);
    });

    it('uses typed OPENJSON for object values wider than JSON_VALUE', () => {
        const metadata: GeneratorMetadata = {
            ...jsonMetadata(),
            json_format: 'object',
            json_typed_projection_safe: true,
            schema: [['payload', 'string']],
            max_string_lengths: { payload: 4001 },
        };
        const sql = generateJsonFunctions(metadata, {
            targetPlatform: 'sql_server_2022',
        });
        assert.match(sql, /\[payload\]\s+NVARCHAR\(MAX\)/);
        assert.match(sql, /FROM OPENJSON\(@json\)\s+WITH \(/);
        assert.doesNotMatch(executableSql(sql), /\bJSON_VALUE\s*\(/i);
    });

    it('frames every cloud NDJSON read by LF', () => {
        const sql = generateJsonFunctions(ndjsonMetadata(2), {
            targetPlatform: 'azure_sql_db',
            storageUrl: STORAGE_URLS.azure_blob,
            dataSource: 'AuditDS',
        });
        const framedReads = sql
            .split('FROM OPENROWSET(')
            .slice(1)
            .filter((block) => /FORMAT\s*=\s*'CSV'/.test(block));
        assert.ok(framedReads.length >= 2, sql);
        for (const block of framedReads) {
            assert.match(block, /ROWTERMINATOR\s*=\s*'0x0a'/);
        }
    });

    it('keeps the effective cloud source in complete DDL', () => {
        const options = {
            targetPlatform: 'sql_server_2022' as const,
            dataSourceType: 'azure_blob' as const,
            dataSource: 'AuditDS',
            credentialName: 'AuditCredential',
            storageUrl: null,
            authMethod: 'sas',
        };
        const document = generateCompleteDdl(csvMetadata(), options);
        const bulkStart = document.indexOf('BULK INSERT [');
        const bulk = document.slice(
            bulkStart,
            bulkStart + 900,
        );
        assert.match(bulk, /DATA_SOURCE\s*=\s*'AuditDS_Bulk'/);
        assert.doesNotMatch(bulk, /C:\/data/);
    });

    it('keeps parser format overrides in complete DDL regeneration', () => {
        const metadata: GeneratorMetadata = {
            ...csvMetadata(),
            parser_overrides: { format: 'orc' },
        };
        const statements = generateAllStatements(metadata, {
            targetPlatform: 'sql_server_2022',
            storageUrl: STORAGE_URLS.azure_blob,
        });
        const document = generateCompleteDdl(metadata, {
            targetPlatform: 'sql_server_2022',
            storageUrl: STORAGE_URLS.azure_blob,
        });
        assert.doesNotMatch(executableSql(statements.bulk_insert), /\bBULK INSERT\b/);
        assert.doesNotMatch(executableSql(document), /\bBULK INSERT\b/);
        assert.doesNotMatch(document, /FORMAT\s*=\s*'CSV'/i);
    });

    it('keeps detected CSV options and schema in quick-load guidance', () => {
        const sql = generateCreateTable({
            ...csvMetadata(),
            delimiter: '\t',
            codepage: '1200',
            encoding: 'utf-16-le',
        }, {
            targetPlatform: 'azure_sql_db',
            storageUrl: STORAGE_URLS.azure_blob,
        });
        assert.match(sql, /--\s+FIRSTROW\s*=\s*2/);
        assert.match(sql, /--\s+FIELDTERMINATOR\s*=\s*'\\t'/);
        assert.match(sql, /--\s+CODEPAGE\s*=\s*'1200'/);
        assert.match(sql, /-- WITH \(/);
        assert.match(sql, /--\s+\[id\]\s+BIGINT/);
    });

    it('keeps every line of quick-load guidance commented out', () => {
        const sql = generateCreateTable(csvMetadata(), {
            targetPlatform: 'sql_server_2022',
            storageUrl: STORAGE_URLS.azure_blob,
        });
        const quickLoad = sql.slice(sql.indexOf('-- QUICK LOAD'));

        assert.strictEqual(executableSql(quickLoad), '');
        assert.match(quickLoad, /--\s+\[id\]\s+BIGINT,/);
        assert.match(quickLoad, /--\s+\[amount\]\s+FLOAT,/);
    });
});

describe('target platform capabilities', () => {
    it('defaults to Azure SQL Database', () => {
        assert.strictEqual(DEFAULT_TARGET_PLATFORM, 'azure_sql_db');
        const fallback = generateAllStatements(csvMetadata(), {});
        const explicit = generateAllStatements(csvMetadata(), {
            targetPlatform: 'azure_sql_db',
        });
        assert.deepStrictEqual(fallback, explicit);
    });

    it('falls back to the default for unknown platform strings', () => {
        assert.strictEqual(normalizePlatform('not-a-platform'), DEFAULT_TARGET_PLATFORM);
        assert.strictEqual(normalizePlatform(null), DEFAULT_TARGET_PLATFORM);
        assert.strictEqual(normalizePlatform(''), DEFAULT_TARGET_PLATFORM);
    });

    it('uses FIRST_ROW on platforms that speak external file formats', () => {
        const format = generateExternalFileFormat(csvMetadata(), {
            targetPlatform: 'sql_server_2022',
        });
        assert.ok(/FIRST_ROW\s*=\s*2/.test(format), format);
        assert.ok(!/FIRSTROW/.test(format), format);
    });

    it('uses FIRSTROW in BULK INSERT, which is a different keyword', () => {
        const bulk = generateBulkInsert(csvMetadata(), {
            targetPlatform: 'azure_sql_db',
        });
        assert.ok(/FIRSTROW\s*=\s*2/.test(bulk), bulk);
    });

    it('emits REJECT_TYPE only for the Hadoop-style external source platform', () => {
        const hadoop = generateExternalTable(csvMetadata(), {
            targetPlatform: 'sql_server_2019',
            storageUrl: STORAGE_URLS['azure_blob'],
        });
        assert.ok(/REJECT_TYPE\s*=/.test(hadoop), hadoop);

        for (const platform of PLATFORMS.filter((p) => p !== 'sql_server_2019')) {
            const other = generateExternalTable(csvMetadata(), {
                targetPlatform: platform,
                storageUrl: STORAGE_URLS['azure_blob'],
            });
            assert.ok(
                !/REJECT_TYPE\s*=/.test(other),
                `${platform} must not emit REJECT_TYPE`,
            );
        }
    });

    it('only offers a single-LOB read through a BLOB_STORAGE data source', () => {
        // Live certification (Azure SQL Database 12.0.2000.8 and SQL Server 2025
        // 17.0.4065.4) proved SINGLE_CLOB works with DATA_SOURCE when that
        // source is TYPE = BLOB_STORAGE. The restriction applies to the abs:// /
        // adls:// virtualization connectors, so a single-LOB read must always be
        // paired with the dedicated "_Bulk" source.
        for (const platform of PLATFORMS) {
            for (const [label, url] of Object.entries(STORAGE_URLS)) {
                if (url === null) {
                    continue;
                }
                const statements = generateAllStatements(csvMetadata(), {
                    targetPlatform: platform,
                    storageUrl: url,
                });
                const code = Object.values(statements)
                    .join('\n')
                    .split('\n')
                    .filter((line) => !line.trim().startsWith('--'))
                    .join('\n');
                for (const statement of code.split(/\bGO\b/)) {
                    if (!/\bSINGLE_N?CLOB\b/.test(statement)) {
                        continue;
                    }
                    assert.ok(
                        /_Bulk/.test(statement),
                        `${platform}/${label} used a single-LOB read without the `
                            + 'BLOB_STORAGE data source',
                    );
                }
            }
        }
    });

    it('points a Delta external table at the table directory, not a part file', () => {
        // Delta external tables exist on SQL Server 2022+ and Azure SQL Database.
        for (const platform of ['sql_server_2022', 'azure_sql_db'] as const) {
            const external = generateExternalTable(deltaMetadata(), {
                targetPlatform: platform,
                storageUrl:
                    'https://acct.blob.core.windows.net/container/folder/events_delta',
            });
            const location = /LOCATION\s*=\s*'([^']*)'/.exec(external);
            assert.ok(location, `${platform}: no LOCATION in:\n${external}`);
            assert.ok(
                location[1].replace(/\/$/, '').endsWith('events_delta'),
                `${platform}: Delta LOCATION must be the table directory, ` +
                    `got '${location[1]}'`,
            );
            assert.ok(
                !/\.parquet$/i.test(location[1]),
                `${platform}: Delta LOCATION must not be a part file, ` +
                    `got '${location[1]}'`,
            );
            assert.ok(
                /FORMAT_TYPE\s*=\s*DELTA/i.test(external) ||
                    /\[ff_delta[^\]]*\]/i.test(external),
                `${platform}: Delta external table must use the Delta file format`,
            );
        }
    });

    it('declares Delta unavailable on platforms without a Delta file format', () => {
        for (const platform of ['azure_sql_mi', 'fabric_sql_db'] as const) {
            const external = generateExternalTable(deltaMetadata(), {
                targetPlatform: platform,
                storageUrl:
                    'https://acct.blob.core.windows.net/container/folder/events_delta',
            });

            assert.ok(
                /NOT\s+AVAILABLE\s+on/i.test(external),
                `${platform} must state Delta is unavailable:\n${external}`,
            );
        }
    });

    it('maps Parquet TIMESTAMP(NANOS) INT64 only for external tables', () => {
        const metadata: GeneratorMetadata = {
            ...parquetMetadata(),
            schema: [
                ['id', 'int32'],
                ['event_ns', 'timestamp[ns]'],
                ['event_utc', 'timestamp[us, tz=UTC]'],
            ],
            parquet_physical_types: {
                id: 'INT32',
                event_ns: 'INT64',
                event_utc: 'INT64',
            },
        };

        const table = generateCreateTable(metadata, {
            targetPlatform: 'sql_server_2025',
        });

        it('refuses nested Parquet external tables instead of emitting scalar mappings', () => {
            const sql = generateExternalTable({
                ...parquetMetadata(),
                schema: [
                    ['id', 'int32'],
                    ['items', 'list<element: int32>'],
                ],
            }, {
                targetPlatform: 'sql_server_2025',
            });

            assert.match(sql, /NOT AVAILABLE/);
            assert.match(sql, /Flatten or remove nested columns first: items/);
            assert.doesNotMatch(sql, /CREATE EXTERNAL TABLE \[/);
        });
        const external = generateExternalTable(metadata, {
            targetPlatform: 'sql_server_2025',
        });

        assert.match(table, /\[event_ns\]\s+DATETIME2\(7\)/);
        assert.match(table, /\[event_utc\]\s+DATETIMEOFFSET\(6\)/);
        assert.match(external, /\[event_ns\]\s+BIGINT/);
        assert.match(external, /\[event_utc\]\s+DATETIME2\(6\)/);
        assert.match(external, /\[event_ns\] uses BIGINT.*Parquet TIMESTAMP\(NANOS\).*INT64/);
        assert.match(external, /\[event_utc\] uses DATETIME2\(6\).*Parquet timezone timestamp.*INT64/);
    });
});

describe('type mapping edge cases', () => {
    function columnsFor(schema: [string, string][]): string {
        return generateCreateTable(
            { ...csvMetadata(), schema, column_count: schema.length },
            { targetPlatform: 'azure_sql_db' },
        );
    }

    it('maps signed 8-bit integers without losing the sign', () => {
        const sql = columnsFor([['c', 'int8']]);
        // TINYINT is unsigned in T-SQL, so a signed int8 must widen.
        assert.ok(/\[c\]\s+SMALLINT/i.test(sql), sql);
    });

    it('maps unsigned 8-bit integers to TINYINT', () => {
        assert.ok(/\[c\]\s+TINYINT/i.test(columnsFor([['c', 'uint8']])));
    });

    it('widens unsigned 64-bit integers beyond BIGINT', () => {
        const sql = columnsFor([['c', 'uint64']]);
        assert.ok(/\[c\]\s+DECIMAL\(20,\s*0\)/i.test(sql), sql);
    });

    it('preserves decimal precision and scale', () => {
        const sql = columnsFor([['c', 'decimal128(18, 4)']]);
        assert.ok(/\[c\]\s+DECIMAL\(18,\s*4\)/i.test(sql), sql);
    });

    it('uses MAX for unknown string width and bounds only trusted lengths', () => {
        assert.match(columnsFor([['c', 'string']]), /\[c\]\s+NVARCHAR\(MAX\)/);
        const bounded = generateCreateTable({
            ...csvMetadata(),
            schema: [['c', 'object']],
            max_string_lengths: { c: 375 },
        });
        assert.match(bounded, /\[c\]\s+NVARCHAR\(400\)/);
    });

    it('uses preservation types when CSV or JSON evidence is incomplete', () => {
        const sampled: GeneratorMetadata = {
            ...csvMetadata(),
            schema: [['id', 'int32']],
            schema_inference: 'sampled',
        };
        assert.match(generateCreateTable(sampled), /\[id\]\s+NVARCHAR\(MAX\)/);
        assert.match(
            generateCreateTable({
                ...sampled,
                sql_type_overrides: { id: 'BIGINT' },
            }),
            /\[id\]\s+BIGINT/,
        );
    });

    it('bounds inferred Parquet LOB columns for external tables', () => {
        const metadata: GeneratorMetadata = {
            ...parquetMetadata(),
            schema: [['payload', 'string']],
        };
        const generated = generateExternalTable(metadata, {
            targetPlatform: 'azure_sql_db',
        });
        assert.match(generated, /CREATE EXTERNAL TABLE \[/);
        assert.match(generated, /\[payload\]\s+NVARCHAR\(4000\)/);
        assert.match(generated, /bounded for external table/i);
        assert.doesNotMatch(generated, /NOT AVAILABLE on Azure SQL Database/);

        const overridden = generateExternalTable({
            ...metadata,
            sql_type_overrides: { payload: 'NVARCHAR(4000)' },
        }, {
            targetPlatform: 'azure_sql_db',
        });
        assert.match(overridden, /CREATE EXTERNAL TABLE \[/);
        assert.match(overridden, /\[payload\]\s+NVARCHAR\(4000\)/);
    });

    it('bounds complete Delta schemas without labeling Azure SQL unavailable', () => {
        const sql = generateExternalTable({
            ...parquetMetadata(),
            file_type: 'delta',
            schema: [['payload', 'string']],
        }, {
            targetPlatform: 'azure_sql_db',
        });
        assert.match(sql, /CREATE EXTERNAL TABLE \[/);
        assert.match(sql, /\[payload\]\s+NVARCHAR\(4000\)/);
        assert.doesNotMatch(sql, /NOT AVAILABLE on Azure SQL Database/);
    });

    it('does not truncate a known Parquet string wider than NVARCHAR(4000)', () => {
        const sql = generateExternalTable({
            ...parquetMetadata(),
            schema: [['payload', 'string']],
            max_string_lengths: { payload: 5001 },
        }, {
            targetPlatform: 'azure_sql_db',
        });
        assert.match(sql, /BOUNDED SQL TYPE OVERRIDE REQUIRED/);
        assert.doesNotMatch(sql, /CREATE EXTERNAL TABLE \[/);
        assert.doesNotMatch(sql, /NOT AVAILABLE on Azure SQL Database/);
    });

    it('handles negative decimal scale without emitting invalid SQL', () => {
        const sql = columnsFor([['c', 'decimal128(10, -2)']]);
        assert.ok(/\[c\]\s+DECIMAL\(/i.test(sql), sql);
        assert.ok(!/DECIMAL\(\s*-/.test(sql), sql);
        assert.ok(!/,\s*-\d/.test(sql.split('\n').find((l) => l.includes('[c]')) ?? ''));
    });

    it('maps timezone-aware timestamps to DATETIMEOFFSET', () => {
        const sql = columnsFor([['c', 'timestamp[us, tz=UTC]']]);
        assert.ok(/\[c\]\s+DATETIMEOFFSET/i.test(sql), sql);
    });

    it('maps naive timestamps to DATETIME2', () => {
        const sql = columnsFor([['c', 'timestamp[us]']]);
        assert.ok(/\[c\]\s+DATETIME2/i.test(sql), sql);
    });

    it('does not silently coerce nested types to a scalar', () => {
        for (const nested of ['list<item: int32>', 'struct<a: int32>', 'map<string, int32>']) {
            const sql = columnsFor([['c', nested]]);
            assert.ok(
                /NVARCHAR\(MAX\)/i.test(sql),
                `${nested} should surface as NVARCHAR(MAX): ${sql}`,
            );
            assert.ok(
                !/\[c\]\s+(INT|BIGINT|FLOAT)\b/i.test(sql),
                `${nested} must not be flattened to a scalar: ${sql}`,
            );
        }
    });
});

describe('target-table column limit', () => {
    assert.strictEqual(TARGET_TABLE_MAX_COLUMNS, 1024);

    for (const targetPlatform of PLATFORMS) {
        it(`preserves the 1,024/1,025 boundary on ${targetPlatform}`, () => {
            const atLimit = ndjsonMetadata(TARGET_TABLE_MAX_COLUMNS);
            const atLimitStatements = generateAllStatements(atLimit, { targetPlatform });
            assert.match(atLimitStatements.create_table, /CREATE TABLE \[/);
            assert.match(atLimitStatements.create_table, /\[field_1023\]/);
            assert.match(atLimitStatements.openrowset, /\[field_1023\]/);
            assert.match(atLimitStatements.openrowset, /ROWTERMINATOR\s*=\s*'0x0a'/);
            assert.match(atLimitStatements.openrowset, /CODEPAGE\s*=\s*'65001'/);
            if (targetPlatform === 'fabric_sql_db') {
                assert.match(atLimitStatements.bulk_insert, /\[field_1023\]/);
                assert.match(
                    atLimitStatements.bulk_insert,
                    /ROWTERMINATOR\s*=\s*'0x0a'/,
                );
            }

            const atLimitDocument = generateCompleteDdl(atLimit, { targetPlatform });
            assert.match(atLimitDocument, /CREATE TABLE \[/);
            assert.match(atLimitDocument, /\[field_1023\]/);

            const overLimit = ndjsonMetadata(TARGET_TABLE_MAX_COLUMNS + 1);
            const statements = generateAllStatements(overLimit, { targetPlatform });
            for (const key of [
                'create_table',
                'bulk_insert',
                'copy_into',
                'create_external_table',
                'json_functions',
                'for_json',
                'best_practices',
            ] as const) {
                const statement = statements[key];
                assert.match(statement, /1,025 detected columns/);
                assert.match(statement, /1,024-column target-table limit/);
                assert.match(statement, /No analyzed columns were dropped/);
                assert.strictEqual(executableSql(statement), '');
            }
            assert.match(statements.openrowset, /OPENROWSET RAW-JSON ACCESS/);
            assert.match(statements.openrowset, /raw JSON in/);
            assert.doesNotMatch(statements.openrowset, /\[field_\d+\]/);
            assert.match(statements.openrowset, /ROWTERMINATOR\s*=\s*'0x0a'/);
            assert.match(statements.openrowset, /CODEPAGE\s*=\s*'65001'/);

            const document = generateCompleteDdl(overLimit, { targetPlatform });
            assert.match(document, /COMPLETE SCRIPT/);
            assert.match(document, /raw JSON in/);
            assert.strictEqual(executableSql(document), '');
        });
    }

    it('keeps wide schemaless Parquet reads available', () => {
        const metadata: GeneratorMetadata = {
            ...parquetMetadata(),
            schema: Array.from(
                { length: TARGET_TABLE_MAX_COLUMNS + 1 },
                (_, index): [string, string] => [`field_${index}`, 'int32'],
            ),
            column_count: TARGET_TABLE_MAX_COLUMNS + 1,
        };
        const statements = generateAllStatements(metadata, {
            targetPlatform: 'sql_server_2022',
            storageUrl: STORAGE_URLS.azure_blob,
        });
        assert.match(statements.openrowset, /FORMAT = 'PARQUET'/);
        assert.doesNotMatch(statements.openrowset, /target-table limit/);
        assert.match(statements.create_table, /1,024-column target-table limit/);
    });

    it('preserves exact JSON keys and code pages in Fabric typed loads', () => {
        const metadata: GeneratorMetadata = {
            ...ndjsonMetadata(1),
            schema: [['first name', 'int32']],
            codepage: '1200',
            encoding: 'utf-16-le',
        };
        const sql = generateBulkInsert(metadata, {
            targetPlatform: 'fabric_sql_db',
        });
        assert.match(sql, /INSERT INTO .*\(\[first name\]\)/);
        assert.match(sql, /SELECT \[j\]\.\[first name\]/);
        assert.match(sql, /WITH \(\s*\[first name\]\s+INT/);
        assert.match(sql, /CODEPAGE\s*=\s*'1200'/);
        assert.doesNotMatch(sql, /\[first_name\]/);

        const collision = generateBulkInsert({
            ...metadata,
            schema: [['json_doc', 'str']],
        }, {
            targetPlatform: 'fabric_sql_db',
        });
        assert.match(collision, /SELECT \[j\]\.\[json_doc\]/);
    });

    it('does not emit remote NDJSON framing for SQL Server 2019', () => {
        const sql = generateJsonFunctions(ndjsonMetadata(1), {
            targetPlatform: 'sql_server_2019',
            storageUrl: STORAGE_URLS.azure_blob,
        });
        assert.match(sql, /REMOTE NDJSON STAGING REQUIRED/);
        assert.strictEqual(executableSql(sql), '');
    });
});

describe('table name resolution', () => {
    it('derives a table name from the file name when none is supplied', () => {
        assert.strictEqual(resolveTableName(csvMetadata(), null), 'sales');
    });

    it('honours an explicit table name, cleaned into a legal identifier', () => {
        assert.strictEqual(resolveTableName(csvMetadata(), 'Custom Name'), 'Custom_Name');
        assert.strictEqual(resolveTableName(csvMetadata(), 'Orders'), 'Orders');
    });

    it('falls back for a file name that cleans away entirely', () => {
        const name = resolveTableName(
            { ...csvMetadata(), file_name: '###.csv', file_path: '###.csv' },
            null,
        );
        assert.ok(name.length > 0, 'a usable table name must always be produced');
    });
});

describe('external storage and format safety', () => {
    it('uses HTTPS only for the separate bulk source and ABS for Blob virtualization', () => {
        const storageUrl =
            'abs://raw@publicbronzelake.blob.core.windows.net/folder/sales.csv';
        const csvSetup = generateCredentialSetup({
            metadata: csvMetadata(),
            targetPlatform: 'azure_sql_db',
            storageUrl,
        });
        assert.match(
            csvSetup,
            /LOCATION = 'abs:\/\/raw@publicbronzelake\.blob\.core\.windows\.net'/,
        );
        assert.match(csvSetup, /TYPE = BLOB_STORAGE/);
        assert.match(
            csvSetup,
            /LOCATION = 'https:\/\/publicbronzelake\.blob\.core\.windows\.net\/raw'/,
        );

        const parquetSetup = generateCredentialSetup({
            metadata: parquetMetadata(),
            targetPlatform: 'azure_sql_db',
            storageUrl: storageUrl.replace('sales.csv', 'sales.parquet'),
        });
        assert.match(
            parquetSetup,
            /LOCATION = 'abs:\/\/raw@publicbronzelake\.blob\.core\.windows\.net'/,
        );
        assert.doesNotMatch(parquetSetup, /TYPE = BLOB_STORAGE|LOCATION = 'https:\/\//);

        const bulkSetup = generateCredentialSetup({
            targetPlatform: 'azure_sql_db',
            storageUrl,
            storageGoal: 'bulk_insert',
        });
        assert.doesNotMatch(bulkSetup, /LOCATION = 'abs:\/\//);
        assert.match(bulkSetup, /TYPE = BLOB_STORAGE/);
        assert.match(
            bulkSetup,
            /LOCATION = 'https:\/\/publicbronzelake\.blob\.core\.windows\.net\/raw'/,
        );
    });

    it('converts a short AWS S3 URL to a SQL Server endpoint', () => {
        const sql = generateCredentialSetup({
            metadata: csvMetadata(),
            targetPlatform: 'sql_server_2025',
            dataSource: 'LakeDS',
            storageUrl: 's3://audit-bucket/landing/orders.csv',
        });
        assert.match(sql, /LOCATION = 's3:\/\/s3\.amazonaws\.com\/audit-bucket'/);
    });

    it('does not emit external objects that would decode CP932 as UTF-8', () => {
        const metadata: GeneratorMetadata = {
            ...csvMetadata(),
            encoding: 'cp932',
            codepage: '932',
        };
        for (const sql of [
            generateExternalFileFormat(metadata, { targetPlatform: 'sql_server_2025' }),
            generateExternalTable(metadata, { targetPlatform: 'sql_server_2025' }),
        ]) {
            assert.match(sql, /CP932 encoding/i);
            assert.match(sql, /CODEPAGE/);
            assert.strictEqual(executableSql(sql), '');
        }
    });

    it('keeps ASCII input eligible for UTF-8 external formats', () => {
        const sql = generateExternalFileFormat(
            { ...csvMetadata(), encoding: 'ascii', codepage: '65001' },
            { targetPlatform: 'sql_server_2025' },
        );
        assert.match(sql, /ENCODING = 'UTF8'/);
        assert.match(executableSql(sql), /CREATE EXTERNAL FILE FORMAT/);
    });

    it('does not turn ORC DDL-only evidence into an executable external table', () => {
        const sql = generateExternalTable(
            {
                file_type: 'orc',
                file_name: 'data.orc',
                file_path: 'data.orc',
                schema: [['id', 'int64']],
                nullable_columns: [],
            },
            {
                targetPlatform: 'sql_server_2025',
                storageUrl: 'abs://raw@acct.blob.core.windows.net/data.orc',
            },
        );
        assert.match(sql, /data path is not supported/i);
        assert.strictEqual(executableSql(sql), '');
    });
});

describe('multi-file export deduplication', () => {
    it('creates shared prerequisites once across files', () => {
        const first = generateCompleteDdl(csvMetadata(), {
            targetPlatform: 'azure_sql_db',
            dataSource: 'Shared',
            storageUrl: STORAGE_URLS['azure_blob'],
        });
        const second = generateCompleteDdl(
            { ...csvMetadata(), file_name: 'other.csv', file_path: 'C:/data/other.csv' },
            {
                targetPlatform: 'azure_sql_db',
                dataSource: 'Shared',
                storageUrl:
                    'https://acct.blob.core.windows.net/container/folder/other.csv',
            },
        );

        const seen = new Set<string>();
        const combined = [
            deduplicateSharedPrerequisites(first, seen),
            deduplicateSharedPrerequisites(second, seen),
        ].join('\n\n');

        // Every shared object must be created exactly once *by name*. The
        // bulk data source is a distinct object from the virtualization one,
        // so both legitimately appear — but neither may appear twice.
        const counts = new Map<string, number>();
        const objectPattern =
            /CREATE\s+(MASTER\s+KEY|DATABASE\s+SCOPED\s+CREDENTIAL\s+\[[^\]]*\]|EXTERNAL\s+DATA\s+SOURCE\s+\[[^\]]*\]|EXTERNAL\s+FILE\s+FORMAT\s+\[[^\]]*\])/gi;
        for (const match of combined.matchAll(objectPattern)) {
            const key = match[1].replace(/\s+/g, ' ').toUpperCase();
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        assert.ok(counts.size > 0, `no shared objects found in:\n${combined}`);
        for (const [key, count] of counts) {
            assert.strictEqual(count, 1, `${key} was created ${count} times after dedup`);
        }

        // Both tables must still be created.
        assert.ok(/CREATE\s+TABLE\s+\[dbo\]\.\[sales\]/i.test(combined), combined);
        assert.ok(/CREATE\s+TABLE\s+\[dbo\]\.\[other\]/i.test(combined), combined);
    });

    it('keeps per-file objects even when they share a prefix', () => {
        const seen = new Set<string>();
        const scripts = ['a.csv', 'b.csv'].map((name) =>
            deduplicateSharedPrerequisites(
                generateCompleteDdl(
                    { ...csvMetadata(), file_name: name, file_path: `C:/data/${name}` },
                    { targetPlatform: 'sql_server_2022', dataSource: 'Shared' },
                ),
                seen,
            ),
        );
        const combined = scripts.join('\n\n');
        assert.ok(/\[dbo\]\.\[a\]/i.test(combined), combined);
        assert.ok(/\[dbo\]\.\[b\]/i.test(combined), combined);
    });

    it('keeps distinct shared objects whose names contain escaped brackets', () => {
        const seen = new Set<string>();
        const first = deduplicateSharedPrerequisites(
            "CREATE EXTERNAL DATA SOURCE [Lake]]One] WITH (LOCATION = 'abs://one@example.blob.core.windows.net');",
            seen,
        );
        const second = deduplicateSharedPrerequisites(
            "CREATE EXTERNAL DATA SOURCE [Lake]]Two] WITH (LOCATION = 'abs://two@example.blob.core.windows.net');",
            seen,
        );
        assert.ok(first.includes('CREATE EXTERNAL DATA SOURCE [Lake]]One]'), first);
        assert.ok(second.includes('CREATE EXTERNAL DATA SOURCE [Lake]]Two]'), second);
        assert.ok(!second.includes('Skipped:'), second);
    });
});

describe('complete document assembly', () => {
    it('separates batches with GO and ends with a newline', () => {
        const ddl = generateCompleteDdl(csvMetadata(), {
            targetPlatform: 'azure_sql_db',
            storageUrl: STORAGE_URLS['azure_blob'],
        });
        assert.ok(ddl.endsWith('\n'), 'document must end with a newline');
        assert.ok(/\nGO\n/.test(ddl), 'document must contain GO batch separators');
        assert.ok(!/\nGO\s*\nGO\b/.test(ddl), 'document must not contain doubled GO');
    });

    it('keeps JSON guidance in OPENROWSET and out of complete exports', () => {
        const jsonTabs = generateAllStatements(jsonMetadata(), {
            targetPlatform: 'azure_sql_db',
        });
        const csvTabs = generateAllStatements(csvMetadata(), {
            targetPlatform: 'azure_sql_db',
        });
        assert.ok(
            /OPENJSON/i.test(jsonTabs.json_functions),
            'JSON source must produce OPENJSON helpers',
        );
        assert.ok(
            !/^\s*OPENJSON/im.test(
                csvTabs.json_functions
                    .split('\n')
                    .filter((line) => !line.trim().startsWith('--'))
                    .join('\n'),
            ),
            `CSV source must not produce runnable OPENJSON helpers:\n${csvTabs.json_functions}`,
        );

        const jsonDdl = generateCompleteDdl(jsonMetadata(), {
            targetPlatform: 'azure_sql_db',
        });
        const csvDdl = generateCompleteDdl(csvMetadata(), {
            targetPlatform: 'azure_sql_db',
        });
        assert.ok(jsonDdl.length > 0 && csvDdl.length > 0);
        assert.ok(
            /OPENJSON/i.test(jsonTabs.openrowset),
            'JSON OPENROWSET must include OPENJSON guidance',
        );
        assert.ok(
            !jsonDdl.includes(jsonTabs.json_functions.trim()),
            'complete exports must omit the standalone JSON section',
        );
        assert.ok(
            !csvDdl.includes(csvTabs.best_practices.trim()),
            'complete exports must omit the standalone best-practices section',
        );
        assert.ok(
            !csvDdl.includes(csvTabs.copy_into.trim()),
            'complete exports must omit COPY INTO',
        );
    });

    it('produces a document for every platform', () => {
        for (const platform of PLATFORMS as readonly TargetPlatform[]) {
            const ddl = generateCompleteDdl(parquetMetadata(), {
                targetPlatform: platform,
                storageUrl: STORAGE_URLS['adls'],
            });
            assert.ok(ddl.trim().length > 0, `${platform} produced an empty document`);
        }
    });
});

describe('storage authentication and object naming', () => {
    const csvMeta = (): GeneratorMetadata => csvMetadata();

    it('defaults to managed identity and emits no master key', () => {
        // Live evidence (Azure SQL Database): creating a database scoped
        // credential with IDENTITY = 'MANAGED IDENTITY' left the database
        // master key count at 0 before, during and after. No secret and no
        // master key password have to exist for private storage access.
        const setup = generateCredentialSetup({
            dataSource: 'TestDS',
            metadata: csvMeta(),
            targetPlatform: 'azure_sql_db',
        });
        assert.match(setup, /IDENTITY = 'MANAGED IDENTITY'/);
        assert.ok(!setup.includes('CREATE MASTER KEY'));
        assert.ok(!setup.includes('SECRET'));
    });

    it('restores the master key when a SAS token is requested', () => {
        const setup = generateCredentialSetup({
            dataSource: 'TestDS',
            metadata: csvMeta(),
            targetPlatform: 'azure_sql_db',
            authMethod: 'sas',
        });
        assert.match(setup, /IDENTITY = 'SHARED ACCESS SIGNATURE'/);
        assert.match(setup, /CREATE MASTER KEY/);
    });

    it('uses USER IDENTITY with an ABFSS OneLake source on Fabric SQL Database', () => {
        const setup = generateCredentialSetup({
            dataSource: 'FabricLake',
            metadata: csvMeta(),
            targetPlatform: 'fabric_sql_db',
            storageUrl:
                'abfss://workspace@onelake.dfs.fabric.microsoft.com/lakehouse.Lakehouse/Files/data.csv',
            authMethod: 'user_identity',
        });
        assert.match(setup, /IDENTITY = 'USER IDENTITY'/);
        assert.match(setup, /LOCATION = 'abfss:/i);
        assert.match(setup, /CREDENTIAL = \[cred_FabricLake\]/);
        assert.ok(!setup.includes('CREATE MASTER KEY'));
        assert.ok(!setup.includes('SECRET'));
    });

    it('uses S3 ACCESS KEY placeholders on SQL Server 2022', () => {
        const setup = generateCredentialSetup({
            dataSource: 'S3Lake',
            metadata: csvMeta(),
            targetPlatform: 'sql_server_2022',
            storageUrl: 's3://s3.amazonaws.com/bucket/data.csv',
            authMethod: 'sas',
        });
        assert.match(setup, /IDENTITY = 'S3 ACCESS KEY'/);
        assert.match(setup, /SECRET\s+= '<access_key_id>:<secret_access_key>'/);
        assert.match(setup, /CREATE MASTER KEY/);
    });

    it('threads a selected S3 placeholder through every SQL Server statement', () => {
        const statements = generateAllStatements(csvMeta(), {
            dataSource: 'S3Lake',
            targetPlatform: 'sql_server_2022',
            dataSourceType: 's3',
            authMethod: 's3_access_key',
        });
        assert.match(
            statements.credential_setup,
            /LOCATION = 's3:\/\/<s3_endpoint>'/,
        );
        assert.match(
            statements.openrowset,
            /Data source location: s3:\/\/<s3_endpoint>/,
        );
        assert.match(statements.bulk_insert, /cannot read S3-compatible object storage/);
    });

    it('rejects OneLake on Azure SQL Database instead of remapping it', () => {
        const setup = generateCredentialSetup({
            dataSource: 'OneLake',
            metadata: csvMeta(),
            targetPlatform: 'azure_sql_db',
            storageUrl:
                'abfss://workspace@onelake.dfs.fabric.microsoft.com/lakehouse.Lakehouse/Files/data.csv',
        });
        assert.match(setup, /NOT AVAILABLE on Azure SQL Database/);
        assert.match(setup, /supplied location was not replaced/);
        assert.ok(!/^\s*CREATE EXTERNAL DATA SOURCE/im.test(setup));
    });

    it('uses a storage account key for SQL Server 2019 WASBS', () => {
        const placeholder = generateCredentialSetup({
            dataSource: 'LegacyBlob',
            metadata: csvMeta(),
            targetPlatform: 'sql_server_2019',
        });
        assert.match(placeholder, /SECRET\s+= '<storage_account_key>'/);
        assert.ok(!placeholder.includes('SHARED ACCESS SIGNATURE'));

        const setup = generateCredentialSetup({
            dataSource: 'LegacyBlob',
            metadata: csvMeta(),
            targetPlatform: 'sql_server_2019',
            storageUrl: STORAGE_URLS['azure_blob'],
            authMethod: 'sas',
        });
        assert.match(setup, /LOCATION = 'wasbs:/i);
        assert.match(setup, /Database scoped credential: storage account key/i);
        assert.match(setup, /SECRET\s+= '<storage_account_key>'/);
        assert.match(
            setup,
            /CREATE DATABASE SCOPED CREDENTIAL \[cred_LegacyBlob_Bulk\][\s\S]*IDENTITY = 'SHARED ACCESS SIGNATURE'/,
        );
    });

    it('canonicalizes workspace-private OneLake without dropping the item', () => {
        const workspace = 'abcdef0123456789abcdef0123456789';
        const host = `${workspace}.zab.dfs.fabric.microsoft.com`;
        const setup = generateCredentialSetup({
            dataSource: 'PrivateLake',
            metadata: csvMeta(),
            targetPlatform: 'fabric_sql_db',
            storageUrl:
                `https://${host}/lakehouse.Lakehouse/Files/data.csv`,
        });
        assert.ok(
            setup.includes(
                `LOCATION = 'abfss://${workspace}@${host}/lakehouse.Lakehouse/Files'`,
            ),
            setup,
        );
    });

    it('rejects malformed and unsupported authority URLs', () => {
        for (const storageUrl of [
            's3a://s3.amazonaws.com/bucket/data.csv',
            's3n://s3.amazonaws.com/bucket/data.csv',
            's3://s3.amazonaws.com',
            'hdfs://namenode/data/file.csv',
            'hdfs:/namenode/data/file.csv',
            's3a:/s3.amazonaws.com/bucket/data.csv',
            'hdfs://workspace@onelake.dfs.fabric.microsoft.com/lakehouse.Lakehouse/Files/data.csv',
            'https://user:password@acct.blob.core.windows.net/raw/data.csv',
            's3://user:password@s3.amazonaws.com/bucket/data.csv',
        ]) {
            const statements = generateAllStatements(csvMeta(), {
                targetPlatform: 'sql_server_2022',
                storageUrl,
            });
            assert.match(statements.credential_setup, /NOT AVAILABLE/);
            assert.strictEqual(executableSql(statements.credential_setup), '');
            assert.strictEqual(executableSql(statements.openrowset), '');
        }
    });

    it('does not substitute Azure placeholders for S3 on Azure SQL', () => {
        const statements = generateAllStatements(csvMeta(), {
            targetPlatform: 'azure_sql_db',
            storageUrl: 's3://s3.amazonaws.com/bucket/data.csv',
        });
        for (const key of [
            'bulk_insert',
            'openrowset',
            'create_external_table',
            'credential_setup',
        ] as const) {
            assert.match(statements[key], /NOT AVAILABLE on Azure SQL Database/);
            assert.ok(!/^\s*(CREATE EXTERNAL|BULK INSERT|FROM OPENROWSET)/im.test(statements[key]));
        }
    });

    it('gates managed identity to SQL Server 2025 and explains the Arc requirement', () => {
        const setup2022 = generateCredentialSetup({
            metadata: csvMeta(),
            targetPlatform: 'sql_server_2022',
            authMethod: 'managed_identity',
        });
        assert.match(setup2022, /IDENTITY = 'SHARED ACCESS SIGNATURE'/);

        const setup2025 = generateCredentialSetup({
            metadata: csvMeta(),
            targetPlatform: 'sql_server_2025',
            authMethod: 'managed_identity',
        });
        assert.match(setup2025, /IDENTITY = 'MANAGED IDENTITY'/);
        assert.match(setup2025, /Azure Arc-enabled/);
        assert.match(setup2025, /user-assigned identity/);
    });

    it('never points JSON users at the removed JSON Functions tab', () => {
        const statements = generateAllStatements(
            {
                ...csvMeta(),
                file_type: 'json',
                file_name: 'data.json',
                file_path: 'data.json',
                json_format: 'array',
            },
            { targetPlatform: 'sql_server_2022' },
        );
        assert.ok(!Object.values(statements).join('\n').includes('JSON Functions tab'));
        assert.match(statements.openrowset, /OPENJSON/);
    });

    it('creates no credential at all for a public container', () => {
        const setup = generateCredentialSetup({
            dataSource: 'TestDS',
            metadata: csvMeta(),
            targetPlatform: 'azure_sql_db',
            authMethod: 'public',
        });
        assert.ok(!setup.includes('CREATE DATABASE SCOPED CREDENTIAL'));
        assert.ok(!setup.includes('CREATE MASTER KEY'));
        assert.ok(!setup.includes('SECRET'));
        assert.ok(!setup.includes('CREDENTIAL = ['));
        assert.match(setup, /CREATE EXTERNAL DATA SOURCE \[TestDS\]/);
    });

    it('warns about credential-free ADLS pass-through only on Azure SQL Database', () => {
        const adls = 'adls://datasets@projectdataset.dfs.core.windows.net/countries.parquet';
        const options = {
            metadata: parquetMetadata(),
            targetPlatform: 'azure_sql_db',
            authMethod: 'public',
            storageUrl: adls,
        } as const;
        for (const storageUrl of [
            adls,
            'https://projectdataset.dfs.core.windows.net/datasets/countries.parquet',
        ]) {
            const sql = generateCredentialSetup({ ...options, storageUrl });
            assert.match(sql, /2026-12-27; under investigation/);
            assert.match(sql, /adls:\/\/ reads are then not anonymous here/);
            assert.match(sql, /pass-through; reads can fail with error 4860/);
            assert.match(sql, /public abs:\/\/ Blob endpoint.*Storage Blob Data Reader/);
            assert.equal(executableSql(sql), [
                'CREATE EXTERNAL DATA SOURCE [MyDataSource]',
                'WITH (',
                "    LOCATION = 'adls://datasets@projectdataset.dfs.core.windows.net'",
                ');',
                'GO',
            ].join('\n'));
        }
        for (const sql of [
            generateCredentialSetup({ ...options, authMethod: 'managed_identity' }),
            generateCredentialSetup({ ...options, targetPlatform: 'azure_sql_mi' }),
            generateCredentialSetup({ ...options, targetPlatform: 'sql_server_2025' }),
            generateCredentialSetup({ ...options, storageUrl: STORAGE_URLS.azure_blob }),
        ]) {
            assert.doesNotMatch(sql, /error 4860/);
        }
    });

    it('propagates every object name override', () => {
        // Without overrides a file called orders.csv generates dbo.orders,
        // which collides with a real table in any TPC-H style database.
        const statements = generateAllStatements(
            { ...csvMeta(), file_name: 'orders.csv', file_path: 'C:/data/orders.csv' },
            {
                tableName: 'sqlfdt_cert_abc_tbl',
                schemaName: 'sqlfdt_cert_abc',
                dataSource: 'sqlfdt_cert_abc_ds',
                formatName: 'sqlfdt_cert_abc_fmt',
                externalTableName: 'sqlfdt_cert_abc_ext',
                credentialName: 'sqlfdt_cert_abc_cred',
                targetPlatform: 'azure_sql_db',
                storageUrl: 'https://acct.blob.core.windows.net/raw/orders.csv',
            },
        );
        const code = Object.values(statements)
            .join('\n')
            .split('\n')
            .filter((line) => !line.trim().startsWith('--'))
            .join('\n');

        assert.ok(!code.includes('ff_csv_format'), 'derived format name leaked');
        assert.ok(!code.includes('ext_orders'), 'derived external table leaked');
        assert.ok(
            !code.includes('cred_sqlfdt_cert_abc_ds'),
            'derived credential name leaked',
        );
        assert.ok(!code.includes('[dbo]'), 'dbo leaked into generated code');
        assert.match(statements.external_file_format, /sqlfdt_cert_abc_fmt/);
        assert.match(statements.create_external_table, /sqlfdt_cert_abc_ext/);
        assert.match(statements.credential_setup, /sqlfdt_cert_abc_cred/);
    });

    it('keeps the complete script free of dbo when a schema is given', () => {
        const script = generateCompleteDdl(
            { ...csvMeta(), file_name: 'orders.csv', file_path: 'C:/data/orders.csv' },
            {
                tableName: 'orders_import',
                schemaName: 'staging',
                targetPlatform: 'azure_sql_db',
                storageUrl: 'https://acct.blob.core.windows.net/raw/orders.csv',
            },
        );
        const code = script
            .split('\n')
            .filter((line) => !line.trim().startsWith('--'))
            .join('\n');
        assert.ok(!code.includes('[dbo]'));
        assert.match(code, /\[staging\]/);
    });
});

// -- absent metadata ----------------------------------------------------------

/**
 * Keys the generator actually reads and treats as text. The detector seeds all
 * of them empty and only fills them in when the per-format analyser succeeds,
 * so any of them can arrive `null` on a real analysis.
 *
 * The schema is supplied for a reason: with no columns every platform produces
 * the same degenerate single-`NVARCHAR(MAX)` script, and the matrix would then
 * exercise one trivial path instead of the typed column definitions where the
 * remaining optional fields are read.
 */
const OPTIONAL_TEXT_FIELDS = [
    'file_name', 'file_type', 'encoding', 'delimiter', 'has_header',
    'file_size', 'row_count', 'compression', 'json_format', 'schema',
    'codepage', 'file_path',
] as const;

function completeMetadata(): Record<string, unknown> {
    return {
        file_path: 'C:/data/sample.csv',
        file_name: 'sample.csv',
        file_type: 'csv',
        encoding: 'utf-8',
        codepage: '65001',
        delimiter: ',',
        has_header: true,
        file_size: 1024,
        row_count: 10,
        compression: null,
        schema: [
            ['id', 'int64'],
            ['name', 'object'],
            ['amount', 'float64'],
        ],
        nullable_columns: ['name'],
    };
}

describe('absent metadata', () => {
    for (const field of OPTIONAL_TEXT_FIELDS) {
        for (const mode of ['null', 'absent', 'empty'] as const) {
            it(`generates a whole script with ${field} ${mode}`, () => {
                const meta = completeMetadata();
                if (mode === 'null') {
                    meta[field] = null;
                } else if (mode === 'empty') {
                    meta[field] = '';
                } else {
                    delete meta[field];
                }
                for (const targetPlatform of PLATFORMS) {
                    const metadata = meta as unknown as GeneratorMetadata;
                    const statements = generateAllStatements(metadata, { targetPlatform });
                    assert.ok(statements.create_table);
                    assert.ok(generateCompleteDdl(metadata, { targetPlatform }));
                    assert.ok(generateBestPractices(metadata, { targetPlatform }));
                }
            });
        }
    }

    // The Python generator crashed here during the live certification plan:
    // `metadata.get('delimiter', ',')` returns None for a key that is present
    // and None, and that None reached an iteration.
    for (const value of [null, '', ','] as const) {
        it(`treats delimiter ${JSON.stringify(value)} as a comma`, () => {
            const meta = completeMetadata();
            meta.delimiter = value;
            const metadata = meta as unknown as GeneratorMetadata;

            const detected = generateBestPractices(metadata)
                .split('\n')
                .filter((line) => line.includes('Detected:'));
            assert.ok(detected.length > 0);
            for (const line of detected) {
                assert.ok(!line.includes('null'), line);
            }
            assert.ok(detected.some((line) => line.includes('comma-delimited')));

            const scripts = [
                generateCompleteDdl(metadata),
                Object.values(generateAllStatements(metadata)).join('\n'),
            ];
            for (const script of scripts) {
                assert.ok(script.includes("FIELDTERMINATOR = ','"));
            }
        });
    }
});

// ---------------------------------------------------------------------------
// Rerun safety
// ---------------------------------------------------------------------------

const CREATE_LINE =
    /^[ \t]*CREATE\s+(?:EXTERNAL\s+DATA\s+SOURCE|EXTERNAL\s+FILE\s+FORMAT|DATABASE\s+SCOPED\s+CREDENTIAL|EXTERNAL\s+TABLE|TABLE)\b/i;

/** Every CREATE in *document* that nothing checked for first. */
function unguardedCreates(document: string): string[] {
    const lines = document.split('\n');
    const offenders: string[] = [];
    for (let index = 0; index < lines.length; index += 1) {
        if (!CREATE_LINE.test(lines[index])) {
            continue;
        }
        const preceding = lines
            .slice(Math.max(0, index - 3), index)
            .map((line) => line.trim().toUpperCase())
            .filter((line) => line.length > 0);
        if (
            !preceding.some(
                (line) => line.startsWith('IF NOT EXISTS') || line.startsWith('IF OBJECT_ID'),
            )
        ) {
            offenders.push(lines[index].trim());
        }
    }
    return offenders;
}

function completeDocument(
    metadata: GeneratorMetadata = csvMetadata(),
    options: Record<string, unknown> = {},
): string {
    return generateCompleteDdl(metadata, {
        tableName: 'cert_iris',
        schemaName: 'cert_schema',
        dataSource: 'cert_src',
        targetPlatform: 'sql_server_2025',
        storageUrl: 'abs://datasets@example.blob.core.windows.net',
        ...options,
    });
}

describe('the complete document survives being run twice', () => {
    it('guards every CREATE', () => {
        assert.deepStrictEqual(unguardedCreates(completeDocument()), []);
    });

    it('guards against the right catalog', () => {
        const document = completeDocument();
        assert.ok(
            document.includes(
                "IF NOT EXISTS (SELECT 1 FROM sys.external_data_sources WHERE name = N'cert_src')",
            ),
            'external data source guard missing',
        );
        assert.ok(
            document.includes("IF OBJECT_ID(N'[cert_schema].[cert_iris]', N'U') IS NULL"),
            'table guard missing',
        );
    });

    it('looks the catalog name up unbracketed', () => {
        // sys.external_data_sources.name holds cert_src, not [cert_src]. A guard
        // comparing the bracketed form never matches, so the CREATE runs every
        // time - which is the bug the guard exists to prevent.
        assert.ok(!completeDocument().includes("WHERE name = N'[cert_src]'"));
    });

    it('empties the load target before loading it', () => {
        const document = completeDocument();
        const truncate = document.indexOf('TRUNCATE TABLE [cert_schema].[cert_iris];');
        const load = document.indexOf('BULK INSERT [cert_schema].[cert_iris]');
        assert.ok(truncate >= 0 && load >= 0, 'expected a truncate and a load');
        assert.ok(truncate < load, 'the truncate must come first');
    });

    it('guards the truncate, because the table may genuinely be absent', () => {
        assert.ok(
            completeDocument().includes(
                "IF OBJECT_ID(N'[cert_schema].[cert_iris]', N'U') IS NOT NULL",
            ),
        );
    });

    it('does not count a commented-out load as a load', () => {
        const document = completeDocument();
        assert.ok(document.indexOf('TRUNCATE TABLE') > document.indexOf('QUICK LOAD'));
    });

    it('adds no truncate to a document that loads nothing', () => {
        assert.ok(!completeDocument(parquetMetadata()).includes('TRUNCATE TABLE'));
    });

    it('does not mistake a semicolon inside a literal for the end of a statement', () => {
        const document = completeDocument({ ...csvMetadata(), delimiter: ';' });
        assert.ok(document.includes("FIELD_TERMINATOR = ';'"));
        const body = document.slice(document.indexOf('CREATE EXTERNAL FILE FORMAT'));
        assert.ok(
            !body.slice(0, body.indexOf(');')).includes('END'),
            'END landed inside the statement',
        );
        assert.deepStrictEqual(unguardedCreates(document), []);
    });

    it('balances every BEGIN with an END', () => {
        for (const delimiter of [',', ';', '|', '\t']) {
            const document = completeDocument({ ...csvMetadata(), delimiter });
            const begins = (document.match(/^\s*BEGIN\s*$/gm) || []).length;
            const ends = (document.match(/^\s*END\s*$/gm) || []).length;
            assert.strictEqual(begins, ends, `unbalanced for delimiter ${delimiter}`);
            assert.ok(begins > 0);
        }
    });

    it('leaves no bare CREATE on any platform', () => {
        for (const platform of PLATFORMS as readonly TargetPlatform[]) {
            assert.deepStrictEqual(
                unguardedCreates(completeDocument(csvMetadata(), { targetPlatform: platform })),
                [],
                `${platform} left a bare CREATE`,
            );
        }
    });
});

describe('individual statement tabs stay bare', () => {
    it('gives the CREATE TABLE tab no guard', () => {
        const statements = generateAllStatements(csvMetadata(), {
            tableName: 'cert_iris',
            schemaName: 'cert_schema',
            targetPlatform: 'sql_server_2025',
        });
        assert.ok(statements.create_table.includes('CREATE TABLE'));
        assert.ok(!statements.create_table.includes('IF OBJECT_ID'));
    });

    it('gives the prerequisite setup tab no guard', () => {
        const statements = generateAllStatements(csvMetadata(), {
            dataSource: 'cert_src',
            targetPlatform: 'sql_server_2025',
            storageUrl: 'abs://datasets@example.blob.core.windows.net',
        });
        assert.ok(statements.credential_setup.includes('CREATE EXTERNAL DATA SOURCE'));
        assert.ok(!statements.credential_setup.includes('sys.external_data_sources'));
    });
});

describe('review round 1 regressions', () => {
    const BLOB_URL = 'https://acct.blob.core.windows.net/container/folder/orders.json';

    function jsonDocMetadata(
        jsonFormat: 'array' | 'object' | 'ndjson',
    ): GeneratorMetadata {
        const name = jsonFormat === 'ndjson' ? 'orders.ndjson' : 'orders.json';
        return {
            file_path: `C:/data/${name}`,
            file_name: name,
            file_type: 'json',
            file_size: 2048,
            encoding: 'utf-8',
            json_format: jsonFormat,
            json_nesting: { customer: 'object' },
            schema: [
                ['order_id', 'int64'],
                ['customer', 'object'],
            ],
        };
    }

    function bracketedIdentifiers(sql: string): string[] {
        return [...sql.matchAll(/\[((?:[^\]]|\]\])*)\]/g)].map((match) =>
            match[1].replace(/\]\]/g, ']'),
        );
    }

    it('previews JSON_MODIFY without mutating the document the INSERT loads', () => {
        const sql = generateJsonFunctions(jsonDocMetadata('array'), {
            targetPlatform: 'azure_sql_db',
            storageUrl: BLOB_URL,
        });
        assert.match(sql, /SELECT JSON_MODIFY\(@json, '\$\.order_id', 'new_value'\) AS modified_json;/);
        assert.doesNotMatch(sql, /^SET @json = JSON_MODIFY/m);
        assert.match(sql, /FROM OPENJSON\(@json\)\nWITH \(/);
    });

    it('loads every remote NDJSON line in the INSERT, not just the demo row', () => {
        const sql = generateJsonFunctions(jsonDocMetadata('ndjson'), {
            targetPlatform: 'azure_sql_db',
            storageUrl: BLOB_URL.replace('orders.json', 'orders.ndjson'),
        });
        assert.match(sql, /DECLARE @ndjson TABLE \(json_doc NVARCHAR\(MAX\) NOT NULL\);/);
        assert.match(sql, /SELECT TOP \(1\) @json = json_doc FROM @ndjson WHERE ISJSON\(json_doc\) = 1;/);
        const insert = sql.slice(sql.indexOf('INSERT INTO [dbo]'));
        assert.match(insert, /FROM @ndjson AS \[src\]\nCROSS APPLY OPENJSON\(\[src\]\.json_doc\)/);
        assert.doesNotMatch(insert, /FROM OPENJSON\(@json\)/);
    });

    it('skips malformed NDJSON lines the analysis skipped instead of failing OPENJSON', () => {
        const ndjsonUrl = BLOB_URL.replace('orders.json', 'orders.ndjson');
        const clean = generateJsonFunctions(jsonDocMetadata('ndjson'), {
            targetPlatform: 'azure_sql_db',
            storageUrl: ndjsonUrl,
        });
        assert.doesNotMatch(clean, /CASE WHEN ISJSON\(/);
        const dirty: GeneratorMetadata = { ...jsonDocMetadata('ndjson'), json_invalid_lines: 2 };
        const guard = /CROSS APPLY OPENJSON\(CASE WHEN ISJSON\(\[src\]\.json_doc\) = 1 THEN \[src\]\.json_doc END\)/;
        const functions = generateJsonFunctions(dirty, {
            targetPlatform: 'azure_sql_db',
            storageUrl: ndjsonUrl,
        });
        assert.match(functions.slice(functions.indexOf('INSERT INTO [dbo]')), guard);
        assert.doesNotMatch(functions, /CROSS APPLY OPENJSON\(\[src\]\.json_doc\)/);
        const openrowset = generateOpenrowset(dirty, {
            targetPlatform: 'azure_sql_db',
            storageUrl: ndjsonUrl,
        });
        assert.match(openrowset, /CROSS APPLY OPENJSON\(CASE WHEN ISJSON\(\[src\]\.doc\) = 1 THEN \[src\]\.doc END\)/);
        const blank = generateOpenrowset({ ...jsonDocMetadata('ndjson'), json_blank_lines: 1 }, {
            targetPlatform: 'azure_sql_db',
            storageUrl: ndjsonUrl,
        });
        assert.match(blank, /CROSS APPLY OPENJSON\(CASE WHEN ISJSON\(\[src\]\.doc\) = 1 THEN \[src\]\.doc END\)/);
        assert.match(functions, /REPLACE\(REPLACE\(\[src\]\.json_doc, CHAR\(13\), N''\), CHAR\(9\), N''\)/);
    });

    it('expands nested values from the root of a single-object document', () => {
        for (const format of ['object', 'ndjson'] as const) {
            const sql = generateJsonFunctions(jsonDocMetadata(format), {
                targetPlatform: 'azure_sql_db',
                storageUrl: BLOB_URL,
            });
            assert.match(sql, /FROM OPENJSON\(@json, '\$\.customer'\) AS child;/, format);
            assert.doesNotMatch(sql, /CROSS APPLY OPENJSON\(parent\.\[value\]/, format);
        }
        const arraySql = generateJsonFunctions(jsonDocMetadata('array'), {
            targetPlatform: 'azure_sql_db',
            storageUrl: BLOB_URL,
        });
        assert.match(arraySql, /CROSS APPLY OPENJSON\(parent\.\[value\], '\$\.customer'\)/);
    });

    it('renders real control-character parser overrides as hex, never a space', () => {
        const metadata: GeneratorMetadata = {
            ...csvMetadata(),
            parser_overrides: { rowTerminator: '\n', quoteCharacter: '\t' },
        };
        const bulk = generateBulkInsert(metadata, { targetPlatform: 'sql_server_2022' });
        assert.match(bulk, /ROWTERMINATOR\s*= '0x0a'/);
        assert.match(bulk, /FIELDQUOTE\s*= '0x09'/);
        assert.doesNotMatch(bulk, /(ROWTERMINATOR|FIELDQUOTE)\s*= ' '/);

        const crlf = generateBulkInsert(
            { ...csvMetadata(), parser_overrides: { rowTerminator: '\r\n' } },
            { targetPlatform: 'sql_server_2022' },
        );
        assert.match(crlf, /ROWTERMINATOR\s*= '\\r\\n'/);

        const format = generateExternalFileFormat(metadata, {
            targetPlatform: 'sql_server_2022',
        });
        assert.match(format, /STRING_DELIMITER = '0x09'/);
    });

    it('keeps derived identifiers within the 128-character limit', () => {
        const longName = 'n'.repeat(128);
        const bulk = generateBulkInsert(csvMetadata(), {
            targetPlatform: 'azure_sql_db',
            storageUrl: STORAGE_URLS.azure_blob,
            dataSource: longName,
        });
        assert.match(bulk, new RegExp(`\\[${'n'.repeat(123)}_Bulk\\]`));
        const fabric = generateBulkInsert(csvMetadata(), {
            targetPlatform: 'fabric_sql_db',
            storageUrl: STORAGE_URLS.onelake,
            tableName: longName,
        });
        assert.match(fabric, /\[stg_n+\]/);
        const practices = generateBestPractices(
            { ...csvMetadata(), schema: [[longName, 'int64']] },
            { targetPlatform: 'azure_sql_db' },
        );
        assert.match(practices, /_nulls\]/);
        for (const sql of [bulk, fabric, practices]) {
            for (const identifier of bracketedIdentifiers(sql)) {
                assert.ok(identifier.length <= 128, `${identifier.length}: ${identifier}`);
            }
        }
    });

    it('applies the same header default to FIRSTROW and FIRST_ROW', () => {
        const metadata: GeneratorMetadata = { ...csvMetadata(), has_header: undefined };
        const bulk = generateBulkInsert(metadata, { targetPlatform: 'sql_server_2022' });
        const format = generateExternalFileFormat(metadata, {
            targetPlatform: 'sql_server_2022',
        });
        assert.match(bulk, /FIRSTROW\s*= 2,/);
        assert.match(format, /FIRST_ROW = 2/);
    });

    it('honours anonymous access for SQL Server 2019 Azure storage', () => {
        for (const storageGoal of [null, 'bulk_insert'] as const) {
            const sql = generateCredentialSetup({
                metadata: csvMetadata(),
                targetPlatform: 'sql_server_2019',
                storageUrl: STORAGE_URLS.azure_blob,
                authMethod: 'public',
                storageGoal,
            });
            assert.match(sql, /CREATE EXTERNAL DATA SOURCE/, String(storageGoal));
            assert.doesNotMatch(
                sql,
                /CREATE MASTER KEY|CREATE DATABASE SCOPED CREDENTIAL/,
                String(storageGoal),
            );
        }
    });

    it('explains the missing Excel file format without a version hint', () => {
        const sql = generateCredentialSetup({
            metadata: { ...csvMetadata(), file_type: 'excel', file_name: 'book.xlsx' },
            targetPlatform: 'sql_server_2025',
            storageUrl: STORAGE_URLS.azure_blob,
            storageGoal: 'create_external_table',
        });
        assert.match(sql, /EXTERNAL DATA SOURCE SETUP \(EXCEL\)/);
        assert.doesNotMatch(sql, /SQL Server 2022 or later is required/);
        assert.doesNotMatch(sql, /SETUP \(\)/);
    });

    it('maps Arrow intervals explicitly instead of by substring', () => {
        // A month interval is one 32-bit month count; day-time and
        // month-day-nano intervals have no SQL Server type, so they stay text
        // rather than matching "time" (TIME(7)) or "int" (INT).
        assert.strictEqual(mapTypeToSql('month_interval'), 'INT');
        assert.strictEqual(mapTypeToSql('day_time_interval'), 'NVARCHAR(MAX)');
        assert.strictEqual(mapTypeToSql('month_day_nano_interval'), 'NVARCHAR(MAX)');
    });

    it('labels the file size with a single unit', () => {
        const practices = generateBestPractices(
            { ...csvMetadata(), file_size: 1572864 },
            { targetPlatform: 'azure_sql_db' },
        );
        assert.match(practices, /1\.5 MB/);
        assert.doesNotMatch(practices, /MB MB/);
    });

    it('points BULK INSERT at the file when the storage URL is a folder', () => {
        const sql = generateBulkInsert(
            { ...csvMetadata(), file_name: 'b.csv', file_path: 'C:/data/b.csv' },
            {
                targetPlatform: 'azure_sql_db',
                storageUrl: 'https://acct.blob.core.windows.net/c/folder/',
            },
        );
        assert.match(sql, /BULK INSERT[\s\S]*FROM 'folder\/b\.csv'/);
    });

    it('gives differently delimited CSV-family files distinct default format names', () => {
        const tsv: GeneratorMetadata = { ...csvMetadata(), delimiter: '\t' };
        const csvAll = generateAllStatements(csvMetadata(), {
            targetPlatform: 'sql_server_2022',
            storageUrl: STORAGE_URLS.adls,
        });
        const tsvAll = generateAllStatements(tsv, {
            targetPlatform: 'sql_server_2022',
            storageUrl: STORAGE_URLS.adls,
        });
        assert.match(csvAll.external_file_format, /\[ff_csv_format\]/);
        const tsvName = /CREATE EXTERNAL FILE FORMAT \[(ff_csv_[0-9a-f]{8}_format)\]/.exec(
            tsvAll.external_file_format,
        );
        assert.ok(tsvName, tsvAll.external_file_format);
        assert.ok(tsvAll.create_external_table.includes(`[${tsvName[1]}]`));
        assert.strictEqual(
            generateExternalFileFormat(tsv, { targetPlatform: 'sql_server_2022' })
                .includes(`[${tsvName[1]}]`),
            true,
        );
    });
});

describe('review round 2 regressions', () => {
    const NDJSON_URL = 'https://acct.blob.core.windows.net/container/folder/events.ndjson';

    function ndjsonMetadata(extra: Partial<GeneratorMetadata> = {}): GeneratorMetadata {
        return {
            file_path: 'C:/data/events.ndjson',
            file_name: 'events.ndjson',
            file_type: 'json',
            file_size: 2048,
            encoding: 'utf-8',
            json_format: 'ndjson',
            json_nesting: {},
            schema: [
                ['id', 'int64'],
                ['json_doc', 'string'],
            ],
            ...extra,
        };
    }

    it('stages remote NDJSON without blank or malformed lines and qualifies the INSERT projection', () => {
        const sql = generateJsonFunctions(ndjsonMetadata({ json_invalid_lines: 1 }), {
            targetPlatform: 'azure_sql_db',
            storageUrl: NDJSON_URL,
        });
        const staging = sql.slice(sql.indexOf('INSERT INTO @ndjson'), sql.indexOf('DECLARE @json'));
        assert.match(
            staging,
            /AS \[src\] {2}-- LF: one document per line\nWHERE LTRIM\(RTRIM\(REPLACE\(REPLACE\(\[src\]\.json_doc, CHAR\(13\), N''\), CHAR\(9\), N''\)\)\) <> N'';/,
        );
        assert.match(sql, /SELECT TOP \(1\) @json = json_doc FROM @ndjson WHERE ISJSON\(json_doc\) = 1;/);
        const insert = sql.slice(sql.indexOf('INSERT INTO [dbo]'));
        assert.match(insert, /^INSERT INTO \[dbo\]\.\[events\] \(\[id\], \[json_doc\]\)\nSELECT \[j\]\.\[id\], \[j\]\.\[json_doc\]\n/);
    });

    it('drops malformed lines from the local NDJSON array wrapper', () => {
        const clean = generateJsonFunctions(ndjsonMetadata(), { targetPlatform: 'sql_server_2022' });
        assert.doesNotMatch(clean, /AND ISJSON\(/);
        const dirty = generateJsonFunctions(ndjsonMetadata({ json_invalid_lines: 3 }), {
            targetPlatform: 'sql_server_2022',
        });
        assert.match(
            dirty,
            /FROM STRING_SPLIT\(@json, CHAR\(10\)\)\nWHERE LTRIM\(RTRIM\(REPLACE\(REPLACE\(\[value\], CHAR\(13\), N''\), CHAR\(9\), N''\)\)\) <> N''\n {2}AND ISJSON\(REPLACE\(\[value\], CHAR\(13\), N''\)\) = 1;/,
        );
    });

    it('caps derived ext_ and cred_ names at 128 characters in declarations and references', () => {
        const longName = 'n'.repeat(128);
        const all = generateAllStatements(
            { ...csvMetadata(), file_name: `${longName}.csv`, file_path: `C:/data/${longName}.csv` },
            {
                tableName: longName,
                dataSource: longName,
                targetPlatform: 'sql_server_2022',
                storageUrl: STORAGE_URLS.adls,
            },
        );
        const extName = `ext_${'n'.repeat(124)}`;
        assert.ok(all.create_external_table.includes(`[${extName}]`), all.create_external_table);
        const setup = generateCredentialSetup({
            metadata: csvMetadata(),
            dataSource: longName,
            targetPlatform: 'sql_server_2022',
            storageUrl: STORAGE_URLS.adls,
            authMethod: 'sas',
        });
        const credName = `cred_${'n'.repeat(123)}`;
        assert.match(setup, new RegExp(`CREATE DATABASE SCOPED CREDENTIAL \\[${credName}\\]`));
        assert.match(setup, new RegExp(`CREDENTIAL = \\[${credName}\\]`));
        for (const sql of [all.create_external_table, setup]) {
            for (const match of sql.matchAll(/\[((?:[^\]]|\]\])*)\]/g)) {
                assert.ok(match[1].length <= 128, match[1]);
            }
        }
    });

    it('points single-file OPENROWSET reads at the file when the storage URL is a folder', () => {
        const folder = 'https://acct.blob.core.windows.net/container/folder/';
        const json: GeneratorMetadata = {
            ...ndjsonMetadata(),
            json_format: 'array',
            file_name: 'orders.json',
            file_path: 'C:/data/orders.json',
        };
        const azureJson = generateOpenrowset(json, { targetPlatform: 'azure_sql_db', storageUrl: folder });
        assert.match(azureJson, /BULK 'folder\/orders\.json'/);
        assert.doesNotMatch(azureJson, /BULK 'folder'/);
        const blobCsv = generateOpenrowset(csvMetadata(), {
            targetPlatform: 'sql_server_2019',
            storageUrl: folder,
        });
        assert.match(blobCsv, new RegExp(`BULK 'folder/${csvMetadata().file_name}'`));
        const parquet = generateOpenrowset(
            { ...csvMetadata(), file_type: 'parquet', file_name: 'p.parquet' },
            { targetPlatform: 'azure_sql_db', storageUrl: folder },
        );
        assert.match(parquet, /BULK 'folder\/p\.parquet'/);
        assert.match(parquet, /BULK 'folder\/\*\.parquet'/);
        const delta = generateOpenrowset(
            { ...csvMetadata(), file_type: 'delta', file_name: 'events_delta' },
            { targetPlatform: 'azure_sql_db', storageUrl: `${folder}events_delta/` },
        );
        assert.doesNotMatch(delta, /events_delta\/events_delta/);
    });

    it('encodes appended file names as one URL segment and decodes them into SQL paths', () => {
        const folder = 'https://acct.blob.core.windows.net/c/dir/';
        assert.strictEqual(
            singleFileStorageUrl(`${folder}?sv=1`, 'a#b 100%é.json'),
            `${folder}a%23b%20100%25%C3%A9.json?sv=1`,
        );
        for (const name of ['a#b.json', 'my file.json', '100%.json', 'café.json']) {
            const json: GeneratorMetadata = {
                ...ndjsonMetadata(),
                json_format: 'array',
                file_name: name,
                file_path: `C:/data/${name}`,
            };
            const sql = generateOpenrowset(json, { targetPlatform: 'azure_sql_db', storageUrl: folder });
            assert.ok(sql.includes(`BULK 'dir/${name}'`), `${name}\n${sql}`);
        }
        const [, relative] = azureVirtualizationParts(
            'abfss://c@acct.dfs.core.windows.net/my%20dir/my%20file%231.csv',
            'x.csv',
        );
        assert.strictEqual(relative, 'my dir/my file#1.csv');
        assert.strictEqual(
            sqlServerStorageParts('s3://bucket/a%20b/c%2Fd.csv', 'x.csv', 'sql_server_2022')[1],
            'a b/c/d.csv',
        );
        assert.strictEqual(
            fabricOnelakeParts(
                'abfss://ws@onelake.dfs.fabric.microsoft.com/lh/Files/my%20file.csv',
                'x.csv',
            )[1],
            'my file.csv',
        );
        // A malformed escape is kept as written rather than half-decoded.
        assert.strictEqual(
            azureBulkStorageParts('https://acct.blob.core.windows.net/c/bad%zz/ok%20.csv', 'x')[1],
            'bad%zz/ok .csv',
        );
    });

    it('keeps URL root segments encoded and decodes only the relative path', () => {
        const onelake = 'onelake.dfs.fabric.microsoft.com';
        const expectedRoot = `abfss://Sales%20Workspace@${onelake}/My%20Lakehouse.Lakehouse/Files`;
        for (const url of [
            `abfss://Sales Workspace@${onelake}/My Lakehouse.Lakehouse/Files/a%20b/c.csv`,
            `abfss://Sales%20Workspace@${onelake}/My%20Lakehouse.Lakehouse/Files/a%20b/c.csv`,
            `https://${onelake}/Sales%20Workspace/My%20Lakehouse.Lakehouse/Files/a%20b/c.csv`,
            `https://${onelake}/Sales Workspace/My Lakehouse.Lakehouse/Files/a b/c.csv`,
        ]) {
            assert.deepStrictEqual(fabricOnelakeParts(url, 'x.csv'), [expectedRoot, 'a b/c.csv'], url);
        }
        // `%2F` inside a root segment must not shift the split.
        assert.deepStrictEqual(
            fabricOnelakeParts(`https://${onelake}/ws%2Fx/lh%2FFiles/Files/d.csv`, 'x.csv'),
            [`abfss://ws%2Fx@${onelake}/lh%2FFiles/Files`, 'd.csv'],
        );
        assert.deepStrictEqual(
            azureBulkStorageParts('https://acct.blob.core.windows.net/my%2Fc/dir%2Fx/f.csv', 'x'),
            ['https://acct.blob.core.windows.net/my%2Fc', 'dir/x/f.csv'],
        );
        assert.deepStrictEqual(
            azureVirtualizationParts('abfss://my c@acct.dfs.core.windows.net/d/f.csv', 'x'),
            ['adls://my%20c@acct.dfs.core.windows.net', 'd/f.csv'],
        );
        assert.deepStrictEqual(
            sqlServerStorageParts('https://acct.blob.core.windows.net/my%2Fc/a%20b.csv', 'x', 'sql_server_2022'),
            ['abs://my%2Fc@acct.blob.core.windows.net', 'a b.csv'],
        );
        assert.deepStrictEqual(
            sqlServerStorageParts('wasbs://acct.blob.core.windows.net/my c/a%20b.csv', 'x', 'sql_server_2019'),
            ['wasbs://my%20c@acct.blob.core.windows.net', 'a b.csv'],
        );
        assert.deepStrictEqual(
            sqlServerStorageParts('abfss://my c@acct.dfs.core.windows.net/a.csv', 'x', 'sql_server_2022'),
            ['adls://my%20c@acct.dfs.core.windows.net', 'a.csv'],
        );
        // Real container names such as `$web` keep their URI spelling.
        assert.deepStrictEqual(
            azureBulkStorageParts('https://acct.blob.core.windows.net/$web/i.csv', 'x'),
            ['https://acct.blob.core.windows.net/$web', 'i.csv'],
        );
    });

    it('names external file formats from the effective format configuration', () => {
        const text: GeneratorMetadata = {
            ...csvMetadata(),
            file_type: 'text',
            parser_overrides: { format: 'csv', fieldDelimiter: '|' },
        };
        const textSemicolon: GeneratorMetadata = {
            ...text,
            parser_overrides: { format: 'csv', fieldDelimiter: ';' },
        };
        const pipeName = defaultExternalFormatName(text);
        assert.match(pipeName, /^ff_csv_[0-9a-f]{8}_format$/);
        assert.notStrictEqual(pipeName, defaultExternalFormatName(textSemicolon));

        const parquet = (compression: string | null): GeneratorMetadata => ({
            ...csvMetadata(),
            file_type: 'parquet',
            file_name: 'p.parquet',
            compression,
        });
        assert.strictEqual(defaultExternalFormatName(parquet('SNAPPY')), 'ff_parquet_format');
        const gzip = defaultExternalFormatName(parquet('GZIP'));
        assert.match(gzip, /^ff_parquet_[0-9a-f]{8}_format$/);
        assert.notStrictEqual(gzip, defaultExternalFormatName(parquet(null)));
        const format = generateExternalFileFormat(parquet('GZIP'), { targetPlatform: 'sql_server_2022' });
        assert.ok(format.includes(`[${gzip}]`), format);
        assert.match(format, /GzipCodec/);
        assert.strictEqual(
            defaultExternalFormatName({ ...csvMetadata(), file_type: 'orc', compression: null }),
            'ff_orc_format',
        );
    });
});