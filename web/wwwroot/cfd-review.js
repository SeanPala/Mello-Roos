(() => {
  const $ = (id) => document.getElementById(id);
  const tableNames = [
    'cfd_schedules', 'cfd_rates'
  ];
  const archivedTableNames = [
    'cfd_rate_schedules', 'cfd_rates', 'cfd_rate_terms',
    'cfd_backup_rules', 'cfd_backup_rule_terms', 'cfd_governing_provisions'
  ];
  const legacyTableNames = ['cfd_rate_types', 'cfd_rates'];
  const integerFields = new Set(['debt_id', 'rate_type_id', 'initial_roll_year', 'final_roll_year', 'display_order', 'escalation_type_id', 'escalation_index_year', 'min_sqft', 'max_sqft']);
  const booleanFields = new Set(['backup_tax_flag']);
  const legacyIntegerFields = new Set(['debt_id', 'rate_type_id', 'display_order', 'initial_roll_year', 'final_roll_year',
    'escalation_type_id', 'escalation_series_id', 'escalation_index_year', 'escalation_index_period',
    'land_use_type_id', 'current_roll_year', 'nost_type_id']);
  const results = [];
  const librarySelection = new Map();
  let scope = 'cfd-baml:local';
  let current = null;
  let pdfUrl = null;
  let stop = false;
  let editing = null;
  let restorePromise;
  let libraryDirectory = '';
  let pendingDelete = null;

  function archivedReview() {
    return !Array.isArray(current?.data?.rawReview?.cfd_schedules)
      && Array.isArray(current?.data?.rawReview?.cfd_rate_schedules);
  }

  function download(name, content, type) {
    const url = URL.createObjectURL(new Blob([content], { type }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }

  function csv(rows, keys) {
    const cell = (value) => {
      if (value == null) return '';
      const text = String(value);
      return `"${text.replaceAll('"', '""')}"`;
    };
    return [keys.join(','), ...rows.map(row => keys.map(key => cell(row[key])).join(','))].join('\r\n') + '\r\n';
  }

  function message(text, error = false) {
    $('progress').textContent = text;
    $('progress').classList.toggle('error', error);
  }

  function selectedFiles() {
    const file = $('pdf-files').files[0];
    return file?.name.toLowerCase().endsWith('.pdf') ? [file] : [];
  }

  async function request(url, options) {
    const response = await fetch(url, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || data.detail || `Request failed (${response.status})`);
    return data;
  }

  function fileRow(entry) {
    const row = document.createElement('div');
    row.className = 'batch-file';
    entry.row = row;
    const name = document.createElement('span');
    name.textContent = entry.file.webkitRelativePath || entry.file.name;
    const status = document.createElement('span');
    status.className = 'muted';
    const typeMatches = entry.data?.manifest?.calculation_type_matches;
    const typeSummary = typeMatches?.filter(match => match.code).map(match =>
      `Type ${match.code}${match.status === 'needs_review' ? ' (check)' : ''} — ${match.description}`).join(' · ');
    status.textContent = entry.error ? `Failed: ${entry.error}` :
      `Ready for review${typeSummary ? ` · ${typeSummary}` : ''}`;
    row.append(name, status);
    const actions = document.createElement('div');
    actions.className = 'row batch-actions';
    if (entry.data) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'secondary';
      button.textContent = 'Review';
      button.addEventListener('click', () => show(entry));
      actions.append(button);
    }
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'secondary';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', `Remove saved review and PDF for ${entry.file.name}`);
    remove.addEventListener('click', () => askRemove(entry));
    actions.append(remove);
    row.append(actions);
    $('batch-files').append(row);
    $('clear-reviews').hidden = results.length === 0;
  }

  function closeCurrentReview() {
    current = null;
    $('review').hidden = true;
    $('source-pdf').removeAttribute('src');
    $('open-source-pdf').removeAttribute('href');
    if (pdfUrl) URL.revokeObjectURL(pdfUrl);
    pdfUrl = null;
  }

  function askRemove(entry) {
    pendingDelete = entry;
    $('delete-review-title').textContent = 'Remove saved review?';
    $('delete-review-message').textContent = `Remove ${entry.file.name} and its source PDF from this browser?`;
    $('delete-review-dialog').showModal();
  }

  function askClearReviews() {
    if (!results.length) return;
    pendingDelete = 'all';
    $('delete-review-title').textContent = 'Clear all saved reviews?';
    $('delete-review-message').textContent = `Remove all ${results.length} saved reviews and their source PDFs from this browser?`;
    $('delete-review-dialog').showModal();
  }

  async function removeReview(entry) {
    try {
      await reviewStore.remove(scope, [entry.id]);
      const index = results.findIndex(result => result.id === entry.id);
      if (index >= 0) results.splice(index, 1);
      entry.row.remove();
      if (current?.id === entry.id) closeCurrentReview();
      $('clear-reviews').hidden = results.length === 0;
      message(`Removed ${entry.file.name} and its PDF from this browser.`);
    } catch (error) {
      message(`Could not remove the saved review: ${error.message}`, true);
    }
  }

  async function clearReviews() {
    if (!results.length) return;
    try {
      await reviewStore.remove(scope, results.map(entry => entry.id));
      results.length = 0;
      $('batch-files').replaceChildren();
      if (current) closeCurrentReview();
      $('clear-reviews').hidden = true;
      message('Removed all saved reviews and PDFs from this browser.');
    } catch (error) {
      message(`Could not clear the saved reviews: ${error.message}`, true);
    }
  }

  async function save(entry, includeFile) {
    try {
      await reviewStore.save(scope, { id: entry.id, data: entry.data, finishedAt: entry.finishedAt },
        includeFile ? entry.file : null);
      $('storage-warning').hidden = true;
    } catch (error) {
      $('storage-warning').textContent = `Review is available now, but browser storage failed: ${error.message}`;
      $('storage-warning').hidden = false;
    }
  }

  async function restore() {
    try {
      const account = await request('/api/me');
      scope = `cfd-baml:${account.name || 'local'}`;
      for (const entry of await reviewStore.load(scope)) {
        if (!entry.file || !entry.data) continue;
        results.push(entry);
        fileRow(entry);
      }
      if (results.length) message(`Restored ${results.length} saved review(s) from this browser.`);
    } catch (error) {
      message(`Could not restore saved reviews: ${error.message}`, true);
    }
  }

  async function extract() {
    await restorePromise;
    const libraryItems = [...librarySelection.values()];
    const ready = libraryItems.filter(item => item.debtId || item.direct);
    const files = libraryItems.length ? ready : selectedFiles();
    if (!files.length) return message(libraryItems.length
      ? 'Select a matching Debt ID in the library picker before extracting.'
      : 'Choose an RMA PDF from the library or your computer.', true);
    const model = $('model').value.trim() || 'gpt-6-luna';
    const key = $('api-key').value.trim();
    stop = false;
    $('extract').disabled = true;
    $('library-extract').disabled = true;
    $('cancel').hidden = files.length < 2;
    let completed = 0;
    let failed = 0;
    try {
      for (let index = 0; index < files.length; index++) {
        if (stop) break;
        if (libraryItems.length) {
          try {
            await extractLibrary(files[index].relativePath, files[index].debtId, files[index].direct, model, key);
            completed++;
          } catch (error) {
            failed++;
            message(`${files[index].relativePath}: ${error.message}`, true);
          }
          continue;
        }
        const file = files[index];
        const label = `Extracting ${index + 1} of ${files.length}: ${file.webkitRelativePath || file.name}`;
        message(`${label} — uploading PDF`);
        const form = new FormData();
        form.set('pdf', file, file.name);
        form.set('model', model);
        if (key) form.set('apiKey', key);
        const entry = { id: crypto.randomUUID(), file, finishedAt: Date.now() };
        const progress = new AbortController();
        let nextCheck;
        async function checkProgress() {
          try {
            const response = await fetch(`/api/extract/${entry.id}/progress`,
              { signal: progress.signal, cache: 'no-store' });
            if (response.ok) {
              const { step } = await response.json();
              if (!progress.signal.aborted && step) message(`${label} — ${step}`);
            }
          } catch {
            // A progress request can fail independently of extraction.
          } finally {
            if (!progress.signal.aborted) nextCheck = setTimeout(checkProgress, 750);
          }
        }
        try {
          const pending = request('/api/cfd-review',
            { method: 'POST', body: form, headers: { 'X-Extraction-Run': entry.id } });
          checkProgress();
          entry.data = await pending;
          message(`${label} — result received; saving review in this browser`);
          results.push(entry);
          await save(entry, true);
          show(entry);
          completed++;
        } catch (error) {
          entry.error = error.message;
          failed++;
        } finally {
          progress.abort();
          clearTimeout(nextCheck);
        }
        fileRow(entry);
      }
      const skipped = libraryItems.length - ready.length;
      message(`${stop ? 'Stopped' : 'Finished'}: ${completed} review(s) ready, ${failed} failed${skipped ? `, ${skipped} skipped without a confirmed Debt ID` : ''}.`, failed > 0);
    } finally {
      $('api-key').value = '';
      $('extract').disabled = false;
      $('cancel').hidden = true;
      renderLibrarySelection();
    }
  }

  function show(entry) {
    current = entry;
    editing = null;
    $('row-editor').hidden = true;
    $('review').hidden = false;
    $('review-title').textContent = entry.file.webkitRelativePath || entry.file.name;
    if (pdfUrl) URL.revokeObjectURL(pdfUrl);
    pdfUrl = URL.createObjectURL(entry.file);
    $('source-pdf').src = pdfUrl;
    $('open-source-pdf').href = pdfUrl;
    $('schema-new').checked = true;
    configureSchemaView();
    $('review-json').value = JSON.stringify(entry.data.rawReview, null, 2);
    $('download-sql').disabled = !entry.data.insertsSql;
    render();
    $('review').scrollIntoView({ block: 'start' });
  }

  function render() {
    if (!current) return;
    const { sqlRows, reviewContext, manifest, quoteMismatchCount, invalidEvidencePageCount, ocrPages } = current.data;
    const legacy = $('schema-legacy').checked;
    const names = legacy ? legacyTableNames : archivedReview() ? archivedTableNames : tableNames;
    const rowsByTable = legacy ? current.data.legacyRows : sqlRows;
    const counts = names.map(name => `${name.replace('cfd_', '').replaceAll('_', ' ')}: ${rowsByTable[name].length}`).join(' · ');
    const matches = manifest.calculation_type_matches || reviewContext.calculation_type_matches || [];
    const identified = matches.filter(match => match.code).map(match =>
      `Type ${match.code}${match.status === 'needs_review' ? ' (check)' : ''}`).join(', ');
    $('summary').textContent = `${counts}. Calculation Types: ${identified || 'none identified'}. OCR pages: ${ocrPages.length}. Review issues: ${reviewContext.issues.length}.`;
    const warnings = [];
    if (manifest.unresolved_sql_required.length)
      warnings.push(`${manifest.unresolved_sql_required.length} SQL-required fields remain unresolved (including reviewer-confirmed debt IDs).`);
    if (quoteMismatchCount)
      warnings.push(`${quoteMismatchCount} evidence quotes did not exactly match the prepared source text. Check these against the PDF.`);
    if (invalidEvidencePageCount)
      warnings.push(`${invalidEvidencePageCount} evidence page numbers are outside the source PDF. Correct them against the PDF.`);
    $('warning').textContent = warnings.join(' ');
    $('warning').hidden = !warnings.length;

    $('calculation-types').replaceChildren();
    if (!matches.length) $('calculation-types').textContent = 'No Calculation Type suggestions were recorded for this review.';
    const scheduleByKey = new Map((current.data.rawReview.cfd_schedules || current.data.rawReview.cfd_rate_schedules || [])
      .map(schedule => [schedule.schedule_key, schedule]));
    for (const match of matches) {
      const keys = match.schedule_keys || (match.schedule_key ? [match.schedule_key] : []);
      const item = document.createElement('div');
      item.className = `type-match${match.code ? '' : ' unmatched'}${match.status === 'needs_review' ? ' needs-review' : ''}${match.status === 'conflict' ? ' conflict' : ''}`;
      const heading = document.createElement('strong');
      heading.textContent = match.code
        ? `Type ${match.code}: ${match.description || 'Catalog match'}${match.status === 'needs_review' ? ' · Check' : ''}`
        : match.status === 'conflict' ? 'Conflicting Calculation Type suggestion' : 'No clear Calculation Type';
      const scope = document.createElement('small');
      scope.textContent = `${match.scope === 'document' ? 'Document pairing' : 'Schedule'} · ${keys.map(key => {
        const schedule = scheduleByKey.get(key);
        return schedule?.cfd_area ? `${key} (${schedule.cfd_area})` : key;
      }).join(' + ')}`;
      const reason = document.createElement('div');
      reason.textContent = match.reason || 'No reason supplied.';
      item.append(heading, scope, reason);
      if (match.quote) {
        const quote = document.createElement('small');
        quote.textContent = `Source: ${match.quote}`;
        item.append(quote);
      }
      appendSourcePage(item, match.page);
      $('calculation-types').append(item);
    }

    $('issues').replaceChildren();
    if (!reviewContext.issues.length) $('issues').textContent = 'No model-reported issues.';
    for (const issue of reviewContext.issues) {
      const item = document.createElement('div');
      item.className = 'review-issue';
      const title = document.createElement('strong');
      title.textContent = `${issue.kind || 'Note'}: ${issue.path}${issue.page ? ` · PDF page ${issue.page}` : ''}`;
      const detail = document.createElement('div');
      detail.textContent = issue.detail;
      item.append(title, detail);
      if (issue.quote) {
        const quote = document.createElement('small');
        quote.textContent = issue.quote;
        item.append(quote);
      }
      appendSourcePage(item, issue.page);
      $('issues').append(item);
    }
    $('evidence').replaceChildren();
    for (const evidence of reviewContext.evidence) {
      const item = document.createElement('div');
      item.className = 'review-issue evidence-item';
      const label = document.createElement('strong');
      label.textContent = `${evidence.table_name || 'Source'} · ${evidence.record_key}${evidence.field_name ? ` · ${evidence.field_name}` : ''}${evidence.page ? ` · PDF page ${evidence.page}` : ''}`;
      const quote = document.createElement('div');
      quote.textContent = evidence.quote || 'No quote supplied';
      item.append(label, quote);
      appendSourcePage(item, evidence.page);
      $('evidence').append(item);
    }
    renderTable();
  }

  function configureSchemaView() {
    const legacy = $('schema-legacy').checked;
    const names = legacy ? legacyTableNames : archivedReview() ? archivedTableNames : tableNames;
    $('table-choice').replaceChildren(...names.map(name => new Option(name.replaceAll('_', ' '), name)));
    $('schema-note').textContent = legacy
      ? 'Original two-table draft: cfd_rate_types and cfd_rates. Edits here are saved separately from the Detailed schema.'
      : archivedReview() ? 'Saved six-table review (read only). New extractions use cfd_schedules and cfd_rates.'
        : 'Current two-table review. SQL is a preview.';
    $('download-rows').textContent = legacy ? 'Download legacy rows JSON' : 'Download table rows JSON';
    $('download-json').hidden = legacy;
    $('download-sql').textContent = legacy ? 'Download original-schema inserts.sql' : 'Download inserts.sql';
    $('download-sql').disabled = !(legacy ? current?.data.legacyInsertsSql : current?.data.insertsSql);
    $('advanced-review-json').hidden = legacy;
    $('validate-json').disabled = archivedReview();
  }

  async function switchSchema(legacy) {
    if (!current) return;
    if (legacy && (!current.data.legacyRows || !current.data.legacyInsertsSql)) {
      message('Preparing the legacy projection for this saved review…');
      const entry = current;
      try {
        const normalized = await request('/api/cfd-review/validate', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reviewJson: JSON.stringify(entry.data.rawReview) })
        });
        entry.data.legacyRows = normalized.legacyRows;
        entry.data.legacyInsertsSql = normalized.legacyInsertsSql;
        entry.data.manifest.legacy_table_columns = normalized.manifest.legacy_table_columns;
        await save(entry, false);
      } catch (error) {
        $('schema-new').checked = true;
        message(`Could not prepare the legacy view: ${error.message}`, true);
        return;
      }
      if (current !== entry) return;
      message('Legacy projection ready.');
    }
    configureSchemaView();
    render();
  }

  function appendSourcePage(item, page) {
    if (!Number.isInteger(Number(page)) || Number(page) < 1) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary source-page-link';
    button.textContent = `Show PDF page ${page}`;
    button.addEventListener('click', () => {
      $('source-pdf').src = `${pdfUrl}#page=${Number(page)}`;
      $('source-pdf').scrollIntoView({ block: 'nearest' });
    });
    item.append(button);
  }

  function reviewIdField(tableName, key) {
    if (tableName === 'cfd_schedules' && key === 'schedule_key') return 'cfd_schedule_id';
    if (tableName === 'cfd_rates' && key === 'rate_key') return 'cfd_rate_id';
    if (tableName === 'cfd_rates' && key === 'schedule_key') return 'cfd_schedule_id';
    return null;
  }

  function reviewFieldValue(tableName, index, key, value) {
    const idField = reviewIdField(tableName, key);
    if (idField) return current.data.sqlRows[tableName][index][idField];
    if (tableName === 'cfd_schedules' && key === 'cfd_area')
      return current.data.sqlRows[tableName][index].cfd_area;
    return value;
  }

  function renderTable() {
    if (!current) return;
    editing = null;
    $('row-editor').hidden = true;
    const tableName = $('table-choice').value;
    const legacy = $('schema-legacy').checked;
    // New view edits review rows; legacy view displays the projected insert columns.
    const rows = legacy ? current.data.legacyRows[tableName] : current.data.rawReview[tableName];
    $('table-count').textContent = legacy
      ? `${rows.length} original-schema row(s). Select a row to edit.`
      : `${rows.length} review row(s). IDs shown are temporary; SQL Server assigns final IDs when inserts run. Select a row to edit.`;
    $('table-view').replaceChildren();
    $('download-csv').disabled = false;
    if (!rows.length) return;
    const keys = Object.keys(rows[0]);
    const table = document.createElement('table');
    const head = table.createTHead().insertRow();
    const select = document.createElement('th');
    select.textContent = 'Edit';
    head.append(select);
    for (const key of keys) {
      const header = document.createElement('th');
      header.textContent = legacy || archivedReview() ? key : reviewIdField(tableName, key) || key;
      head.append(header);
    }
    const body = table.createTBody();
    rows.forEach((row, index) => {
      const tr = body.insertRow();
      const action = tr.insertCell();
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'secondary';
      button.textContent = `Row ${index + 1}`;
      button.disabled = archivedReview();
      button.addEventListener('click', () => editRow(tableName, index, legacy));
      action.append(button);
      for (const key of keys) {
        const cell = tr.insertCell();
        const value = legacy || archivedReview() ? row[key] : reviewFieldValue(tableName, index, key, row[key]);
        if (value == null) {
          cell.textContent = 'null';
          cell.className = 'muted-null';
        } else {
          cell.textContent = String(value);
        }
      }
    });
    $('table-view').append(table);
  }

  function editRow(tableName, index, legacy = false) {
    editing = { tableName, index, legacy };
    $('row-editor-title').textContent = `${tableName} · row ${index + 1}`;
    $('row-fields').replaceChildren();
    const row = (legacy ? current.data.legacyRows : current.data.rawReview)[tableName][index];
    for (const [key, value] of Object.entries(row)) {
      const label = document.createElement('label');
      const idField = legacy ? null : reviewIdField(tableName, key);
      label.textContent = idField || key;
      const input = document.createElement('input');
      if (idField) {
        input.value = reviewFieldValue(tableName, index, key, value);
        input.readOnly = true;
        input.title = 'Temporary review ID; SQL Server assigns the final ID on insert.';
      } else {
        input.dataset.field = key;
        input.value = legacy ? value ?? '' : reviewFieldValue(tableName, index, key, value) ?? '';
      }
      if ((legacy ? legacyIntegerFields : integerFields).has(key)) input.inputMode = 'numeric';
      label.append(input);
      $('row-fields').append(label);
    }
    $('row-editor').hidden = false;
    $('row-editor').scrollIntoView({ block: 'nearest' });
  }

  async function validate(review) {
    const legacyDraft = current.data.legacyEdited
      ? { legacyRows: current.data.legacyRows, legacyInsertsSql: current.data.legacyInsertsSql } : null;
    const data = await request('/api/cfd-review/validate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reviewJson: JSON.stringify(review) })
    });
    data.quoteMismatchCount = current.data.quoteMismatchCount;
    data.invalidEvidencePageCount = current.data.invalidEvidencePageCount;
    data.ocrPages = current.data.ocrPages;
    data.verifiedDebtId = current.data.verifiedDebtId;
    data.verifiedSourcePath = current.data.verifiedSourcePath;
    current.data = data;
    if (legacyDraft) Object.assign(current.data, legacyDraft, { legacyEdited: true });
    await save(current, false);
    $('review-json').value = JSON.stringify(data.rawReview, null, 2);
    render();
    message('Validated the two-table review and applied changes.');
  }

  async function validateLegacy(rows) {
    const data = await request('/api/cfd-review/legacy/validate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ legacyJson: JSON.stringify(rows),
        sourceRef: current.data.reviewContext.source_ref || current.file.name })
    });
    Object.assign(current.data, data, { legacyEdited: true });
    await save(current, false);
    render();
    message('Validated and saved the original-schema edits.');
  }

  function renderLibrarySelection() {
    const container = $('library-selection');
    container.replaceChildren();
    const items = [...librarySelection.values()];
    const ready = items.filter(item => item.debtId || item.direct).length;
    const cloudPickerName = $('cloud-picker-name');
    cloudPickerName.textContent = items.length === 1
      ? items[0].relativePath.split('/').at(-1)
      : items.length ? `${items.length} PDFs selected` : 'No PDFs selected';
    cloudPickerName.title = items.length === 1 ? items[0].relativePath : '';
    $('library-extract').disabled = ready === 0 || $('extract').disabled;
    $('library-extract').textContent = ready === 1 ? 'Process 1 PDF'
      : ready ? `Process ${ready} PDFs` : 'Process selected PDFs';
    $('library-selection-status').textContent = items.length
      ? `${items.length} selected · ${ready} ready${items.length > ready ? ` · ${items.length - ready} unmatched or awaiting an ID` : ''}`
      : 'No library PDFs selected.';
    $('selection-summary').textContent = items.length
      ? `${items.length} library PDF${items.length === 1 ? '' : 's'} selected; ${ready} ready to extract.`
      : selectedFiles().length ? `Local PDF: ${selectedFiles()[0].name}`
      : 'Choose a library PDF, a whole folder, or one local PDF.';

    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'library-selection-row';
      const path = document.createElement('span');
      path.textContent = item.relativePath;
      const ids = item.match?.candidateDebtIds ?? [];
      let debtControl;
      if (item.direct && ids.length === 0) {
        debtControl = document.createElement('span');
        debtControl.className = 'muted';
        debtControl.textContent = 'Extract unbound';
      } else {
        const choice = document.createElement('select');
        choice.setAttribute('aria-label', `Debt ID for ${item.relativePath}`);
        choice.add(new Option(item.direct ? 'Extract without Debt ID'
          : ids.length ? 'Choose a Debt ID' : 'No workbook match', ''));
        for (const id of ids) choice.add(new Option(String(id), String(id)));
        choice.value = item.debtId == null ? '' : String(item.debtId);
        choice.disabled = ids.length === 0;
        choice.title = item.debtId ? item.match.matchPaths[item.debtId] ?? '' : '';
        choice.addEventListener('change', () => {
          item.debtId = choice.value ? Number(choice.value) : null;
          choice.title = item.debtId ? item.match.matchPaths[item.debtId] ?? '' : '';
          renderLibrarySelection();
        });
        debtControl = choice;
      }
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'secondary';
      remove.textContent = 'Remove';
      remove.addEventListener('click', () => {
        librarySelection.delete(item.relativePath);
        renderLibrarySelection();
      });
      row.append(path, debtControl, remove);
      container.append(row);
    }
  }

  function addLibraryFile(file, direct = false) {
    if (librarySelection.has(file.relativePath)) {
      if (direct) {
        const selected = librarySelection.get(file.relativePath);
        selected.direct = true;
        selected.debtId = null;
      }
      return;
    }
    $('pdf-files').value = '';
    const ids = file.match?.candidateDebtIds ?? [];
    librarySelection.set(file.relativePath, {
      relativePath: file.relativePath,
      match: file.match,
      debtId: direct ? null : ids.length === 1 ? ids[0] : null,
      direct
    });
  }

  async function browseLibrary(path = '') {
    const data = await request(`/api/library?path=${encodeURIComponent(path)}`);
    libraryDirectory = data.path;
    $('library-path').textContent = `CA / ${path || ''}`;
    $('library-up').disabled = !path;
    const container = $('library-entries');
    container.replaceChildren();
    for (const entry of data.entries) {
      const row = document.createElement('div');
      row.className = 'batch-file';
      const name = document.createElement('span');
      name.textContent = entry.isDirectory ? `📁 ${entry.name}` : entry.name;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'secondary';
      button.textContent = entry.isDirectory ? 'Open' : 'Select PDF';
      button.addEventListener('click', () => {
        if (entry.isDirectory) browseLibrary(entry.relativePath)
          .catch(error => { $('library-status').textContent = error.message; });
        else {
          addLibraryFile(entry);
          renderLibrarySelection();
          $('library-status').textContent = `Selected ${entry.name}. Press ${$('library-extract').textContent} to start, or select more PDFs.`;
        }
      });
      row.append(name, button);
      container.append(row);
    }
    $('library-status').textContent = `${data.entries.length} entries in this folder.`;
  }

  async function addLibraryFolder() {
    $('library-add-folder').disabled = true;
    $('library-status').textContent = 'Finding RMA PDFs beneath this folder…';
    try {
      const data = await request(`/api/library/scan?path=${encodeURIComponent(libraryDirectory)}`);
      const before = librarySelection.size;
      for (const file of data.files) addLibraryFile(file);
      renderLibrarySelection();
      $('library-status').textContent = `Found ${data.files.length} RMA PDF${data.files.length === 1 ? '' : 's'} beneath this folder; added ${librarySelection.size - before}.`;
    } finally {
      $('library-add-folder').disabled = false;
    }
  }

  async function lookupLibraryPath() {
    const path = $('library-filepath').value.trim();
    if (!path) throw new Error('Enter a PDF path in the CA library.');
    $('library-lookup').disabled = true;
    $('library-path-status').textContent = 'Opening PDF path…';
    try {
      const file = await request('/api/library/lookup', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path })
      });
      addLibraryFile(file, true);
      renderLibrarySelection();
      $('library-path-status').textContent = `Selected ${file.relativePath}. Press ${$('library-extract').textContent} to start; a workbook Debt ID is optional.`;
    } finally {
      $('library-lookup').disabled = false;
    }
  }

  async function extractLibrary(relativePath, debtId, direct, model, key) {
    if (!debtId && !direct) throw new Error('Choose a Debt ID before extracting.');
    await restorePromise;
    const name = relativePath.split('/').at(-1);
    const entry = { id: crypto.randomUUID(), finishedAt: Date.now() };
    const label = `Extracting ${relativePath}`;
    message(`${label} — reading library PDF`);
    const response = await fetch(`/api/library/pdf?path=${encodeURIComponent(relativePath)}`);
    if (!response.ok) throw new Error(`Could not read the library PDF (${response.status}).`);
    entry.file = new File([await response.blob()], name, { type: 'application/pdf' });
    const progress = new AbortController();
    let nextCheck;
    async function checkProgress() {
      try {
        const status = await fetch(`/api/extract/${entry.id}/progress`,
          { signal: progress.signal, cache: 'no-store' });
        if (status.ok) {
          const { step } = await status.json();
          if (!progress.signal.aborted && step) message(`${label} — ${step}`);
        }
      } catch {
        // Progress polling is independent of extraction.
      } finally {
        if (!progress.signal.aborted) nextCheck = setTimeout(checkProgress, 750);
      }
    }
    try {
      const pending = request('/api/cfd-review/library', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Extraction-Run': entry.id },
        body: JSON.stringify({ relativePath, debtId, directPath: direct, model, apiKey: key })
      });
      checkProgress();
      entry.data = await pending;
      results.push(entry);
      await save(entry, true);
      fileRow(entry);
      show(entry);
      message(`${label} — review ready.`);
    } finally {
      progress.abort();
      clearTimeout(nextCheck);
    }
  }

  $('extract').addEventListener('click', () => extract().catch(error => message(error.message, true)));
  $('clear-reviews').addEventListener('click', askClearReviews);
  $('cancel-delete-review').addEventListener('click', () => $('delete-review-dialog').close());
  $('delete-review-dialog').addEventListener('close', () => { pendingDelete = null; });
  $('confirm-delete-review').addEventListener('click', async () => {
    const target = pendingDelete;
    $('delete-review-dialog').close();
    if (target === 'all') await clearReviews();
    else if (target) await removeReview(target);
  });
  $('open-library').addEventListener('click', () => {
    $('library-dialog').showModal();
    browseLibrary(libraryDirectory).catch(error => { $('library-status').textContent = error.message; });
  });
  $('close-library').addEventListener('click', () => $('library-dialog').close());
  $('library-extract').addEventListener('click', () => {
    $('library-dialog').close();
    extract().catch(error => message(error.message, true));
  });
  $('library-path-toggle').addEventListener('change', () => {
    const direct = $('library-path-toggle').checked;
    $('library-path-controls').hidden = !direct;
    $('library-folder-controls').hidden = direct;
    if (direct) $('library-filepath').focus();
  });
  $('library-lookup').addEventListener('click', () => lookupLibraryPath()
    .catch(error => { $('library-path-status').textContent = error.message; }));
  $('library-filepath').addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      lookupLibraryPath().catch(error => { $('library-path-status').textContent = error.message; });
    }
  });
  $('library-up').addEventListener('click', () => browseLibrary(libraryDirectory.split('/').slice(0, -1).join('/'))
    .catch(error => { $('library-status').textContent = error.message; }));
  $('library-add-folder').addEventListener('click', () => addLibraryFolder()
    .catch(error => { $('library-status').textContent = error.message; }));
  $('pdf-files').addEventListener('change', () => {
    if (selectedFiles().length) librarySelection.clear();
    renderLibrarySelection();
  });

  $('cancel').addEventListener('click', () => { stop = true; message('Stopping after the current PDF finishes.'); });
  $('table-choice').addEventListener('change', renderTable);
  $('schema-new').addEventListener('change', () => { if ($('schema-new').checked) switchSchema(false); });
  $('schema-legacy').addEventListener('change', () => { if ($('schema-legacy').checked) switchSchema(true); });
  $('cancel-row').addEventListener('click', () => { editing = null; $('row-editor').hidden = true; });
  $('save-row').addEventListener('click', async () => {
    if (!editing || !current) return;
    try {
      const draft = structuredClone(editing.legacy ? current.data.legacyRows : current.data.rawReview);
      const row = draft[editing.tableName][editing.index];
      for (const input of $('row-fields').querySelectorAll('input')) {
        if (input.readOnly) continue;
        const value = input.value.trim();
        const integer = (editing.legacy ? legacyIntegerFields : integerFields).has(input.dataset.field);
        const boolean = !editing.legacy && booleanFields.has(input.dataset.field);
        if (integer && value && !/^-?\d+$/.test(value) && !(input.dataset.field === 'debt_id' && value === '[debt_id_missing]'))
          throw new Error(`${input.dataset.field} must be a whole number.`);
        if (boolean && !['true', 'false'].includes(value.toLowerCase()))
          throw new Error(`${input.dataset.field} must be true or false.`);
        row[input.dataset.field] = boolean ? value.toLowerCase() === 'true'
          : value === '' ? null : integer && value !== '[debt_id_missing]' ? Number(value) : value;
      }
      if (editing.legacy) await validateLegacy(draft);
      else await validate(draft);
    } catch (error) { message(error.message, true); }
  });
  $('validate-json').addEventListener('click', async () => {
    try { await validate(JSON.parse($('review-json').value)); }
    catch (error) { message(error.message, true); }
  });
  $('download-json').addEventListener('click', () => {
    if (current) download(`${current.file.name}.review.json`, JSON.stringify(current.data.rawReview, null, 2), 'application/json');
  });
  $('download-rows').addEventListener('click', () => {
    if (!current) return;
    const legacy = $('schema-legacy').checked;
    const rows = legacy ? current.data.legacyRows : current.data.sqlRows;
    download(`${current.file.name}.${legacy ? 'legacy-rows' : 'sql-rows'}.json`, JSON.stringify(rows, null, 2), 'application/json');
  });
  $('download-sql').addEventListener('click', () => {
    if (!current) return;
    const legacy = $('schema-legacy').checked;
    const sql = legacy ? current.data.legacyInsertsSql : current.data.insertsSql;
    if (sql) download(`${current.file.name}.${legacy ? 'original' : 'detailed'}.inserts.sql`, sql, 'application/sql');
  });
  $('download-csv').addEventListener('click', () => {
    if (!current) return;
    const name = $('table-choice').value;
    const legacy = $('schema-legacy').checked;
    const columns = [...(legacy ? current.data.manifest.legacy_table_columns[name] : current.data.manifest.table_columns[name]), 'source_file_path'];
    const source = current.data.reviewContext.source_ref || current.file.name;
    const rows = (legacy ? current.data.legacyRows[name] : current.data.sqlRows[name])
      .map(row => ({ ...row, source_file_path: source }));
    download(`${current.file.name}.${name}.csv`, csv(rows, columns), 'text/csv');
  });
  restorePromise = restore();
  renderLibrarySelection();
  browseLibrary().catch(error => { $('library-status').textContent = error.message; });
})();
