-- PROTOTYPE — throwaway. Not production.
-- Source RMA: CFD 2006-3, IA B, RMA.pdf
-- District: Improvement Area No. B of Community Facilities District No. 2006-3, Lake Elsinore Unified School District
-- 11 [dbo].[Rate] row(s). Current-year rates are NOT computed.
-- One @debt_id per RMA in this spike (per-Schedule binding is ticket 07).
--
-- SSMS:
--   1. Review the rows in report.html (or the SELECT this script prints).
--   2. Set @debt_id to dbo.Debt.DebtId.
--   3. Set @approved = 1 only after you accept the rows.
--   4. Execute (F5). Preview always; INSERT+COMMIT only when @approved = 1.

USE [California];
GO

SET NOCOUNT ON;
SET XACT_ABORT ON;

DECLARE @debt_id INT = NULL; -- required; FK to dbo.Debt.DebtId
DECLARE @approved BIT = 0;         -- set 1 after review to INSERT and COMMIT
DECLARE @existing INT;

DECLARE @rows TABLE (
    [rate_type] INT NULL,
    [display_order] INT NULL,
    [class_id] INT NOT NULL,
    [class_name] VARCHAR(100) NOT NULL,
    [class_description] VARCHAR(250) NULL,
    [class_other] VARCHAR(100) NULL,
    [land_use] VARCHAR(100) NULL,
    [min_sqft] INT NULL,
    [max_sqft] INT NULL,
    [initial_roll_year] NUMERIC(4, 0) NULL,
    [max_tax_rate] NUMERIC(18, 5) NULL,
    [max_tax_unit] VARCHAR(100) NULL,
    [max_tax_qty] NUMERIC(18, 5) NULL,
    [max_tax_qty_source] VARCHAR(50) NULL,
    [max_tax_text] VARCHAR(500) NULL,
    [backup_tax_flag] BIT NOT NULL,
    [backup_tax_rate] NUMERIC(18, 5) NULL,
    [backup_tax_text] VARCHAR(1000) NULL,
    [nost_type_id] INT NULL
);

INSERT INTO @rows (
    [rate_type],
    [display_order],
    [class_id],
    [class_name],
    [class_description],
    [class_other],
    [land_use],
    [min_sqft],
    [max_sqft],
    [initial_roll_year],
    [max_tax_rate],
    [max_tax_unit],
    [max_tax_qty],
    [max_tax_qty_source],
    [max_tax_text],
    [backup_tax_flag],
    [backup_tax_rate],
    [backup_tax_text],
    [nost_type_id]
) VALUES
    (1, 1, 1, N'Zone 1 Developed — < 2,800 BSF', N'Developed Property Zone 1, Building Square Feet less than 2,800 BSF', N'Zone 1', NULL, 0, 2799, 2006, 2737.96, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 2, 1, N'Zone 1 Developed — 2,800 – 3,000 BSF', N'Developed Property Zone 1, Building Square Feet 2,800 – 3,000 BSF', N'Zone 1', NULL, 2800, 3000, 2006, 2817.95, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 3, 1, N'Zone 1 Developed — 3,001 – 3,200 BSF', N'Developed Property Zone 1, Building Square Feet 3,001 – 3,200 BSF', N'Zone 1', NULL, 3001, 3200, 2006, 2941.01, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 4, 1, N'Zone 1 Developed — 3,201 – 3,400 BSF', N'Developed Property Zone 1, Building Square Feet 3,201 – 3,400 BSF', N'Zone 1', NULL, 3201, 3400, 2006, 2981, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 5, 1, N'Zone 1 Developed — 3,401 – 3,600 BSF', N'Developed Property Zone 1, Building Square Feet 3,401 – 3,600 BSF', N'Zone 1', NULL, 3401, 3600, 2006, 3020.99, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 6, 1, N'Zone 1 Developed — > 3,600 BSF', N'Developed Property Zone 1, Building Square Feet greater than 3,600 BSF', N'Zone 1', NULL, 3600, NULL, 2006, 3144.05, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 7, 2, N'Zone 2 Developed — < 2,900 BSF', N'Developed Property Zone 2, Building Square Feet less than 2,900 BSF', N'Zone 2', NULL, 0, 2899, 2006, 2879.41, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 8, 2, N'Zone 2 Developed — 2,900 – 3,200 BSF', N'Developed Property Zone 2, Building Square Feet 2,900 – 3,200 BSF', N'Zone 2', NULL, 2900, 3200, 2006, 2937, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 9, 2, N'Zone 2 Developed — > 3,200 BSF', N'Developed Property Zone 2, Building Square Feet greater than 3,200 BSF', N'Zone 2', NULL, 3200, NULL, 2006, 2994.59, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 10, 1, N'Zone 1 Undeveloped', N'Undeveloped Property Fiscal Year 2006-07, Zone 1', N'Zone 1', N'Undeveloped', NULL, NULL, 2006, 13571.56, N'per Acre', NULL, N'acreage', NULL, 0, NULL, NULL, 1),
    (1, 11, 2, N'Zone 2 Undeveloped', N'Undeveloped Property Fiscal Year 2006-07, Zone 2', N'Zone 2', N'Undeveloped', NULL, NULL, 2006, 16157.36, N'per Acre', NULL, N'acreage', NULL, 0, NULL, NULL, 1);

