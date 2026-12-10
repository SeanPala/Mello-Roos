-- PROTOTYPE — throwaway. Not production.
-- Source RMA: CFD 2006-3, IA A, FARMA.pdf
-- District: Community Facilities District No. 2006-3 Improvement Area No. A of Lake Elsinore Unified School District
-- 9 [dbo].[Rate] row(s). Current-year rates are NOT computed.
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
    (1, 1, 0, N'< 2,200 BSF', N'Developed Property; Building Square Feet less than 2,200', NULL, NULL, 0, 2199, 2006, 2390.85, N'per Unit', 1, N'unit count', NULL, 0, NULL, NULL, 1),
    (1, 2, 0, N'2,200 – 2,400 BSF', N'Developed Property; Building Square Feet 2,200 – 2,400', NULL, NULL, 2200, 2400, 2006, 2470.44, N'per Unit', 1, N'unit count', NULL, 0, NULL, NULL, 1),
    (1, 3, 0, N'2,401– 2,600 BSF', N'Developed Property; Building Square Feet 2,401– 2,600', NULL, NULL, 2401, 2600, 2006, 2502.27, N'per Unit', 1, N'unit count', NULL, 0, NULL, NULL, 1),
    (1, 4, 0, N'2,601 – 2,800 BSF', N'Developed Property; Building Square Feet 2,601 – 2,800', NULL, NULL, 2601, 2800, 2006, 2550.02, N'per Unit', 1, N'unit count', NULL, 0, NULL, NULL, 1),
    (1, 5, 0, N'2,801 – 3,000 BSF', N'Developed Property; Building Square Feet 2,801 – 3,000', NULL, NULL, 2801, 3000, 2006, 2669.4, N'per Unit', 1, N'unit count', NULL, 0, NULL, NULL, 1),
    (1, 6, 0, N'3,001 – 3,200 BSF', N'Developed Property; Building Square Feet 3,001 – 3,200', NULL, NULL, 3001, 3200, 2006, 2888.26, N'per Unit', 1, N'unit count', NULL, 0, NULL, NULL, 1),
    (1, 7, 0, N'3,201 – 3,400 BSF', N'Developed Property; Building Square Feet 3,201 – 3,400', NULL, NULL, 3201, 3400, 2006, 3107.11, N'per Unit', 1, N'unit count', NULL, 0, NULL, NULL, 1),
    (1, 8, 0, N'> 3,400 BSF', N'Developed Property; Building Square Feet greater than 3,400', NULL, NULL, 3400, NULL, 2006, 3186.7, N'per Unit', 1, N'unit count', NULL, 0, NULL, NULL, 1),
    (1, 9, 0, N'Undeveloped Property', N'Undeveloped Property per acre of Acreage', NULL, N'Undeveloped', NULL, NULL, 2006, 14820.05, N'per acre', NULL, N'acreage', NULL, 0, NULL, NULL, 1);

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
