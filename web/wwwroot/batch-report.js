const batchReport = (() => {
  const terminal = new Set(['Failed', 'Ready for approval', 'Needs review', 'Approved', 'Edited and approved', 'Rejected', 'Deleted']);

  function currentStatus(document) {
    const status = document.attempts.at(-1)?.status;
    if (status) return status;
    const lookup = document.lookupSource === 'sql' ? 'SQL Server' : 'workbook';
    if (!document.candidateDebtIds.length) return `No ${lookup} debt ID`;
    if (document.eligibleDebtIds?.length === 0) return `No eligible ${lookup} debt ID`;
    return document.debtId ? 'Ready to extract' : `Choose ${lookup} debt ID`;
  }

  function totals(batch) {
    const counts = new Map();
    let failures = 0;
    for (const doc of batch.documents) {
      const status = currentStatus(doc);
      counts.set(status, (counts.get(status) ?? 0) + 1);
      failures += doc.attempts.filter(attempt => attempt.status === 'Failed').length;
    }
    const ready = counts.get('Ready for approval') ?? 0;
    const needsReview = counts.get('Needs review') ?? 0;
    const edited = counts.get('Edited and approved') ?? 0;
    const approved = (counts.get('Approved') ?? 0) + edited;
    const lookup = batch.lookupSource === 'sql' ? 'SQL Server' : 'workbook';
    return [
      [batch.documents.length, 'RMA PDFs'],
      [counts.get(`No ${lookup} debt ID`) ?? 0, lookup === 'workbook' ? 'without a workbook ID' : 'without a SQL Server match'],
      [counts.get(`Choose ${lookup} debt ID`) ?? 0, 'awaiting ID choice'],
      [counts.get('Ready to extract') ?? 0, 'ready to extract'],
      [(counts.get('Queued') ?? 0) + (counts.get('Extracting') ?? 0), 'in progress'],
      [failures, 'failed attempts'],
      [ready + needsReview + approved, 'extracted'],
      [needsReview, 'need review'],
      [ready, 'ready for approval'],
      [approved, 'approved'],
      [edited, 'edited and approved'],
      [counts.get('Interrupted') ?? 0, 'interrupted'],
    ];
  }

  function escapeCell(value) {
    const text = String(value ?? '');
    const safe = typeof value === 'string' && /^(?:\s*[=+\-@]|[\t\r\n])/.test(text) ? "'" + text : text;
    return '"' + safe.replaceAll('"', '""') + '"';
  }

  function csv(batch) {
    const rows = [[
      'Batch ID', 'Batch created', 'Relative path',
      ...(batch.lookupSource === 'sql' ? ['DebtDocuments path', 'SQL Server debt ID candidates']
        : ['Workbook path', 'Workbook debt ID candidates']),
      'Selected debt ID', 'Attempt', 'Run ID', 'Run date', 'Document status', 'Attempt outcome',
      'Failure', 'Edited', 'Approved at', 'Approval ID', 'SQL run at', 'Input tokens',
      'Output tokens', 'Estimated USD', 'Partial estimate'
    ]];
    for (const doc of batch.documents) {
      const attempts = doc.attempts.length ? doc.attempts : [null];
      for (const [index, attempt] of attempts.entries()) {
        const debtId = attempt?.debtId ?? doc.debtId;
        const usage = attempt?.usage;
        rows.push([batch.id, new Date(batch.finishedAt).toISOString(), doc.relativePath,
          (doc.matchPaths ?? doc.workbookPaths)?.[debtId], doc.candidateDebtIds.join(', '), debtId, attempt ? index + 1 : null,
          attempt?.id, attempt?.runDate, currentStatus(doc), attempt?.status, attempt?.error,
          attempt?.edited, attempt?.approvedAt, attempt?.approvalId, attempt?.sqlRunAt,
          usage?.inputTokens, usage?.outputTokens, usage?.estimatedCostUsd,
          usage?.estimatedCostUsd != null ? Boolean(usage.isPartial) : null]);
      }
    }
    return '\ufeff' + rows.map(row => row.map(escapeCell).join(',')).join('\r\n') + '\r\n';
  }

  function recover(batch) {
    // An old tab can still own a queued job. Mark only the snapshot shown on reload.
    for (const doc of batch.documents) {
      for (const attempt of doc.attempts) {
        if (!terminal.has(attempt.status)) attempt.status = 'Interrupted';
      }
    }
    return batch;
  }

  function approvalIds(batch) {
    return [...new Set(batch.documents.flatMap(doc => doc.attempts).map(attempt => attempt.approvalId).filter(Boolean))];
  }

  return { totals, csv, recover, approvalIds };
})();