PRINT N'=== Debt this insert will attach to ===';
IF @debt_id IS NULL
    PRINT N'@debt_id is not set. Preview only; insert is blocked.';
ELSE
    SELECT [DebtId], [Obligor], [ObligorShort], [Project], [YearFormed], [ReportTitle]
    FROM [dbo].[Debt]
    WHERE [DebtId] = @debt_id;

PRINT N'=== Rate rows that would be inserted ===';
SELECT @debt_id AS [debt_id], * FROM @rows;

IF @debt_id IS NOT NULL
BEGIN
    SET @existing = (SELECT COUNT(*) FROM [dbo].[Rate] WHERE [debt_id] = @debt_id);
    IF @existing > 0
        PRINT CONCAT(N'WARNING: ', @existing, N' Rate rows already exist for this debt_id. This script INSERTs additional rows; it does not replace them.');
END;

IF @approved <> 1
BEGIN
    PRINT N'Preview only. Set @approved = 1 and re-run to INSERT and COMMIT.';
    RETURN;
END;

IF @debt_id IS NULL
BEGIN
    RAISERROR(N'Set @debt_id before inserting.', 16, 1);
    RETURN;
END;

IF NOT EXISTS (SELECT 1 FROM [dbo].[Debt] WHERE [DebtId] = @debt_id)
BEGIN
    RAISERROR(N'No dbo.Debt row for DebtId = %d.', 16, 1, @debt_id);
    RETURN;
END;

BEGIN TRANSACTION;

INSERT INTO [dbo].[Rate] (
    [debt_id],
    [rate_type],
    [display_order],
    [class_id],
    [class_name],
    [class_description],
    [class_other],
    [land_use],
    [min_sqft],
    [max_sqft],
    [initial_roll_year],
    [max_tax_rate],
    [max_tax_unit],
    [max_tax_qty],
    [max_tax_qty_source],
    [max_tax_text],
    [backup_tax_flag],
    [backup_tax_rate],
    [backup_tax_text],
    [nost_type_id]
)
SELECT
    @debt_id,
    [rate_type],
    [display_order],
    [class_id],
    [class_name],
    [class_description],
    [class_other],
    [land_use],
    [min_sqft],
    [max_sqft],
    [initial_roll_year],
    [max_tax_rate],
    [max_tax_unit],
    [max_tax_qty],
    [max_tax_qty_source],
    [max_tax_text],
    [backup_tax_flag],
    [backup_tax_rate],
    [backup_tax_text],
    [nost_type_id]
FROM @rows;

PRINT CONCAT(@@ROWCOUNT, N' Rate rows inserted.');
COMMIT TRANSACTION;
PRINT N'Committed.';
