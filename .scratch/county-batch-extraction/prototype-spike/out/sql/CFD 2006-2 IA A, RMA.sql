-- PROTOTYPE — throwaway. Not production.
-- Source RMA: CFD 2006-2 IA A, RMA.pdf
-- District: Improvement Area No. A of Community Facilities District No. 2006-2 of Lake Elsinore Unified School District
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
    (1, 1, 0, N'Developed — BSF < 2,150', N'Building Square Footage less than 2,150; Table 1 base year 2007-08', NULL, NULL, 0, 2149, 2007, 729.27, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 2, 0, N'Developed — BSF 2,150–2,449', N'Building Square Footage 2,150–2,449; Table 1 base year 2007-08', NULL, NULL, 2150, 2449, 2007, 882.57, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 3, 0, N'Developed — BSF 2,450–2,749', N'Building Square Footage 2,450–2,749; Table 1 base year 2007-08', NULL, NULL, 2450, 2749, 2007, 959.35, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 4, 0, N'Developed — BSF 2,750–3,049', N'Building Square Footage 2,750–3,049; Table 1 base year 2007-08', NULL, NULL, 2750, 3049, 2007, 1113.43, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 5, 0, N'Developed — BSF 3,050–3,349', N'Building Square Footage 3,050–3,349; Table 1 base year 2007-08', NULL, NULL, 3050, 3349, 2007, 1190.35, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 6, 0, N'Developed — BSF 3,350–3,649', N'Building Square Footage 3,350–3,649; Table 1 base year 2007-08', NULL, NULL, 3350, 3649, 2007, 1383.04, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 7, 0, N'Developed — BSF > 3,649', N'Building Square Footage greater than 3,649; Table 1 base year 2007-08', NULL, NULL, 3649, NULL, 2007, 1420.85, N'per Unit', 1, N'unit count', NULL, 1, NULL, NULL, 1),
    (1, 8, 0, N'Undeveloped Property', N'Per acre of Acreage; base year rate before July 1, 2008 escalation', NULL, N'Undeveloped', NULL, NULL, 2007, 8613.98, N'per acre', NULL, N'acreage', NULL, 1, NULL, NULL, 1);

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
