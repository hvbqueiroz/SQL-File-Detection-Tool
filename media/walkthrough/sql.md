# Review the generated T-SQL

Each analyzed file gets its own tabs:

- **Preview** — real rows read from the file.
- **File details** in Schema — detected metadata such as encoding and column count.
- **Schema** — source types and recommended, editable SQL types.
- **SQL** — choose CREATE TABLE, BULK INSERT, OPENROWSET, External table, or File format for generated
  scripts for the selected platform.
- **Storage setup** — a goal-first source and SQL runtime access workflow with
  explicit blocked, template, and ready states.

The **Target platform** selector defaults to **Azure SQL Database** and also
covers Azure SQL Managed Instance, SQL Server 2019/2022/2025 and Microsoft
Fabric SQL Database. Statements a platform does not support are returned as
explanatory comments with a practical alternative rather than being silently
omitted.

Recommended SQL types can be edited in the **Schema** tab; the SQL regenerates
as you type.

Generated SQL is a starting point. Review types, credentials and paths before
running it against a database.
