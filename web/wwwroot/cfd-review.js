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
  let scope = 'cfd-baml:local';
  let current = null;
  let pdfUrl = null;
  let stop = false;
  let editing = null;
  let restorePromise;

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
    const direct = [...$('pdf-files').files].filter(file => file.name.toLowerCase().endsWith('.pdf'));
    const folder = [...folderFiles.values()].filter(({file}) => /(?:rma|farma|sarma).*\.pdf$/i.test(file.name))
    .map(({ file }) => file);
    const seen = new Set();
    return [...direct, ...folder].filter(file => {
      const key = `${file.webkitRelativePath || file.name}:${file.size}:${file.lastModified}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  async function request(url, options) {
    const response = await fetch(url, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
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
    current.data = data;
    await save(current, false);
    $('review-json').value = JSON.stringify(data.rawReview, null, 2);
    render();
    message('Validated the six-table review and applied changes.');
  }

  function renderIntake(){
    const body = $('intake-rows');
    body.replaceChildren();
  for (const [relativePath] of folderFiles){
    const match = scanResults.get(relativePath);
    const ids = match?.candidateDebtIds ?? [];
    const paths = match?.matchPaths ?? match?.workbookPaths ?? {};

    const row = document.createElement('tr');
    const upload = document.createElement('td');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.disabled = ids.length === 0;
    upload.append(checkbox);
    
    const path = document.createElement('td');
    path.textContent = relativePath;
    const status = document.createElement('td');
    status.textContent = !match ? 'Not returned by scan'
    : ids.length === 0 ? 'No matching Debt ID'
    : ids.length === 1 ? 'One candidate'
    : 'Multiple Candidates';

    const candidates = document.createElement('td');
    candidates.textContent = ids.length ? ids.join(', ') : '—'; 
    const storedPaths = document.createElement('td');
    storedPaths.textContent = ids 
    .map(id => `${id}: ${paths[id]} ?? 'Path unavailable'}`)
    .join(' | ') || '-';

    row.append(upload, path, status, candidates, storedPaths);
    body.append(row);
  }
}


  $('extract').addEventListener('click', () => extract().catch(error => message(error.message, true)));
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
})();
