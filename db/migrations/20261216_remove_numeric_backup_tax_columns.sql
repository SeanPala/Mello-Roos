-- Apply to the SQL Server database that owns dbo.cfd_rates.
-- The extraction contract retains backup_tax_flag and backup_tax_text.
SET XACT_ABORT ON;
BEGIN TRANSACTION;

IF OBJECT_ID(N'dbo.cfd_rates', N'U') IS NULL
    THROW 50010, 'dbo.cfd_rates does not exist.', 1;

DECLARE @drop_defaults nvarchar(max) = N'';
SELECT @drop_defaults +=
    N'ALTER TABLE [dbo].[cfd_rates] DROP CONSTRAINT ' + QUOTENAME(dc.name) + N';' + CHAR(10)
FROM sys.default_constraints AS dc
JOIN sys.columns AS column_info
    ON column_info.object_id = dc.parent_object_id
   AND column_info.column_id = dc.parent_column_id
WHERE dc.parent_object_id = OBJECT_ID(N'dbo.cfd_rates', N'U')
  AND column_info.name IN
      (N'backup_tax_rate', N'backup_tax_unit', N'backup_tax_qty', N'backup_tax_amount');

IF @drop_defaults <> N''
    EXEC sys.sp_executesql @drop_defaults;

IF COL_LENGTH(N'dbo.cfd_rates', N'backup_tax_rate') IS NOT NULL
    EXEC sys.sp_executesql N'ALTER TABLE [dbo].[cfd_rates] DROP COLUMN [backup_tax_rate];';
IF COL_LENGTH(N'dbo.cfd_rates', N'backup_tax_unit') IS NOT NULL
    EXEC sys.sp_executesql N'ALTER TABLE [dbo].[cfd_rates] DROP COLUMN [backup_tax_unit];';
IF COL_LENGTH(N'dbo.cfd_rates', N'backup_tax_qty') IS NOT NULL
    EXEC sys.sp_executesql N'ALTER TABLE [dbo].[cfd_rates] DROP COLUMN [backup_tax_qty];';
IF COL_LENGTH(N'dbo.cfd_rates', N'backup_tax_amount') IS NOT NULL
    EXEC sys.sp_executesql N'ALTER TABLE [dbo].[cfd_rates] DROP COLUMN [backup_tax_amount];';

COMMIT TRANSACTION;
