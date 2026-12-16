(() => {
  const $ = (id) => document.getElementById(id);
  const tableNames = [
    'cfd_rate_schedules', 'cfd_rates', 'cfd_rate_terms',
    'cfd_backup_rules', 'cfd_backup_rule_terms', 'cfd_governing_provisions'
  ];
  const integerFields = new Set(['debt_id', 'cfd_rate_type_id', 'initial_roll_year', 'final_roll_year', 'display_order', 'term_order']);
  const results = [];
  const folderFiles = new Map();
  const scanResults = new Map();
  const selectedPaths = new Set();
  const selectedDebtIds = new Map();
  let scope = 'cfd-baml:local';
  let current = null;
  let pdfUrl = null;
  let stop = false;
  let editing = null;
  let restorePromise;
  let libraryDirectory = '';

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
    return [...$('pdf-files').files]
      .filter(file => file.name.toLowerCase().endsWith('.pdf'));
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
    const name = document.createElement('span');
    name.textContent = entry.file.webkitRelativePath || entry.file.name;
    const status = document.createElement('span');
    status.className = 'muted';
    status.textContent = entry.error ? `Failed: ${entry.error}` : 'Ready for review';
    row.append(name, status);
    if (entry.data) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'secondary';
      button.textContent = 'Review';
      button.addEventListener('click', () => show(entry));
      row.append(button);
    }
    $('batch-files').append(row);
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
    const files = selectedFiles();
    if (!files.length) return message('Choose at least one RMA PDF.', true);
    const model = $('model').value.trim() || 'gpt-6-luna';
    const key = $('api-key').value.trim();
    stop = false;
    $('extract').disabled = true;
    $('cancel').hidden = false;
    let completed = 0;
    let failed = 0;
    try {
      for (let index = 0; index < files.length; index++) {
        if (stop) break;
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
      message(`${stop ? 'Stopped' : 'Finished'}: ${completed} review(s) ready, ${failed} failed.`, failed > 0);
    } finally {
      $('api-key').value = '';
      $('extract').disabled = false;
      $('cancel').hidden = true;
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
    $('table-choice').replaceChildren(...tableNames.map(name => new Option(name.replaceAll('_', ' '), name)));
    $('review-json').value = JSON.stringify(entry.data.rawReview, null, 2);
    $('download-sql').disabled = !entry.data.insertsSql;
    render();
    $('review').scrollIntoView({ block: 'start' });
  }

  function render() {
    if (!current) return;
    const { sqlRows, reviewContext, manifest, quoteMismatchCount, invalidEvidencePageCount, ocrPages } = current.data;
    const counts = tableNames.map(name => `${name.replace('cfd_', '').replaceAll('_', ' ')}: ${sqlRows[name].length}`).join(' · ');
    $('summary').textContent = `${counts}. OCR pages: ${ocrPages.length}. Review issues: ${reviewContext.issues.length}.`;
    const warnings = [];
    if (manifest.unresolved_sql_required.length)
      warnings.push(`${manifest.unresolved_sql_required.length} SQL-required fields remain unresolved (including reviewer-confirmed debt IDs).`);
    if (quoteMismatchCount)
      warnings.push(`${quoteMismatchCount} evidence quotes did not exactly match the prepared source text. Check these against the PDF.`);
    if (invalidEvidencePageCount)
      warnings.push(`${invalidEvidencePageCount} evidence page numbers are outside the source PDF. Correct them against the PDF.`);
    $('warning').textContent = warnings.join(' ');
    $('warning').hidden = !warnings.length;

    $('issues').replaceChildren();
    if (!reviewContext.issues.length) $('issues').textContent = 'No model-reported issues.';
    for (const issue of reviewContext.issues) {
      const item = document.createElement('div');
      item.className = 'review-issue';
      const title = document.createElement('strong');
      title.textContent = `${issue.kind}: ${issue.path}${issue.page ? ` · PDF page ${issue.page}` : ''}`;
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
      label.textContent = `${evidence.table_name} · ${evidence.record_key}${evidence.field_name ? ` · ${evidence.field_name}` : ''}${evidence.page ? ` · PDF page ${evidence.page}` : ''}`;
      const quote = document.createElement('div');
      quote.textContent = evidence.quote || 'No quote supplied';
      item.append(label, quote);
      appendSourcePage(item, evidence.page);
      $('evidence').append(item);
    }
    renderTable();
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

  function renderTable() {
    if (!current) return;
    editing = null;
    $('row-editor').hidden = true;
    const tableName = $('table-choice').value;
    // Edit the review rows (temporary keys). CSV/SQL downloads use insert-shaped sqlRows.
    const rows = current.data.rawReview[tableName];
    $('table-count').textContent = `${rows.length} review row(s). Select a row to edit. CSV downloads use insert columns.`;
    $('table-view').replaceChildren();
    $('download-csv').disabled = false;
    if (!rows.length) return;
    const keys = Object.keys(rows[0]);
    const table = document.createElement('table');
    const head = table.createTHead().insertRow();
    const select = document.createElement('th');
    select.textContent = 'Review';
    head.append(select);
    for (const key of keys) {
      const header = document.createElement('th');
      header.textContent = key;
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
      button.addEventListener('click', () => editRow(tableName, index));
      action.append(button);
      for (const key of keys) {
        const cell = tr.insertCell();
        if (row[key] == null) {
          cell.textContent = 'null';
          cell.className = 'muted-null';
        } else {
          cell.textContent = String(row[key]);
        }
      }
    });
    $('table-view').append(table);
  }

  function editRow(tableName, index) {
    editing = { tableName, index };
    $('row-editor-title').textContent = `${tableName} · row ${index + 1}`;
    $('row-fields').replaceChildren();
    const row = current.data.rawReview[tableName][index];
    for (const [key, value] of Object.entries(row)) {
      const label = document.createElement('label');
      label.textContent = key;
      const input = document.createElement('input');
      input.dataset.field = key;
      input.value = value ?? '';
      if (integerFields.has(key)) input.inputMode = 'numeric';
      label.append(input);
      $('row-fields').append(label);
    }
    $('row-editor').hidden = false;
    $('row-editor').scrollIntoView({ block: 'nearest' });
  }

  async function validate(review) {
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
    await save(current, false);
    $('review-json').value = JSON.stringify(data.rawReview, null, 2);
    render();
    message('Validated the six-table review and applied changes.');
  }

  function renderIntake() {
    const body = $('intake-rows');
    const rows = document.createDocumentFragment();

    for (const [relativePath] of folderFiles) {
      const match = scanResults.get(relativePath);
      const ids = match?.candidateDebtIds ?? [];
      const paths = match?.matchPaths ?? match?.workbookPaths ?? {};

      let selectedId = selectedDebtIds.get(relativePath);
      if (!ids.includes(selectedId)) {
        selectedId = ids.length === 1 ? (match.proposedDebtId ?? ids[0]) : null;
        if (selectedId == null) {
          selectedDebtIds.delete(relativePath);
          selectedPaths.delete(relativePath);
        } else {
          selectedDebtIds.set(relativePath, selectedId);
        }
      }

      const row = document.createElement('tr');

      const uploadCell = document.createElement('td');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.disabled = selectedId == null;
      checkbox.checked = selectedPaths.has(relativePath);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) selectedPaths.add(relativePath);
        else selectedPaths.delete(relativePath);
      });
      uploadCell.append(checkbox);

      const pathCell = document.createElement('td');
      pathCell.textContent = relativePath;

      const statusCell = document.createElement('td');
      statusCell.textContent = !match ? 'Not returned by scan'
        : ids.length === 0 ? 'No matching Debt ID'
        : ids.length === 1 ? 'One candidate—confirm with checkbox'
        : 'Choose a Debt ID';

      const candidateCell = document.createElement('td');
      const storedPathCell = document.createElement('td');
      storedPathCell.textContent = selectedId == null
        ? '—'
        : (paths[selectedId] ?? 'Path unavailable');

      if (ids.length > 1) {
        const choice = document.createElement('select');
        choice.add(new Option('Choose a Debt ID', ''));
        for (const id of ids) choice.add(new Option(String(id), String(id)));
        choice.value = selectedId == null ? '' : String(selectedId);

        choice.addEventListener('change', () => {
          const id = choice.value ? Number(choice.value) : null;
          if (id == null) selectedDebtIds.delete(relativePath);
          else selectedDebtIds.set(relativePath, id);

          selectedPaths.delete(relativePath);
          checkbox.checked = false;
          checkbox.disabled = id == null;
          storedPathCell.textContent = id == null
            ? '—'
            : (paths[id] ?? 'Path unavailable');
        });
        candidateCell.append(choice);
      } else {
        candidateCell.textContent = ids.length ? String(ids[0]) : '—';
      }

      row.append(uploadCell, pathCell, statusCell, candidateCell, storedPathCell);
      rows.append(row);
    }

    body.replaceChildren(rows);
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
      if (entry.isDirectory) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'secondary';
        button.textContent = `📁 ${entry.name}`;
        button.addEventListener('click', () => browseLibrary(entry.relativePath)
          .catch(error => { $('library-status').textContent = error.message; }));
        row.append(button);
      } else {
        const name = document.createElement('span');
        name.textContent = entry.name;
        const ids = entry.match?.candidateDebtIds ?? [];
        const choice = document.createElement('select');
        choice.setAttribute('aria-label', `Debt ID for ${entry.name}`);
        choice.add(new Option(ids.length > 1 ? 'Choose a Debt ID' : 'No exact workbook match', ''));
        for (const id of ids) choice.add(new Option(String(id), String(id)));
        if (ids.length === 1) choice.value = String(ids[0]);
        choice.disabled = ids.length === 0;
        const storedPath = document.createElement('small');
        storedPath.className = 'muted';
        const showStoredPath = () => {
          storedPath.textContent = choice.value
            ? entry.match.matchPaths[choice.value] : 'No stored path selected';
        };
        choice.addEventListener('change', showStoredPath);
        showStoredPath();
        const extractButton = document.createElement('button');
        extractButton.type = 'button';
        extractButton.textContent = 'Extract';
        extractButton.disabled = ids.length === 0;
        extractButton.addEventListener('click', async () => {
          extractButton.disabled = true;
          try { await extractLibrary(entry.relativePath, Number(choice.value)); }
          catch (error) { message(error.message, true); }
          finally { extractButton.disabled = ids.length === 0; }
        });
        row.append(name, choice, storedPath, extractButton);
      }
      container.append(row);
    }
    $('library-status').textContent = `${data.entries.length} entries. ${data.lookupSource} path matching.`;
  }

  async function extractLibrary(relativePath, debtId) {
    if (!debtId) throw new Error('Choose a Debt ID before extracting.');
    await restorePromise;
    const model = $('model').value.trim() || 'gpt-6-luna';
    const key = $('api-key').value.trim();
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
        body: JSON.stringify({ relativePath, debtId, model, apiKey: key })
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
      $('api-key').value = '';
    }
  }


  $('extract').addEventListener('click', () => extract().catch(error => message(error.message, true)));
  $('library-up').addEventListener('click', () => browseLibrary(libraryDirectory.split('/').slice(0, -1).join('/'))
    .catch(error => { $('library-status').textContent = error.message; }));
  $('pdf-folder').addEventListener('change', async(event) => {
    const newPaths = [];

    for(const file of event.target.files){
      if (!file.name.toLowerCase().endsWith('.pdf')) continue;

      const relativePath = file.webkitRelativePath;
      if (relativePath){
        folderFiles.set(relativePath,{ file, relativePath });
        newPaths.push(relativePath);
      }
    }

    event.target.value='';
    if(!newPaths.length) return;

    const scan = await request('/api/folder/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: newPaths })
    });

    for (const path of newPaths) scanResults.delete(path);
    for (const file of scan.files ?? []) {
      scanResults.set(file.relativePath, file);
    }
    renderIntake();
    $('scan-status').textContent = `Showing ${folderFiles.size} selected PDF(s).`;


  });

  $('cancel').addEventListener('click', () => { stop = true; message('Stopping after the current PDF finishes.'); });
  $('table-choice').addEventListener('change', renderTable);
  $('cancel-row').addEventListener('click', () => { editing = null; $('row-editor').hidden = true; });
  $('save-row').addEventListener('click', async () => {
    if (!editing || !current) return;
    try {
      const draft = structuredClone(current.data.rawReview);
      const row = draft[editing.tableName][editing.index];
      for (const input of $('row-fields').querySelectorAll('input')) {
        const value = input.value.trim();
        if (integerFields.has(input.dataset.field) && value && !/^-?\d+$/.test(value))
          throw new Error(`${input.dataset.field} must be a whole number.`);
        row[input.dataset.field] = value === '' ? null : integerFields.has(input.dataset.field) ? Number(value) : value;
      }
      await validate(draft);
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
    if (current) download(`${current.file.name}.sql-rows.json`, JSON.stringify(current.data.sqlRows, null, 2), 'application/json');
  });
  $('download-sql').addEventListener('click', () => {
    if (current?.data?.insertsSql)
      download(`${current.file.name}.inserts.sql`, current.data.insertsSql, 'application/sql');
  });
  $('download-csv').addEventListener('click', () => {
    if (!current) return;
    const name = $('table-choice').value;
    const columns = [...current.data.manifest.table_columns[name], 'source_file_path'];
    const source = current.data.reviewContext.source_ref || current.file.name;
    const rows = current.data.sqlRows[name].map(row => ({ ...row, source_file_path: source }));
    download(`${current.file.name}.${name}.csv`, csv(rows, columns), 'text/csv');
  });
  restorePromise = restore();
  browseLibrary().catch(error => { $('library-status').textContent = error.message; });
})();
