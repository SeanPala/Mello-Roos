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
  const integerFields = new Set(['debt_id', 'rate_type_id', 'initial_roll_year', 'final_roll_year',
    'display_order', 'term', 'escalation_type_id', 'escalation_index_year', 'backup_tax_type_id',
    'min_sqft', 'max_sqft', 'nost_type_id']);
  const booleanFields = new Set(['backup_tax_flag']);
  const longTextFields = new Set(['description', 'class_description', 'max_tax_text',
    'backup_tax_text', 'backup_tax_type_text', 'final_roll_year_text', 'escalation_description']);
  const serverFields = new Set(['created_by', 'created_date', 'modified_by', 'modified_date',
    'verified_by', 'verified_date', 'is_verified', 'row_version']);
  const results = [];
  const librarySelection = new Map();
  let scope = 'cfd-baml:local';
  let current = null;
  let pdfUrl = null;
  let stop = false;
  let pendingReview = null;
  const pendingEdits = new Set();
  let activeCellEdit = null;
  let applyingChanges = false;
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

  const { snapshot, verdict, summarize } = escalationReview;
  function renderWorkspace() {
    const accuracy = location.hash === '#accuracy';
    const settings = location.hash === '#orchestration';
    const resultsPage = !accuracy && !settings;
    for (const link of document.querySelectorAll('#workspace-tabs a')) {
      if (link.hash === (resultsPage ? '#results' : location.hash)) link.setAttribute('aria-current','page');
      else link.removeAttribute('aria-current');
    }
    $('intake').hidden = !resultsPage;
    $('result-rows').hidden = !resultsPage;
    $('review').hidden = !resultsPage || !current;
    $('review-list').hidden = settings;
    $('score-panel').hidden = !accuracy;
    $('export-audit').hidden = !accuracy;
    $('orchestration').hidden = !settings;
    $('list-heading').textContent = accuracy ? 'Escalation accuracy' : 'Extraction results';
  }
  window.addEventListener('hashchange', () => {
    renderWorkspace();
    window.scrollTo(0,0);
  });
  renderWorkspace();

  const selectedModel = () => $('model').value.trim() || $('model').defaultValue;
  function updateModelLabel() {
    $('selected-model').textContent = 'Model · ' + selectedModel();
  }
  $('model').oninput = updateModelLabel;
  $('reset-model').onclick = () => {
    $('model').value = $('model').defaultValue;
    updateModelLabel();
  };
  updateModelLabel();

  let previewGroups = [];
  function previewThreshold() {
    const threshold = $('threshold').valueAsNumber;
    $('threshold-label').value = threshold + '%';
    const total = previewGroups.reduce((n,g) => n + (g.lower >= threshold/100 ? g.count : 0),0);
    $('simulation').textContent = visible.length ?
      `${total} of ${visible.length} filtered RMAs would be eligible for batch approval.` :
      'No matching extractions to preview.';
  }
  $('threshold').oninput = previewThreshold;

  const facets = {
    method: 'Escalation', purpose: 'Levy purpose', areas: 'Areas', classes: 'Classes', basis: 'Tax basis',
    area: 'Zone or area', selectors: 'Rate selector', types: 'Calculation type', check: 'Source check', model: 'Model'
  };
  const values = (e, key) => [].concat(key === 'check' ? e.check : e.prediction[key] ?? 'Unknown');
  const filters = Object.keys(facets).map((key, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    const menu = document.createElement('div');
    menu.className = 'filter-menu';
    menu.popover = 'auto';
    menu.id = 'filter-' + key;
    button.className = 'filter-trigger';
    button.popoverTargetElement = menu;
    const title = document.createElement('strong');
    title.textContent = facets[key];
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.textContent = 'Clear';
    const options = document.createElement('div');
    options.className = 'filter-options';
    menu.append(title, clear, options);
    $('facets').insertBefore(button, $('more-filters'));
    $('facets').append(menu);
    const selected = new Set();
    clear.onclick = () => {
      selected.clear();
      menu.hidePopover();
      refreshScores();
    };
    function position() {
      if (!menu.matches(':popover-open')) return;
      const rect = button.getBoundingClientRect();
      menu.style.left = Math.max(8, Math.min(rect.left, innerWidth - menu.offsetWidth - 12)) + 'px';
      menu.style.top = (innerHeight - rect.bottom < menu.offsetHeight + 10 && rect.top > menu.offsetHeight + 10
        ? rect.top - menu.offsetHeight - 5 : rect.bottom + 5) + 'px';
    }
    menu.ontoggle = () => {
      if (menu.matches(':popover-open')) position();
      else if (index >= 5 && !selected.size && $('more-filters').ariaExpanded !== 'true') button.hidden = true;
    };
    const observer = new ResizeObserver(position);
    observer.observe(button);
    observer.observe(menu);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position);
    return {key, button, menu, options, clear, selected, secondary:index >= 5};
  });
  function matchesFilters(entry, except) {
    return filters.every(({key,selected}) => key === except || !selected.size ||
      values(entry,key).some(value => selected.has(value)));
  }
  function updateFilters(entries) {
    const expanded = $('more-filters').ariaExpanded === 'true';
    // Drop selections that disappeared after a deletion before counting related options.
    for (const {key,selected} of filters) {
      for (const value of selected) {
        if (!entries.some(entry => values(entry,key).includes(value))) selected.delete(value);
      }
    }
    for (const {key,button,menu,options,clear,selected,secondary} of filters) {
      const counts = new Map();
      for (const entry of entries) {
        const matches = matchesFilters(entry,key);
        for (const value of new Set(values(entry,key))) counts.set(value,(counts.get(value) || 0) + Number(matches));
      }
      const choices = [...counts.keys()].sort((a,b) => a.localeCompare(b,undefined,{numeric:true}));
      const first = [...selected][0];
      const label = selected.size ? facets[key] + ' · ' + first + (selected.size>1 ? ' +' + (selected.size-1) : '') : facets[key];
      button.textContent = label;
      button.title = [facets[key], ...selected].join(' · ');
      button.classList.toggle('selected', !!selected.size);
      button.hidden = secondary && !expanded && !selected.size && !menu.matches(':popover-open');
      clear.disabled = !selected.size;
      // Keep the same checkbox focused while its menu is open.
      if (Array.from(options.children).some((row,i) => row.firstChild.value !== choices[i]) ||
          options.childElementCount !== choices.length) {
        options.replaceChildren(...choices.map(value => {
          const row = document.createElement('label');
          const input = document.createElement('input');
          input.type = 'checkbox';
          input.value = value;
          input.onchange = () => {
            if (input.checked) selected.add(value);
            else selected.delete(value);
            refreshScores();
          };
          row.append(input, value, document.createElement('small'));
          return row;
        }));
      }
      for (const row of options.children) {
        const input = row.firstChild;
        input.checked = selected.has(input.value);
        row.lastChild.textContent = counts.get(input.value);
      }
    }
    $('reset-filters').hidden = !filters.some(f => f.selected.size);
  }
  $('more-filters').onclick = () => {
    const button = $('more-filters');
    const expanded = button.ariaExpanded !== 'true';
    button.ariaExpanded = String(expanded);
    button.textContent = expanded ? '− Fewer filters' : '+ More filters';
    refreshScores();
  };
  const percent = n => (100 * n).toFixed(1) + '%';
  let visible = [];
  function refreshScores() {
    const entries = results.filter(e => e.prediction && e.row);
    $('cohorts').hidden = !entries.length;
    $('empty-reviews').hidden = entries.length > 0;
    $('export-audit').disabled = !entries.length;
    previewGroups = [];
    const counts = new Map();
    for (const {prediction: p} of entries) counts.set(p.hash, (counts.get(p.hash) || 0) + 1);
    for (const e of entries) {
      const p = e.prediction;
      e.duplicate = !!p.hash && counts.get(p.hash) > 1;
      e.check = e.duplicate ? 'Duplicate PDF' : p.supported ? 'Page matched' : 'Manual only';
      const revised = e.edited ? (e.revisedMethod ??= snapshot(e.data).method) : null;
      const edit = revised && revised !== p.method ? 'Edited to ' + revised : e.edited ? 'Edited' : '';
      e.badge.textContent = [p.method, e.check, verdict(e), edit].filter(Boolean).join(' · ');
    }
    updateFilters(entries);
    visible = entries.filter(e => {
      e.row.hidden = !matchesFilters(e);
      return !e.row.hidden;
    });
    $('no-matches').hidden = visible.length > 0;
    $('coverage').textContent = `${visible.length} of ${entries.length} completed RMAs · ${visible.filter(e => verdict(e) === 'Batch approved').length} batch approved · ${visible.filter(e => verdict(e) === 'Unsure').length} unsure. Duplicate PDFs are excluded from scores and sampling.`;
    $('sample').disabled = !visible.some(e => !e.duplicate && verdict(e) === 'Unchecked');
    $('scores').replaceChildren();
    const groups = new Map();
    for (const e of visible) {
      const key = JSON.stringify([e.prediction.method, e.check, e.prediction.model]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e);
    }
    for (const group of [...groups.values()].sort((a,b) => b.length - a.length)) {
      const first = group[0], p = first.prediction;
      const {correct, checked, bounds, pending, eligible} = summarize(first.duplicate ? [] : group);
      const row = $('scores').insertRow();
      for (const value of [p.method, first.check, p.model, group.length, pending.length,
        `${correct} / ${checked}`, checked ? percent(correct/checked) : '—',
        bounds ? bounds.map(percent).join(' – ') : '—']) row.insertCell().textContent = value;
      const cell = row.insertCell();
      const targets = pending.filter(e => !e.edited);
      if (bounds && p.supported && !first.duplicate) previewGroups.push({lower:bounds[0], count:targets.length});
      if (!eligible || !targets.length) {
        cell.textContent = !p.supported || first.duplicate ? 'Manual only' : !targets.length ? 'No candidates' : 'More checks needed';
        continue;
      }
      const approve = document.createElement('button');
      approve.textContent = `Approve ${targets.length}`;
      approve.onclick = () => {
        if (!confirm(`Approve escalation only for ${targets.length} unchecked, unedited RMAs in this filtered ${p.method} group?\n${correct}/${checked} correct. Lower bound ${percent(bounds[0])}.\nThis saves decisions in this browser only.`)) return;
        record(targets, 'Batch approved', '', {correct, checked, bounds,
          filters: Object.fromEntries(filters.map(({key,selected}) => [key,[...selected]])),
          sample: group.filter(e => ['Correct','Incorrect'].includes(verdict(e))).map(e => ({id:e.id, revision:e.history.length}))});
      };
      cell.append(approve);
    }
    previewThreshold();
  }

  function renderAudit(entry) {
    const p = entry.prediction;
    $('audit').hidden = !p;
    if (!p) return;
    $('prediction').textContent = `${p.method} · ${p.reason}${entry.edited ? ' Showing the original prediction before edits.' : ''}`;
    $('clauses').replaceChildren();
    for (const [index, rule] of p.rules.entries()) {
      const item = document.createElement('div');
      item.className = 'evidence-item review-issue';
      const title = document.createElement('strong');
      title.textContent = 'Schedule ' + (index + 1) + ' · ' + rule.name;
      item.append(title);
      for (const [field,value] of Object.entries(rule.fields)) {
        const line = document.createElement('div');
        line.textContent = field.slice(11).replaceAll('_', ' ') + ' · ' + value;
        item.append(line);
      }
      for (const a of rule.evidence) {
        const text = document.createElement('div');
        text.textContent = a.quote;
        item.append(text);
        appendSourcePage(item,a.page);
      }
      $('clauses').append(item);
    }
    const last = entry.history?.at(-1);
    $('audit-note').value = last?.note || '';
    $('audit-status').textContent = verdict(entry) + (last ? ' · ' + new Date(last.at).toLocaleString() : '');
  }

  let recording = false;
  async function record(entries, decision, note, evidence) {
    if (recording) return;
    if (decision === 'Incorrect' && !note) {
      $('audit-status').textContent = 'Enter the correct rule or explain the error first.';
      return;
    }
    recording = true;
    const event = {decision, note, at: new Date().toISOString(), reviewer: scope, evidence};
    try {
      await reviewStore.recordChecks(scope, entries.map(e => ({
        id: e.id, prediction: e.prediction, revision: e.history?.length || 0, edited: !!e.edited
      })), event);
      for (const e of entries) (e.history ??= []).push(event);
      refreshScores();
      if (entries.includes(current)) renderAudit(current);
    } catch (error) {
      const msg = 'Decision not saved. Check storage and reload the latest reviews. ' + error.message;
      message(msg, true);
      if (entries.includes(current)) $('audit-status').textContent = msg;
    } finally {
      recording = false;
    }
  }

  for (const button of document.querySelectorAll('[data-verdict]')) {
    button.onclick = () => record([current], button.dataset.verdict, $('audit-note').value.trim());
  }
  $('reset-filters').onclick = () => {
    for (const filter of filters) filter.selected.clear();
    refreshScores();
  };
  $('sample').onclick = () => {
    const pool = visible.filter(e => !e.duplicate && verdict(e) === 'Unchecked');
    if (!pool.length) return;
    if (location.hash === '#accuracy') {
      history.pushState(null,'','#results');
      renderWorkspace();
    }
    show(pool[Math.floor(Math.random()*pool.length)]);
  };
  $('export-audit').onclick = () => download('escalation-reviews.json',
    JSON.stringify(results.filter(e => e.prediction).map(e => ({
      id:e.id, file:e.file.name, finishedAt:e.finishedAt, prediction:e.prediction,
      edited:!!e.edited, history:e.history || []
    })), null, 2), 'application/json');

  function fileRow(entry, restoring = false) {
    if (entry.data?.rawReview?.cfd_schedules) entry.prediction ??= snapshot(entry.data);
    const row = document.createElement('div');
    row.className = 'batch-file';
    entry.row = row;
    const name = document.createElement('span');
    name.textContent = entry.file.webkitRelativePath || entry.file.name;
    const status = document.createElement('span');
    status.className = 'muted';
    const prediction = entry.prediction;
    status.textContent = entry.error ? `Failed: ${entry.error}` : prediction ?
      [prediction.purpose.join(' / '), `Areas · ${prediction.areas}`, `Classes · ${prediction.classes}`,
        prediction.basis.join(' / '), prediction.types.join(' / ')].join('   |   ') : 'Ready for review';
    entry.badge = document.createElement('strong');
    row.append(name, entry.badge, status);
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
    if (!restoring) refreshScores();
    $('clear-reviews').hidden = results.length === 0;
  }

  function closeCurrentReview() {
    pendingReview = null;
    pendingEdits.clear();
    activeCellEdit = null;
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
    $('delete-review-message').textContent = `Remove ${entry.file.name} and its source PDF from this browser?${current?.id === entry.id && pendingEdits.size ? ' Unsaved table changes will be discarded.' : ''}`;
    $('delete-review-dialog').showModal();
  }

  function askClearReviews() {
    if (!results.length) return;
    pendingDelete = 'all';
    $('delete-review-title').textContent = 'Clear all saved reviews?';
    $('delete-review-message').textContent = `Remove all ${results.length} saved reviews and their source PDFs from this browser?${pendingEdits.size ? ' Unsaved table changes will be discarded.' : ''}`;
    $('delete-review-dialog').showModal();
  }

  async function removeReview(entry) {
    try {
      await reviewStore.remove(scope, [entry.id]);
      const index = results.findIndex(result => result.id === entry.id);
      if (index >= 0) results.splice(index, 1);
      entry.row.remove();
      refreshScores();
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
      refreshScores();
      $('batch-files').replaceChildren();
      if (current) closeCurrentReview();
      $('clear-reviews').hidden = true;
      message('Removed all saved reviews and PDFs from this browser.');
    } catch (error) {
      message(`Could not clear the saved reviews: ${error.message}`, true);
    }
  }

  async function save(entry, includeFile, expectedRevision = entry.history?.length || 0) {
    try {
      if (entry.data.rawReview.cfd_schedules) entry.prediction ??= snapshot(entry.data);
      await reviewStore.save(scope, { id: entry.id, data: entry.data, finishedAt: entry.finishedAt,
        prediction: entry.prediction, edited: entry.edited, history: entry.history, expectedRevision },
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
        fileRow(entry, true);
      }
      refreshScores();
      if (results.length) message(`Restored ${results.length} saved review(s) from this browser.`);
    } catch (error) {
      message(`Could not restore saved reviews: ${error.message}`, true);
    }
  }

  let activeRun;

  function interrupt(stopBatch) {
    stop ||= stopBatch;
    if (!activeRun) return;
    activeRun.cancelled = stopBatch ? 'Stopped' : 'Skipped';
    activeRun.controller.abort();
  }

  function duration(ms) {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  }

  function renderSteps(steps) {
    $('steps').replaceChildren(...steps.map(({ step, startedMs }) => {
      const row = document.createElement('li');
      row.textContent = `${duration(startedMs)} · ${step}`;
      return row;
    }).reverse());
  }

  async function processPdf(item, library, model, key, run) {
    const { controller, id } = run;
    const { signal } = controller;
    const endpoint = `/api/extract/${id}`;
    const start = performance.now();
    let lastContact = start;
    let stepStart = start;
    let limit = 300;
    let polling = false;
    let pollTimer;
    let issue;
    const history = [];
    const step = $('run-step');
    step.textContent = library ? 'Downloading library PDF for review' : 'Uploading PDF';
    renderSteps([]);

    function tick() {
      const now = performance.now();
      const age = now - stepStart;
      const offline = polling && now - lastContact > 10000;
      $('run-time').textContent = `${duration(now - start)} total · ${duration(age)} in this step · ${duration(limit * 1000)} limit`;
      $('run-warning').textContent = offline ? 'Progress unavailable. Checking the connection…'
        : age > 30000 ? 'Still waiting for this step to finish. You can stop processing at any time.' : '';
      if ((offline && now - lastContact > 60000) || age > limit * 1000 + 10000) {
        issue = offline ? 'Lost contact with the extractor for 60 seconds. Check your connection and retry.'
          : 'Step exceeded its time limit. Retry this PDF.';
        controller.abort();
      }
    }

    async function poll() {
      try {
        const response = await fetch(endpoint + `/progress?after=${history.length}`, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]), cache: 'no-store'
        });
        if (!response.ok) return;
        const status = await response.json();
        if (!polling || signal.aborted) return;
        lastContact = performance.now();
        if (status.history.length) {
          history.push(...status.history);
          const current = status.history.at(-1);
          stepStart = lastContact - (status.elapsedMs - current.startedMs);
          limit = current.limitSeconds;
          step.textContent = current.step;
          renderSteps(history);
          tick();
        }
      } catch {
        // The clock reports loss of contact independently of the main request.
      } finally {
        if (polling && !signal.aborted) pollTimer = setTimeout(poll, 750);
      }
    }

    tick();
    const clock = setInterval(tick, 1000);
    try {
      const headers = { 'X-Extraction-Run': id };
      let body, file = item;
      if (library) {
        const { relativePath, debtId, direct } = item;
        const pdf = await fetch(`/api/library/pdf?path=${encodeURIComponent(relativePath)}`, { signal });
        if (!pdf.ok) throw new Error(`Could not read library PDF (HTTP ${pdf.status}).`);
        file = new File([await pdf.blob()], relativePath.split('/').at(-1), { type: 'application/pdf' });
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify({ relativePath, debtId, directPath: direct, model, apiKey: key });
        step.textContent = 'Requesting library extraction';
        stepStart = performance.now();
      } else {
        body = new FormData();
        body.set('pdf', file, file.name);
        body.set('model', model);
        if (key) body.set('apiKey', key);
      }
      polling = true;
      lastContact = performance.now();
      const pending = fetch('/api/cfd-review' + (library ? '/library' : ''),
        { method: 'POST', headers, body, signal });
      pollTimer = setTimeout(poll, 200);
      const response = await pending;
      const data = await response.json().catch(() => null);
      signal.throwIfAborted();
      polling = false;
      if (data?.steps) renderSteps(data.steps);
      if (!response.ok || !data?.rawReview)
        throw new Error(data?.error || data?.detail || `${step.textContent} — invalid extractor response (HTTP ${response.status}).`);
      delete data.steps;
      return { id, file, data, finishedAt: Date.now() };
    } catch (error) {
      if (polling && (signal.aborted || error instanceof TypeError)) {
        fetch(endpoint + '/cancel', { method: 'POST', signal: AbortSignal.timeout(5000) }).catch(() => {});
      }
      if (issue || error instanceof TypeError)
        throw new Error(`${step.textContent} — ${issue || error.message}`);
      throw error;
    } finally {
      polling = false;
      clearInterval(clock);
      clearTimeout(pollTimer);
      $('run-warning').textContent = '';
      $('run-time').textContent = duration(performance.now() - start) + ' total';
    }
  }

  async function extract() {
    await restorePromise;
    if ($('extract').disabled) return;
    const libraryItems = [...librarySelection.values()];
    const ready = libraryItems.filter(item => item.debtId || item.direct);
    const library = libraryItems.length > 0;
    const files = library ? ready : selectedFiles();
    if (!files.length) return message(library
      ? 'Select a matching Debt ID in the library picker before extracting.'
      : 'Choose an RMA PDF from the library or your computer.', true);
    const model = selectedModel();
    const key = $('api-key').value.trim();
    stop = false;
    message('');
    $('extract').disabled = $('library-extract').disabled = true;
    $('run-panel').hidden = $('cancel').hidden = false;
    $('run-panel').scrollIntoView({ block: 'nearest' });
    $('cancel').textContent = files.length > 1 ? 'Stop batch' : 'Stop processing';
    $('run-issues').replaceChildren();
    let completed = 0, failed = 0, skipped = 0;
    try {
      for (let index = 0; index < files.length && !stop; index++) {
        const item = files[index];
        const name = library ? item.relativePath : item.name;
        $('run-file').textContent = `PDF ${index + 1} of ${files.length} · ${name}`;
        $('skip').hidden = files.length < 2;
        $('skip').disabled = $('cancel').disabled = false;
        const run = activeRun = { id: crypto.randomUUID(), controller: new AbortController() };
        try {
          const entry = await processPdf(item, library, model, key, run);
          activeRun = null;
          $('skip').disabled = true;
          $('cancel').disabled = index === files.length - 1;
          $('run-step').textContent = 'Saving review in this browser';
          results.push(entry);
          await save(entry, true);
          fileRow(entry);
          if (files.length === 1 && !$('intake').hidden) show(entry);
          completed++;
          $('run-step').textContent = 'Review ready';
        } catch (error) {
          const row = document.createElement('li');
          if (run.cancelled) {
            if (!stop) skipped++;
            row.textContent = `${name} — ${run.cancelled} during ${$('run-step').textContent}`;
          } else {
            failed++;
            row.className = 'error';
            row.textContent = `${name} — ${error.message}`;
          }
          $('run-issues').append(row);
          $('run-step').textContent = run.cancelled || 'Extraction failed';
        } finally {
          activeRun = null;
        }
      }
      const unmatched = libraryItems.length - ready.length;
      message(`${stop ? 'Stopped' : 'Finished'} · ${completed} ready · ${failed} failed · ${skipped} skipped` +
        (unmatched ? ` · ${unmatched} without a confirmed Debt ID` : ''), failed > 0);
    } finally {
      $('api-key').value = '';
      $('extract').disabled = false;
      $('cancel').hidden = $('skip').hidden = true;
      renderLibrarySelection();
    }
  }

  // The editable view uses the same numeric IDs as the table. Keep stored links
  // stable when a reviewer edits other fields or reorders the rows.
  function reviewIds(review, original, editing = false) {
    if (!original.cfd_schedules) return review;
    const result = structuredClone(review);
    const context = result.review_context;
    if (!editing && !Array.isArray(context?.evidence)) return review;
    const schedules = original.cfd_schedules.map(s => s.schedule_key);
    const rates = original.cfd_rates.map(r => r.rate_key);
    function convert(value, keys) {
      const mapped = editing ? keys[value - 1] : keys.indexOf(value) + 1;
      if (!mapped) throw new Error('Unknown review ID. Keep the original Schedule and Rate IDs.');
      return mapped;
    }
    function link(row, key, id, keys) {
      const [from, to] = editing ? [id, key] : [key, id];
      if (!(from in row)) return;
      if (!editing && !keys.includes(row[from])) return;
      row[to] = convert(row[from], keys);
      delete row[from];
    }
    for (const row of [...result.cfd_schedules, ...result.cfd_rates, ...(context.schedule_facts || [])]) {
      link(row, 'schedule_key', 'cfd_schedule_id', schedules);
    }
    for (const row of [...result.cfd_rates, ...(context.rate_facts || []), ...(context.rate_pattern_facts || [])]) {
      link(row, 'rate_key', 'cfd_rate_id', rates);
    }
    for (const a of context.evidence) {
      const isRate = a.table_name === 'cfd_rates';
      if (!editing && !(isRate ? rates : schedules).includes(a.record_key)) continue;
      link(a, 'record_key', isRate ? 'cfd_rate_id' : 'cfd_schedule_id', isRate ? rates : schedules);
    }
    for (const match of context.calculation_type_matches || []) {
      const [from, to] = editing ? ['cfd_schedule_ids','schedule_keys'] : ['schedule_keys','cfd_schedule_ids'];
      if (!Array.isArray(match[from])) continue;
      if (!editing && match[from].some(k => !schedules.includes(k))) continue;
      match[to] = match[from].map(k => convert(k, schedules));
      delete match[from];
    }
    return result;
  }

  function show(entry) {
    if (!finishCellEdit(true)) return;
    if (pendingEdits.size) return message('Apply or discard your table changes before opening another review.', true);
    pendingReview = null;
    pendingEdits.clear();
    activeCellEdit = null;
    current = entry;
    renderAudit(entry);
    $('review').hidden = false;
    $('review-title').textContent = entry.file.webkitRelativePath || entry.file.name;
    if (pdfUrl) URL.revokeObjectURL(pdfUrl);
    pdfUrl = URL.createObjectURL(entry.file);
    $('source-pdf').src = pdfUrl;
    $('open-source-pdf').href = pdfUrl;
    $('schema-new').checked = true;
    configureSchemaView();
    $('review-json').value = JSON.stringify(reviewIds(entry.data.rawReview, entry.data.rawReview), null, 2);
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
    const variant = manifest.variant_identification || reviewContext.variant_identification;
    const identified = matches.filter(match => match.code).map(match =>
      `Type ${match.code}${match.status === 'needs_review' ? ' (check)' : ''}`).join(', ');
    const scheduleIds = new Map((current.data.rawReview.cfd_schedules || []).map((s,i) => [s.schedule_key, i+1]));
    const rateIds = new Map(current.data.rawReview.cfd_rates.map((r,i) => [r.rate_key,i+1]));
    const variantSummary = variant ? ` Rate patterns · ${variant.status.replaceAll('_', ' ')}.` : '';
    $('summary').textContent = `${counts}. Calculation Types: ${identified || 'none identified'}.${variantSummary} OCR pages: ${ocrPages.length}. Review issues: ${reviewContext.issues.length}.`;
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
    if (variant) {
      const item = document.createElement('div');
      item.className = `type-match${variant.status === 'identified' ? '' : ' needs-review'}`;
      const heading = document.createElement('strong');
      heading.textContent = 'Rate patterns by Schedule';
      const components = document.createElement('div');
      for (const part of variant.components || []) {
        const line = document.createElement('div');
        const ids = part.rate_keys.map(k => rateIds.get(k) ?? '?').join(', ');
        const pattern = part.selectors.length ? part.selectors.join(' + ').replaceAll('_',' ') :
          part.valid === false ? 'Unconfirmed selectors' : 'Flat rate';
        line.textContent = `Rates ${ids} · ${pattern} / ${part.charge_basis}` +
          (part.calculation_type_code ? ` · Type ${part.calculation_type_code} candidate` : '');
        components.append(line);
      }
      item.append(heading, components);
      if (variant.status === 'needs_review') {
        const reason = document.createElement('small');
        reason.textContent = variant.reason;
        item.append(reason);
      }
      $('calculation-types').append(item);
    }
    if (!matches.length && !variant) $('calculation-types').textContent = 'No Calculation Type suggestions were recorded for this review.';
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
        return (scheduleIds.get(key) ?? '?') + (schedule?.cfd_area ? ` (${schedule.cfd_area})` : '');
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
      const id = evidence.table_name === 'cfd_rates' ? rateIds.get(evidence.record_key) : scheduleIds.get(evidence.record_key);
      label.textContent = `${evidence.table_name || 'Source'} · ${id ?? '?'}${evidence.field_name ? ` · ${evidence.field_name}` : ''}${evidence.page ? ` · PDF page ${evidence.page}` : ''}`;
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
    if (tableName === 'cfd_rates' && key === 'class_id') return 'class_id';
    if (tableName === 'cfd_rates' && key === 'rate_key') return 'cfd_rate_id';
    if (tableName === 'cfd_rates' && key === 'schedule_key') return 'cfd_schedule_id';
    return null;
  }

  function reviewFieldValue(tableName, index, key, value) {
    const idField = reviewIdField(tableName, key);
    if (idField === 'class_id') return current.data.sqlRows[tableName][index].class_id;
    if (key === 'max_sqft' && (value === 'unlimited' || value === 2147483647)) return 'Unlimited';
    if (idField) return Math.abs(current.data.sqlRows[tableName][index][idField]);
    if (tableName === 'cfd_schedules' && key === 'cfd_area' &&
        !pendingEdits.has(`${tableName}:${index}:${key}`))
      return current.data.sqlRows[tableName][index].cfd_area;
    return value;
  }

  function tableFields(tableName, rows, legacy) {
    if (legacy || archivedReview()) return [...new Set(rows.flatMap(row => Object.keys(row)))];
    const links = tableName === 'cfd_schedules' ? ['schedule_key'] : ['rate_key', 'schedule_key'];
    const columns = (current.data.manifest.table_columns?.[tableName] || [])
      .filter(key => !serverFields.has(key) && !['cfd_schedule_id', 'cfd_rate_id'].includes(key)
        && !(tableName === 'cfd_rates' && key === 'debt_id'));
    return [...new Set([...links, ...columns, ...rows.flatMap(row => Object.keys(row))])];
  }

  function updatePendingActions() {
    const count = pendingEdits.size;
    const dirty = count > 0;
    $('pending-edit-count').textContent = dirty
      ? `${count} unsaved field change${count === 1 ? '' : 's'}.`
      : archivedReview() ? 'Archived review is read-only.'
        : activeCellEdit ? 'Editing a field…' : 'Double-click a field to edit.';
    $('discard-table-changes').hidden = !dirty;
    $('discard-table-changes').disabled = applyingChanges;
    $('apply-table-changes').disabled = applyingChanges || !dirty && !activeCellEdit;
    $('download-csv').disabled = dirty;
    $('download-json').disabled = dirty;
    $('download-rows').disabled = dirty;
    $('download-sql').disabled = dirty || !($('schema-legacy').checked
      ? current.data.legacyInsertsSql : current.data.insertsSql);
    $('validate-json').disabled = dirty || archivedReview();
  }

  function renderCell(cell, tableName, index, key, value, legacy) {
    const locked = !legacy && !archivedReview() && Boolean(reviewIdField(tableName, key));
    const editable = !legacy && !archivedReview() && !locked;
    const shown = legacy || archivedReview() ? value : reviewFieldValue(tableName, index, key, value);
    cell.className = '';
    cell.replaceChildren();
    if (shown == null) {
      cell.textContent = 'null';
      cell.classList.add('muted-null');
    } else {
      cell.textContent = String(shown);
    }
    if (locked) {
      cell.classList.add('locked-cell');
      cell.title = key === 'class_id' ? 'Assigned by class definition in first-appearance order within this Schedule.'
        : 'SQL Server assigns the final ID on insert.';
    } else if (editable) {
      cell.classList.add('editable-cell');
      cell.title = `Double-click to edit ${key}`;
      cell.tabIndex = 0;
      if (pendingEdits.has(`${tableName}:${index}:${key}`)) cell.classList.add('pending-cell');
    }
  }

  function parseCellValue(key, editor) {
    const value = editor.value.trim();
    if (booleanFields.has(key)) {
      if (!['true', 'false'].includes(value)) throw new Error(`${key} must be true or false.`);
      return value === 'true';
    }
    if (!value) return null;
    if (key === 'max_sqft' && value.toLowerCase() === 'unlimited') return 'unlimited';
    if (integerFields.has(key)) {
      if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
        throw new Error(`${key} must be a whole number.`);
      return Number(value);
    }
    return value;
  }

  function finishCellEdit(save) {
    if (!activeCellEdit) return true;
    const { cell, tableName, index, key, editor } = activeCellEdit;
    let value;
    if (save) {
      try { value = parseCellValue(key, editor); }
      catch (error) { message(error.message, true); return false; }
    }
    activeCellEdit = null;
    const path = `${tableName}:${index}:${key}`;
    if (save) {
      const original = current.data.rawReview[tableName][index];
      const baseline = key === 'cfd_area' && tableName === 'cfd_schedules'
        ? current.data.sqlRows[tableName][index].cfd_area : original[key];
      if (value !== baseline) {
        pendingReview ??= structuredClone(current.data.rawReview);
        pendingReview[tableName][index][key] = value;
        pendingEdits.add(path);
      } else {
        if (pendingReview) {
          if (Object.hasOwn(original, key)) pendingReview[tableName][index][key] = original[key];
          else delete pendingReview[tableName][index][key];
        }
        pendingEdits.delete(path);
        if (!pendingEdits.size) pendingReview = null;
      }
    }
    const row = (pendingReview || current.data.rawReview)[tableName][index];
    renderCell(cell, tableName, index, key, row[key], false);
    updatePendingActions();
    return true;
  }

  function beginCellEdit(cell, tableName, index, key) {
    if (applyingChanges) return;
    if (!finishCellEdit(true)) return;
    const row = (pendingReview || current.data.rawReview)[tableName][index];
    const value = reviewFieldValue(tableName, index, key, row[key]);
    let editor;
    if (booleanFields.has(key)) {
      editor = document.createElement('select');
      if (value == null) editor.add(new Option('', ''));
      editor.add(new Option('true', 'true'));
      editor.add(new Option('false', 'false'));
    } else if (longTextFields.has(key)) {
      editor = document.createElement('textarea');
      editor.rows = 2;
    } else {
      editor = document.createElement('input');
      editor.type = 'text';
      if (key === 'max_sqft') editor.placeholder = 'Whole number or Unlimited';
      else if (integerFields.has(key)) editor.inputMode = 'numeric';
      else if (key.includes('rate') || key.includes('qty')) editor.inputMode = 'decimal';
    }
    editor.value = value ?? '';
    editor.setAttribute('aria-label', `${tableName} row ${index + 1} ${key}`);
    cell.classList.add('cell-editing');
    cell.replaceChildren(editor);
    activeCellEdit = { cell, tableName, index, key, editor };
    updatePendingActions();
    editor.addEventListener('blur', () => finishCellEdit(true));
    editor.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        finishCellEdit(false);
        cell.focus();
      } else if (event.key === 'Enter' && (editor.tagName !== 'TEXTAREA' || event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        if (finishCellEdit(true)) cell.focus();
      }
    });
    editor.focus();
    editor.select?.();
  }

  function renderTable() {
    if (!current) return;
    const tableName = $('table-choice').value;
    const legacy = $('schema-legacy').checked;
    const rows = legacy ? current.data.legacyRows[tableName]
      : (pendingReview || current.data.rawReview)[tableName];
    $('table-count').textContent = legacy
      ? `${rows.length} original-schema row(s).`
      : `${rows.length} review row(s). Double-click a field to edit. IDs are local to this review. SQL assigns permanent IDs on insert.`;
    $('table-view').replaceChildren();
    updatePendingActions();
    if (!rows.length) return;
    const keys = tableFields(tableName, rows, legacy);
    const table = document.createElement('table');
    const head = table.createTHead().insertRow();
    for (const key of keys) {
      const header = document.createElement('th');
      header.textContent = legacy || archivedReview() ? key : reviewIdField(tableName, key) || key;
      if (key === 'rate_type_id') header.textContent = 'rate_type_id (levy purpose)';
      head.append(header);
    }
    const body = table.createTBody();
    rows.forEach((row, index) => {
      const tr = body.insertRow();
      for (const key of keys) {
        const cell = tr.insertCell();
        renderCell(cell, tableName, index, key, row[key], legacy);
        if (!legacy && !archivedReview() && !reviewIdField(tableName, key)) {
          cell.addEventListener('dblclick', event => {
            if (event.target === cell) beginCellEdit(cell, tableName, index, key);
          });
          cell.addEventListener('keydown', event => {
            if (event.target === cell && ['Enter', 'F2'].includes(event.key)) {
              event.preventDefault();
              beginCellEdit(cell, tableName, index, key);
            }
          });
        }
      }
    });
    $('table-view').append(table);
  }

  async function validate(review) {
    const entry = current;
    const legacyDraft = current.data.legacyEdited
      ? { legacyRows: current.data.legacyRows, legacyInsertsSql: current.data.legacyInsertsSql } : null;
    const data = await request('/api/cfd-review/validate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reviewJson: JSON.stringify(review) })
    });
    if (current !== entry || recording) throw new Error('Review changed during validation. Retry the edit.');
    data.quoteMismatchCount = current.data.quoteMismatchCount;
    data.invalidEvidencePageCount = current.data.invalidEvidencePageCount;
    data.ocrPages = current.data.ocrPages;
    data.verifiedDebtId = current.data.verifiedDebtId;
    data.verifiedSourcePath = current.data.verifiedSourcePath;
    pendingReview = null;
    pendingEdits.clear();
    activeCellEdit = null;
    current.data = data;
    const revision = current.history?.length || 0;
    current.edited = true;
    current.revisedMethod = snapshot(data).method;
    if (verdict(current) === 'Batch approved') {
      current.history.push({decision:'Unchecked', at:new Date().toISOString(), reviewer:scope, note:'Edited after batch approval.'});
    }
    refreshScores();
    renderAudit(current);
    if (legacyDraft) Object.assign(current.data, legacyDraft, { legacyEdited: true });
    await save(current, false, revision);
    if (current !== entry) return;
    $('review-json').value = JSON.stringify(reviewIds(data.rawReview, data.rawReview), null, 2);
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
    pendingReview = null;
    pendingEdits.clear();
    activeCellEdit = null;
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

  $('cancel').addEventListener('click', () => interrupt(true));
  $('skip').addEventListener('click', () => interrupt(false));
  $('table-choice').addEventListener('change', () => {
    if (!finishCellEdit(true)) {
      $('table-choice').value = activeCellEdit.tableName;
      return;
    }
    renderTable();
  });
  $('schema-new').addEventListener('change', () => { if ($('schema-new').checked) switchSchema(false); });
  $('schema-legacy').addEventListener('change', () => { if ($('schema-legacy').checked) switchSchema(true); });
  $('discard-table-changes').addEventListener('click', () => {
    finishCellEdit(false);
    pendingReview = null;
    pendingEdits.clear();
    renderTable();
    message('Discarded unsaved table changes.');
  });
  $('apply-table-changes').addEventListener('click', async () => {
    if (!finishCellEdit(true) || !pendingReview || !pendingEdits.size) return;
    applyingChanges = true;
    updatePendingActions();
    try { await validate(pendingReview); }
    catch (error) {
      message(error.message, true);
    }
    finally {
      applyingChanges = false;
      updatePendingActions();
    }
  });
  $('validate-json').addEventListener('click', async () => {
    if (pendingEdits.size || activeCellEdit) return message('Apply or discard table changes before validating JSON.', true);
    try { await validate(reviewIds(JSON.parse($('review-json').value), current.data.rawReview, true)); }
    catch (error) { message(error.message, true); }
  });
  window.addEventListener('beforeunload', event => {
    if (!pendingEdits.size && !activeCellEdit) return;
    event.preventDefault();
    event.returnValue = '';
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
