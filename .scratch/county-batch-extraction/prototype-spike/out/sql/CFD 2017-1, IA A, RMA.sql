-- PROTOTYPE — throwaway. Not production.
-- Source RMA: CFD 2017-1, IA A, RMA.pdf
-- District: Improvement Area A of Community Facilities District No. 2017-1 of the Lake Elsinore Unified School District
-- 8 [dbo].[Rate] row(s). Current-year rates are NOT computed.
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
    (1, 1, 1, N'Land Use Class 1', N'Building Square Footage < 1,851 sq. ft.', NULL, NULL, 0, 1850, 2017, 1751.49, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 2, 2, N'Land Use Class 2', N'Building Square Footage 1,851 – 2,225 sq. ft.', NULL, NULL, 1851, 2225, 2017, 1888.98, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 3, 3, N'Land Use Class 3', N'Building Square Footage 2,226 – 2,600 sq. ft.', NULL, NULL, 2226, 2600, 2017, 2026.47, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 4, 4, N'Land Use Class 4', N'Building Square Footage 2,601 – 2,975 sq. ft.', NULL, NULL, 2601, 2975, 2017, 2193.22, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 5, 5, N'Land Use Class 5', N'Building Square Footage 2,976 – 3,350 sq. ft.', NULL, NULL, 2976, 3350, 2017, 2318.1, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 6, 6, N'Land Use Class 6', N'Building Square Footage 3,351 – 3,725 sq. ft.', NULL, NULL, 3351, 3725, 2017, 2547.28, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 7, 7, N'Land Use Class 7', N'Building Square Footage > 3,725 sq. ft.', NULL, NULL, 3725, NULL, 2017, 2776.46, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 8, 0, N'Approved Property, Undeveloped Property, Provisional Undeveloped Property', N'per acre of Acreage', NULL, N'Undeveloped', NULL, NULL, 2017, 10827, N'per acre', NULL, N'acreage', NULL, 1, NULL, NULL, 1);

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
