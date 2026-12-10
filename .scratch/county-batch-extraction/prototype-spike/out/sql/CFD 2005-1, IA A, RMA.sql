-- PROTOTYPE — throwaway. Not production.
-- Source RMA: CFD 2005-1, IA A, RMA.pdf
-- District: Community Facilities District No. 2005-1, Improvement Area A, Lake Elsinore Unified School District
-- 22 [dbo].[Rate] row(s). Current-year rates are NOT computed.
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
    (1, 1, 1, N'< 1,950', N'Zone 1, Developed Property, Table 1', N'Zone 1', NULL, NULL, NULL, 2005, 639.01, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 2, 1, N'1,951 - 2,200', N'Zone 1, Developed Property, Table 1', N'Zone 1', NULL, NULL, NULL, 2005, 717.61, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 3, 1, N'2,201 - 2,450', N'Zone 1, Developed Property, Table 1', N'Zone 1', NULL, NULL, NULL, 2005, 754.57, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 4, 1, N'2,451 - 2,700', N'Zone 1, Developed Property, Table 1', N'Zone 1', NULL, NULL, NULL, 2005, 768.29, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 5, 1, N'2,701 - 2,950', N'Zone 1, Developed Property, Table 1', N'Zone 1', NULL, NULL, NULL, 2005, 782.5, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 6, 1, N'2,951 - 3,200', N'Zone 1, Developed Property, Table 1', N'Zone 1', NULL, NULL, NULL, 2005, 814.07, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 7, 1, N'3,201 - 3,450', N'Zone 1, Developed Property, Table 1', N'Zone 1', NULL, NULL, NULL, 2005, 832.94, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 8, 1, N'3,451 - 3,700', N'Zone 1, Developed Property, Table 1', N'Zone 1', NULL, NULL, NULL, 2005, 1051.67, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 9, 1, N'3,701 - 3,950', N'Zone 1, Developed Property, Table 1', N'Zone 1', NULL, NULL, NULL, 2005, 1270.4, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 10, 1, N'> 3,950', N'Zone 1, Developed Property, Table 1', N'Zone 1', NULL, NULL, NULL, 2005, 1487.89, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 11, 2, N'< 1,950', N'Zone 2, Developed Property, Table 2', N'Zone 2', NULL, NULL, NULL, 2005, 768.6, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 12, 2, N'1,951 - 2,200', N'Zone 2, Developed Property, Table 2', N'Zone 2', NULL, NULL, NULL, 2005, 786.78, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 13, 2, N'2,201 - 2,450', N'Zone 2, Developed Property, Table 2', N'Zone 2', NULL, NULL, NULL, 2005, 801.53, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 14, 2, N'2,451 - 2,700', N'Zone 2, Developed Property, Table 2', N'Zone 2', NULL, NULL, NULL, 2005, 828.6, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 15, 2, N'2,701 - 2,950', N'Zone 2, Developed Property, Table 2', N'Zone 2', NULL, NULL, NULL, 2005, 845.05, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 16, 2, N'2,951 - 3,200', N'Zone 2, Developed Property, Table 2', N'Zone 2', NULL, NULL, NULL, 2005, 870.91, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 17, 2, N'3,201 - 3,450', N'Zone 2, Developed Property, Table 2', N'Zone 2', NULL, NULL, NULL, 2005, 896.76, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 18, 2, N'3,451 - 3,700', N'Zone 2, Developed Property, Table 2', N'Zone 2', NULL, NULL, NULL, 2005, 928.67, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 19, 2, N'3,701 - 3,950', N'Zone 2, Developed Property, Table 2', N'Zone 2', NULL, NULL, NULL, 2005, 940.99, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 20, 2, N'> 3,950', N'Zone 2, Developed Property, Table 2', N'Zone 2', NULL, NULL, NULL, 2005, 953.31, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 21, 1, N'Zone 1', N'Undeveloped Property, Table 3', N'Zone 1', N'Undeveloped', NULL, NULL, 2005, 5055.64, N'per acre', NULL, N'acreage', NULL, 0, NULL, NULL, 1),
    (1, 22, 2, N'Zone 2', N'Undeveloped Property, Table 3', N'Zone 2', N'Undeveloped', NULL, NULL, 2005, 4728.48, N'per acre', NULL, N'acreage', NULL, 0, NULL, NULL, 1);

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
