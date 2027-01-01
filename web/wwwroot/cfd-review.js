(async () => {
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
  const hiddenScheduleFields = new Set(['backup_tax_type_id', 'backup_tax_type_text']);
  const serverFields = new Set(['created_by', 'created_date', 'modified_by', 'modified_date',
    'verified_by', 'verified_date', 'is_verified', 'row_version']);
  const results = [];
  const shared = reviewHistory.enabled;
  let jsonDirty = false;
  const isDirty = () => !!(pendingEdits.size || activeCellEdit || jsonDirty || applyingChanges);
  const librarySelection = new Map();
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
    const url = URL.createObjectURL(content instanceof Blob ? content : new Blob([content], { type }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }

  function exportSql(runs, title) {
    return sqlPreview.open({runs, title, api:reviewHistory.api, dirty:isDirty, download});
  }
  const savedRun = entry => ({...entry.run, head:entry.version.id});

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
    return [...$('pdf-files').files].filter(file => /\.pdf$/i.test(file.name));
  }

  async function request(url, options) {
    const response = await fetch(url, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || data.detail || `Request failed (${response.status})`);
    return data;
  }

  // A deep link requests history. Wait for the account before wiring any
  // editor controls or reading data from either storage mode.
  const toggle = $('history-switch');
  const account = await request('/api/me', {cache:'no-store'}).catch(() => null);
  toggle.hidden = !shared;
  if (typeof account?.requireLogin !== 'boolean' || (account.requireLogin && !account.name)) {
    message('Could not verify your account. Reload this page to try again.', true);
    return;
  }
  $('admin-link').hidden = account.admin !== true;
  if (shared && account.historyEnabled !== true) {
    message('Shared history is unavailable for this account. Choose Browser reviews to continue.', true);
    return;
  }
  if (!shared && account.historyEnabled === true) {
    toggle.href = '/cfd-review.html?history=1';
    toggle.textContent = 'Open shared history';
    toggle.hidden = false;
  }
  const scope = `cfd-baml:${account.name || 'local'}`;
  document.querySelector('main.cfd-page').removeAttribute('data-checking-access');
  message('');

  const { snapshot, methodGroup, methodLabel, verdict, summarize, allocationLabels, filterValues, evaluateRule, reviewStatus,
    defaultRules, sampleable, knownOriginal } = escalationReview;
  if (shared) {
    $('settings-tab').href = $('selected-model').href = '#workflows';
    $('settings-tab').textContent = 'Workflows';
    $('back-to-extraction').textContent = 'Back to new extraction';
    $('score-panel').append($('approval-preview'));
    $('view-accuracy').hidden = true;
    $('multiple-choice').hidden = false;
  }
  function renderWorkspace() {
    if (shared && location.hash === '#orchestration')
      history.replaceState(history.state, '', '#workflows');
    const accuracy = location.hash === '#accuracy';
    const settings = location.hash === $('settings-tab').hash;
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
    if (shared) reviewHistory.workspace();
  }
  window.addEventListener('hashchange', () => {
    renderWorkspace();
    refreshScores();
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
    method: 'Escalation', allocation: 'Parcel allocation', purpose: 'Levy purpose', areas: 'Areas', classes: 'Classes', basis: 'Tax basis',
    area: 'Zone or area', selectors: 'Rate selector', types: 'Calculation type', check: 'Source check', model: 'Model'
  };
  const includeMixed = document.createElement('input');
  includeMixed.id = 'include-mixed-methods';
  includeMixed.type = 'checkbox';
  includeMixed.autocomplete = 'off';
  includeMixed.onchange = refreshScores;
  const displayValues = (entry,key) => filterValues(entry,key,includeMixed.checked);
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
    menu.append(title, clear);
    if (key === 'method') {
      const label = document.createElement('label');
      label.className = 'mixed-methods';
      label.append(includeMixed, 'Include matches within Mixed RMAs');
      menu.append(label);
    }
    menu.append(options);
    $('facets').insertBefore(button, $('more-filters'));
    $('facets').append(menu);
    const selected = new Set();
    clear.onclick = () => {
      selected.clear();
      if (key === 'method') includeMixed.checked = false;
      menu.hidePopover();
      refreshScores();
    };
    function position() {
      if (!menu.matches(':popover-open')) return;
      const rect = button.getBoundingClientRect();
      menu.style.left = Math.max(8, Math.min(rect.left, innerWidth - menu.offsetWidth - 12)) + 'px';
      const top = innerHeight - rect.bottom < menu.offsetHeight + 10 && rect.top > menu.offsetHeight + 10
        ? rect.top - menu.offsetHeight - 5 : rect.bottom + 5;
      menu.style.top = Math.max(8,Math.min(top,innerHeight - menu.offsetHeight - 8)) + 'px';
    }
    menu.ontoggle = () => {
      if (menu.matches(':popover-open')) position();
      else if (index >= 6 && !selected.size && $('more-filters').ariaExpanded !== 'true') button.hidden = true;
    };
    const observer = new ResizeObserver(position);
    observer.observe(button);
    observer.observe(menu);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position);
    return {key, button, menu, options, clear, selected, secondary:index >= 6};
  });
  function matchesFilters(entry, except) {
    return filters.every(({key,selected}) => key === except || !selected.size ||
      displayValues(entry,key).some(value => selected.has(value)));
  }
  function updateFilters(entries, all = entries) {
    const expanded = $('more-filters').ariaExpanded === 'true';
    // Drop selections that disappeared after a deletion before counting related options.
    for (const {key,selected} of filters) {
      // A zero-count method stays selected when the last Mixed match disappears.
      if (key === 'method') continue;
      for (const value of selected) {
        if (!all.some(entry => displayValues(entry,key).includes(value))) selected.delete(value);
      }
    }
    for (const {key,button,menu,options,clear,selected,secondary} of filters) {
      const counts = new Map();
      for (const value of selected) counts.set(value,0);
      for (const entry of entries) {
        const matches = (location.hash === '#accuracy' || inQueue(entry)) && matchesFilters(entry,key);
        for (const value of new Set(displayValues(entry,key))) counts.set(value,(counts.get(value) || 0) + Number(matches));
      }
      const choices = key === 'allocation' ? [...allocationLabels.values()] :
        key === 'method' ? escalationReview.methodOrder :
        [...counts.keys()].sort((a,b) => a.localeCompare(b,undefined,{numeric:true}));
      const first = [...selected][0];
      const label = selected.size ? facets[key] + ' · ' + first + (selected.size>1 ? ' +' + (selected.size-1) : '') : facets[key];
      button.textContent = label;
      const expandedMethods = key === 'method' && includeMixed.checked;
      button.title = [facets[key], ...selected, ...(expandedMethods ? ['Includes matches within Mixed RMAs'] : [])].join(' · ');
      button.classList.toggle('selected', !!selected.size || expandedMethods);
      button.hidden = secondary && !expanded && !selected.size && !menu.matches(':popover-open');
      clear.disabled = !selected.size && !expandedMethods;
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
        row.lastChild.textContent = counts.get(input.value) || 0;
        if (key === 'allocation') input.disabled = !counts.has(input.value);
      }
    }
    $('reset-filters').hidden = !includeMixed.checked && !filters.some(f => f.selected.size);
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
  let rules = defaultRules();
  const ruleKey = () => scope + ':optional-escalation-v1';
  const selectedFilters = () => Object.fromEntries(filters.filter(f => f.selected.size)
    .map(f => [f.key, [...f.selected].sort()]));
  const describeFilters = criteria => Object.entries(criteria)
    .map(([key,choices]) => (key === 'originalMethod' ? 'Original escalation subtype' : facets[key]) + ' · ' + choices.join(' or ')).join(' / ');
  const sameFilters = (a,b) => JSON.stringify(a) === JSON.stringify(b);
  const accuracyText = score => score.checked ?
    `${score.correct}/${score.checked} correct (${percent(score.correct / score.checked)}) · 95% lower bound ${percent(score.bounds[0])}` :
    'No definitive manual checks';
  function changeRules(next) {
    try {
      localStorage.setItem(ruleKey(), JSON.stringify(next));
    } catch {
      $('rule-error').textContent = 'Could not save the rules. Check browser storage.';
      $('rule-error').hidden = false;
      return;
    }
    rules = next;
    $('rule-error').hidden = true;
    refreshScores();
  }
  function loadRules() {
    try {
      const stored = localStorage.getItem(ruleKey());
      if (stored === null) {
        rules = defaultRules();
        return;
      }
      const parsed = JSON.parse(stored);
      if (!Array.isArray(parsed) || !parsed.every(rule =>
        (rule.minimum === null || Number.isInteger(rule.minimum) && rule.minimum >= 1 && rule.minimum <= 99) &&
        Object.keys(rule.filters).length && Object.entries(rule.filters).every(([key, choices]) =>
          (key === 'originalMethod' || Object.hasOwn(facets,key)) && Array.isArray(choices) && choices.length && choices.every(c => typeof c === 'string'))))
        throw new Error('Invalid rules');
      rules = parsed.map(escalationReview.restoreRule);
    } catch {
      rules = [];
      $('rule-error').textContent = 'Could not read saved rules. Optional review is disabled until rules are saved.';
      $('rule-error').hidden = false;
    }
  }

  window.addEventListener('storage', event => {
    if (event.key !== ruleKey()) return;
    loadRules();
    refreshScores();
  });

  function draftRule() {
    return {groupedMethods:true, filters: selectedFilters(), minimum: $('rule-mode').value === 'always' ? null : $('rule-minimum').valueAsNumber};
  }
  function previewRule() {
    const rule = draftRule();
    const selected = Object.keys(rule.filters).length > 0;
    const valid = rule.minimum === null || Number.isInteger(rule.minimum) && rule.minimum >= 1 && rule.minimum <= 99;
    $('minimum-label').hidden = rule.minimum === null;
    $('save-rule').disabled = !valid || !selected;
    $('save-rule').textContent = rules.some(r => sameFilters(r.filters, rule.filters)) ? 'Update filter rule' : 'Save filter rule';
    // Preview the same population and method semantics as the saved rule.
    const score = evaluateRule(results.filter(e => e.prediction && e.row), rule);
    $('rule-preview').textContent = !selected ? 'Select at least one filter to create or update a rule.' :
      !valid ? 'Enter a whole percentage from 1 to 99.' :
      `${describeFilters(rule.filters)} · ${score.count} RMAs · ${accuracyText(score)} · ${score.active ? score.targets.length + ' optional now' : 'Below threshold'}`;
  }
  $('rule-mode').onchange = $('rule-minimum').oninput = previewRule;
  $('save-rule').onclick = () => {
    const rule = draftRule();
    changeRules([...rules.filter(r => !sameFilters(r.filters, rule.filters)), rule]);
  };
  function applyRules(entries) {
    for (const e of entries) e.optionalRule = null;
    $('saved-rules').replaceChildren();
    $('rule-count').textContent = '(' + rules.length + ')';
    for (const rule of rules) {
      const score = evaluateRule(entries, rule);
      for (const e of score.targets) e.optionalRule ??= rule;
      const row = document.createElement('div');
      row.className = 'row';
      const label = document.createElement('span');
      label.textContent = describeFilters(rule.filters);
      const status = document.createElement('small');
      status.textContent = [rule.minimum === null ? 'Always' : 'Minimum ' + rule.minimum + '%',
        accuracyText(score), score.active ? score.targets.length + ' optional' : 'Paused'].join(' · ');
      label.append(status);
      const remove = document.createElement('button');
      remove.className = 'secondary';
      remove.textContent = 'Remove';
      remove.onclick = () => changeRules(rules.filter(r => r !== rule));
      row.append(label,remove);
      $('saved-rules').append(row);
    }
    if (current?.prediction) showReviewRequirement(current);
    for (const e of entries) {
      const status = reviewStatus(e,e.optionalRule);
      e.queue = status === 'Reviewed' ? 'reviewed' : e.optionalRule ? 'optional' : 'required';
      const revised = e.edited ? (e.revisedMethod ??= methodGroup(snapshot(e.data))) : null;
      const edit = revised && revised !== methodGroup(e.prediction) ? 'Edited to ' + revised : e.edited ? 'Edited' : '';
      const flag = e.prediction.allocation === allocationLabels.get('all') ? 'Parcel allocation required' : '';
      const hold = shared && reviewHistory.held(e.run) ? 'SQL on hold' : '';
      e.badge.textContent = [hold, isApproved(e) ? 'Result approved' : '', debtLabel(e.data), e.data.debtWarning ? 'Check Debt IDs' : '', flag, methodLabel(e.prediction), e.check, verdict(e) === 'Unchecked' ? status : verdict(e), edit]
        .filter(Boolean).join(' · ');
      e.badge.title = e.optionalRule ? describeFilters(e.optionalRule.filters) : e.prediction.reason || '';
    }
  }

  function missingRows(data) {
    if (!data?.validationError) return '';
    const review = data.pendingCorrection ?? data.rawReview;
    const missing = [];
    if (!review?.cfd_schedules?.length) missing.push('schedules');
    if (!review?.cfd_rates?.length) missing.push('rates');
    return missing.length ? 'No ' + missing.join(' or ') + ' extracted' : '';
  }

  function inQueue(entry) {
    const queue = $('queue').value;
    if (queue === 'approved') return isApproved(entry);
    if (queue === 'debt') return !!entry.prediction && (!!entry.data.debtWarning || !assignedDebt(entry.data));
    if (queue === 'all') return true;
    if (!queue) return entry.queue !== 'aside';
    if (queue === 'withRows') return !!entry.prediction || entry.queue === 'draft';
    return queue === 'complete' ? !!entry.prediction : entry.queue === queue;
  }
  function inView(entry) {
    if (!shared) return true;
    if (location.hash === '#needs') return reviewHistory.inOverview(entry.run);
    return !['','#results'].includes(location.hash) || entry.run.batch === reviewHistory.activeBatch();
  }
  let shownEntries = [];
  $('filtered-sql').onclick = () => exportSql(shownEntries.map(savedRun), 'Filtered results');
  function updateQueue() {
    const selected = visible.filter(inQueue);
    for (const e of visible) e.row.hidden = !inQueue(e);
    let missing = 0, aside = 0;
    const filtered = filters.some(f => f.selected.size);
    for (const e of results) {
      if (e.prediction || !e.row) continue;
      if (!inView(e)) {e.row.hidden = true; continue;}
      const reason = missingRows(e.data);
      e.queue = reason ? (e.data.setAside ? 'aside' : 'missing') : e.data?.validationError ? 'draft' : 'required';
      if (e.queue === 'missing') missing++;
      if (e.queue === 'aside') aside++;
      e.badge.textContent = e.queue === 'aside' ? 'Set aside' : '';
      // Prediction filters cannot match incomplete records. Explicit draft queues ignore them.
      e.row.hidden = !inQueue(e) || (filtered && ['', 'withRows', 'all'].includes($('queue').value));
    }
    // Preserve the same order and membership for counts, export and the visible list.
    shownEntries = results.filter(e => e.row && !e.row.hidden);
    const shown = shownEntries.length;
    if (shared) {
      reviewHistory.updateOverview(results,shownEntries);
      $('filtered-sql').hidden = false;
      $('filtered-sql').textContent = 'Download filtered SQL · ' + shown;
      $('filtered-sql').disabled = !shown || isDirty();
    }
    const draftsOnly = ['missing', 'draft', 'aside'].includes($('queue').value);
    $('queue-count').textContent = `${shown} shown · ${missing} missing rows · ${aside} set aside` +
      (filtered && draftsOnly ? ' · Extraction filters apply only to completed results' : '');
    $('no-matches').hidden = location.hash === '#accuracy' ? visible.length > 0 : shown > 0;
    if (shared) $('no-matches').textContent = 'No matching RMAs. Check the batch selection, search, filters and review queue.';
    $('sample').disabled = !(location.hash === '#accuracy' ? visible : selected).some(sampleable);
    updateNextReview();
  }
  $('queue').onchange = refreshScores;

  const scoreGroup = e => JSON.stringify([methodGroup(e.prediction), e.check, e.prediction.model,
    e.run?.engine, e.run?.configuration]);
  function refreshScores() {
    if (shared && current && !inView(current) && !isDirty()) closeCurrentReview();
    const all = results.filter(e => e.prediction && e.row);
    const entries = all.filter(inView);
    const overview = shared && location.hash === '#needs';
    $('cohorts').hidden = !entries.length && !(overview && all.length);
    $('empty-reviews').hidden = overview ? results.length > 0 : results.some(inView);
    if (shared) $('empty-reviews').textContent = overview ? 'No results have been saved yet.' : 'No saved results in this selection.';
    $('export-audit').disabled = !all.length;
    previewGroups = [];
    const counts = new Map();
    for (const e of results) {
      const hash = e.run?.pdf || e.prediction?.hash;
      if (hash && !e.data?.validationError) counts.set(hash, (counts.get(hash) || 0) + 1);
    }
    for (const e of all) {
      if (!inView(e)) e.row.hidden = true;
      const p = e.prediction;
      e.duplicate = !!p.hash && counts.get(p.hash) > 1;
      e.check = outputGroup(e) ? 'Split result' : e.duplicate ? 'Duplicate PDF' : !knownOriginal(e) ? 'Original unverified' :
        p.supported ? 'Page matched' : 'Page not verified';
    }
    applyRules(all);
    $('queue-bar').hidden = overview ? !results.length : !results.some(inView);
    updateFilters(entries,all);
    visible = entries.filter(e => {
      e.row.hidden = !matchesFilters(e);
      return !e.row.hidden;
    });
    $('no-matches').hidden = visible.length > 0;
    $('coverage').textContent = `${visible.length} of ${entries.length} completed results · ${visible.filter(e => verdict(e) === 'Batch approved').length} batch approved · ${visible.filter(e => verdict(e) === 'Unsure').length} unsure. Duplicate PDFs and unverified originals are excluded from scores and sampling.`;
    previewRule();
    updateQueue();
    $('scores').replaceChildren();
    const groups = new Map();
    for (const e of visible) {
      const key = scoreGroup(e);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e);
    }
    for (const group of [...groups.values()].sort((a,b) => b.length - a.length)) {
      const first = group[0], p = first.prediction;
      const {correct, checked, bounds, pending, sample, targets, eligible} = summarize(group);
      const row = $('scores').insertRow();
      const version = first.run?.configuration || first.run?.engine;
      const model = version ? p.model + ' · ' + version.slice(0,10) : p.model;
      if (version) row.title = [first.run.engine,first.run.configuration].filter(Boolean).join(' · ');
      for (const value of [methodGroup(p), first.check, model, group.length, pending.length, group.filter(e => e.optionalRule).length,
        `${correct} / ${checked}`, checked ? percent(correct/checked) : '—',
        bounds ? bounds.map(percent).join(' – ') : '—']) row.insertCell().textContent = value;
      const cell = row.insertCell();
      if (bounds && p.supported && knownOriginal(first)) previewGroups.push({lower:bounds[0], count:targets.length});
      if (!eligible || !targets.length) {
        cell.textContent = !p.supported || !knownOriginal(first) ? 'No batch approval' : !targets.length ? 'No candidates' : 'More checks needed';
        continue;
      }
      const approve = document.createElement('button');
      approve.textContent = `Approve ${targets.length}`;
      const evidence = {correct, checked, bounds, filters:selectedFilters(), rules, population:group.map(e=>e.id),
        sample:sample.map(e => shared ?
          {id:e.id,revision:e.run.versions[0].id,head:e.version.id,count:e.originalHistory.length} :
          {id:e.id,revision:e.history.length})};
      approve.onclick = () => {
        if (!confirm(`Approve escalation only for ${targets.length} unchecked, unedited RMAs in this filtered ${methodGroup(p)} group?\n${correct}/${checked} correct. Lower bound ${percent(bounds[0])}.\n${shared ? 'This saves shared decisions for these revisions.' : 'This saves decisions in this browser only.'}`)) return;
        record(targets, 'Batch approved', '', evidence);
      };
      cell.append(approve);
    }
    previewThreshold();
  }

  function showReviewRequirement(entry) {
    $('review-requirement').textContent = entry.optionalRule
      ? 'Review optional · ' + describeFilters(entry.optionalRule.filters)
      : reviewStatus(entry, null);
  }

  function renderAudit(entry) {
    const revised = shared && entry.edited && entry.prediction;
    const p = revised ? snapshot(entry.data) : entry.prediction;
    $('audit').hidden = !p;
    if (!p) return;
    const note = revised ? ' This check covers only the displayed revision. It will not change original accuracy.'
      : entry.originalDraft ? ' Showing the first validated correction. Check the original draft for model values.'
      : entry.edited ? ' Showing the original prediction before edits.' : '';
    if (shared) $('audit').querySelector('p.muted').textContent =
      'Compare this saved revision with the PDF for every Schedule, including exceptions. Record the actual rule for a mismatch.';
    showReviewRequirement(entry);
    $('prediction').textContent = `${methodLabel(p)} · ${p.reason}${note}`;
    $('clauses').replaceChildren();
    for (const [index, rule] of p.rules.entries()) {
      const item = document.createElement('div');
      item.className = 'evidence-item review-issue';
      const title = document.createElement('strong');
      title.textContent = 'Schedule ' + (index + 1) + ' · ' + rule.name +
        (rule.indexType && rule.indexType !== rule.name ? ' · ' + rule.indexType : '');
      item.append(title);
      for (const [field,value] of Object.entries(rule.fields)) {
        const line = document.createElement('div');
        line.textContent = field.slice(11).replaceAll('_', ' ') + ' · ' + value;
        item.append(line);
      }
      if (rule.basis) {
        const source = document.createElement('small');
        source.textContent = [rule.basis === 'inferred' ? 'Inferred' : 'Explicit', rule.justification]
          .filter(Boolean).join(' · ');
        item.append(source);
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
    for (const button of document.querySelectorAll('#audit [data-verdict]:not([data-verdict="Unchecked"])')) {
      button.setAttribute('aria-pressed', String(button.dataset.verdict === verdict(entry)));
      button.classList.toggle('secondary', verdict(entry) !== 'Unchecked' || button.dataset.verdict !== 'Correct');
    }
    failedCheck = null;
    updateNextReview();
  }

  let recording = false;
  let advancing = false;
  let failedCheck = null;
  function remainingReviews() {
    // Incorrect and Unsure stay in Needs review for follow-up, but have already
    // been checked. Look past them and wrap once to earlier unchecked matches.
    const queue = $('queue').value === 'optional' ? 'optional' : 'required';
    const index = results.findIndex(e => e.id === current.id);
    let next, count = 0;
    for (let i = 1; i <= results.length; i++) {
      const e = results[(index + i) % results.length];
      if (e.id === current.id || !e.prediction || e.queue !== queue || verdict(e) !== 'Unchecked' ||
          !inQueue(e) || !matchesFilters(e) || (shared && !reviewHistory.inReviewScope(e.run))) continue;
      next ??= e;
      count++;
    }
    return {next, count};
  }
  function updateNextReview() {
    const ready = current?.prediction && verdict(current) !== 'Unchecked' && current !== failedCheck;
    $('review-advance').hidden = !ready;
    const button = $('next-review');
    if (!ready) {
      button.disabled = true;
      return;
    }
    const {next, count} = remainingReviews();
    const noteChanged = $('audit-note').value.trim() !== (current.history.at(-1)?.note || '').trim();
    const status = advancing ? 'Opening next review…' : recording ? 'Saving…' :
      isDirty() ? 'Apply or discard your edits first.' :
      noteChanged ? 'Select a verdict to save your note.' :
      count ? count + ' unchecked in this queue' : 'No more unchecked matches.';
    if ($('next-review-status').textContent !== status) $('next-review-status').textContent = status;
    button.disabled = !next || recording || advancing || isDirty() || noteChanged;
    return next;
  }
  function updateCheckActions() {
    for (const button of document.querySelectorAll('#audit [data-verdict]')) button.disabled = recording || advancing;
    $('audit-note').readOnly = recording || advancing;
    updateNextReview();
  }
  $('audit-note').oninput = updateNextReview;
  $('next-review').onclick = async () => {
    const next = updateNextReview();
    if ($('next-review').disabled) return;
    const origin = current;
    advancing = true;
    updateCheckActions();
    try {
      if (shared) {
        const opened = await reviewHistory.open(next.id,null,{
          remember:false,
          canAdvance:() => current === origin && !$('review').hidden && remainingReviews().next?.id === next.id
        });
        if (!opened) return;
      } else show(next);
      $('review-title').focus({preventScroll:true});
      $('review-title').scrollIntoView({block:'start'});
    } catch (error) {
      if (current === origin) $('audit-status').textContent = 'Could not open the next review. ' + error.message;
    } finally {
      advancing = false;
      updateCheckActions();
    }
  };
  async function record(entries, decision, note, evidence) {
    if (recording || advancing || applyingChanges) return;
    if (shared && isDirty()) return message('Save or discard pending changes before checking this revision.', true);
    if (decision === 'Incorrect' && !note) {
      $('audit-status').textContent = 'Enter the correct rule or explain the error first.';
      failedCheck = current;
      updateNextReview();
      $('audit-note').focus();
      return;
    }
    const moveToAction = entries.includes(current) && $('audit').contains(document.activeElement);
    recording = true;
    updateCheckActions();
    const event = {decision, note, at: new Date().toISOString(), reviewer: scope, evidence};
    try {
      if (shared) {
        const displayed = results.find(e => e.id === entries[0].id);
        const group = displayed?.prediction && scoreGroup(displayed);
        await reviewHistory.record(entries,decision,note,evidence ?? {
          filters:selectedFilters(),rules,
          population:results.filter(e=>e.prediction && scoreGroup(e)===group && matchesFilters(e)).map(e=>e.id)
        });
        refreshScores();
        if (entries.some(e => e.id===current?.id && e.version.id===current.version.id)) {
          const entry = entries.find(e => e.id===current.id);
          current.history=entry.history;
          renderAudit(current);
        }
        return;
      }
      await reviewStore.recordChecks(scope, entries.map(e => ({
        id: e.id, prediction: e.prediction, revision: e.history?.length || 0, edited: !!e.edited
      })), event);
      for (const e of entries) (e.history ??= []).push(event);
      refreshScores();
      if (entries.includes(current)) renderAudit(current);
    } catch (error) {
      const msg = 'Decision not saved. Check storage and reload the latest reviews. ' + error.message;
      message(msg, true);
      if (entries.includes(current)) {
        failedCheck = current;
        $('audit-status').textContent = msg;
      }
    } finally {
      recording = false;
      updateCheckActions();
      if (moveToAction && entries.includes(current) && !$('review-advance').hidden && !$('review').hidden)
        $('review-advance').scrollIntoView({block:'nearest'});
    }
  }

  for (const button of document.querySelectorAll('[data-verdict]')) {
    button.onclick = () => record([current], button.dataset.verdict, $('audit-note').value.trim());
  }
  $('reset-filters').onclick = () => {
    for (const filter of filters) filter.selected.clear();
    includeMixed.checked = false;
    refreshScores();
  };
  $('sample').onclick = () => {
    const pool = visible.filter(e => (location.hash === '#accuracy' || inQueue(e)) && sampleable(e));
    if (!pool.length) return;
    if (!shared && location.hash === '#accuracy') {
      history.pushState(null,'','#results');
      renderWorkspace();
    }
    const chosen = pool[Math.floor(Math.random()*pool.length)];
    if (!inQueue(chosen)) $('queue').value = '';
    updateQueue();
    if (shared) reviewHistory.open(chosen.id,chosen.version.id).catch(reviewHistory.fail);
    else show(chosen);
  };
  $('export-audit').onclick = async () => {
    $('export-audit').disabled = true;
    try {
      const entries = results.filter(e => e.prediction);
      const evaluations = shared ? await reviewHistory.api('/api/history/evaluations') : [];
      const audit = [];
      // Download full evidence only on explicit export. Never use the current
      // filters to truncate the review log or include source PDF bytes.
      for (const e of entries) {
        const item = {id:e.id, file:e.file.name, finishedAt:e.finishedAt, prediction:e.prediction,
          escalationReview:reviewStatus(e,e.optionalRule), optionalRule:e.optionalRule,
          edited:!!e.edited, history:e.history || []};
        if (shared) {
          const {run,original,data,prediction} = await reviewHistory.api(reviewHistory.reviewPath(e.id,e.version.id));
          Object.assign(item,{revision:e.version.id,versions:run.versions,activity:run.events,decisions:run.decisions,
            history:run.decisions.filter(d=>d.revision===e.version.id).map(d=>({...d,decision:d.decisionValue})),
            prediction:prediction || snapshot(original.validationError ? data : original),
            originalEligible:knownOriginal(e),originalKind:run.versions[0].kind,
            evaluations:evaluations.filter(s=>s.targets[0]?.id===e.id)});
        }
        audit.push(item);
      }
      download('escalation-reviews.json', JSON.stringify(audit, null, 2), 'application/json');
    } catch (error) {reviewHistory.fail(error);}
    finally {$('export-audit').disabled = false;}
  };

  function isApproved(entry) {
    return shared ? entry.version.id === entry.run.head && entry.run.resultApproved : entry.data?.resultApproved;
  }
  const outputGroup = e => e.run?.outputGroup || e.data?.outputGroup;
  const assignedDebt = data => data?.assignedDebtId ?? data?.verifiedDebtId ?? data?.rawReview?.cfd_schedules?.[0]?.debt_id;
  function debtLabel(data) {
    const id = assignedDebt(data);
    if (id) return (data.assignedDebtId && !data.verifiedDebtId && !data.candidateDebtIds?.length ? 'Manual Debt ID ' : 'Debt ID ') + id;
    return data?.candidateDebtIds?.length > 1 ? 'Confirm Debt ID' : 'No Debt ID';
  }
  function reviewSource(entry) {
    const path = entry.relativePath || entry.data?.verifiedSourcePath || entry.file.webkitRelativePath || entry.file.name;
    const folders = path.split(/[\\/]+/).filter(Boolean).slice(0, -1);
    const docs = folders.findIndex(folder => folder.toLowerCase() === 'docs');
    const agency = docs >= 0 ? folders[docs + 1] : null;
    const location = agency ? [folders[docs - 1], agency].filter(Boolean).join(' / ') : folders.join(' / ');
    const district = agency && folders.slice(docs + 2).find(folder => /\bcfd\b/i.test(folder));
    const filename = entry.file.name;
    const label = district && !/\bcfd\b/i.test(filename) ? `${district} · ${filename}` : filename;
    const title = location ? `${location} — ${label}` : label;
    return { path, location, label, title: entry.data?.debtPurpose ? title + ' · ' + entry.data.debtPurpose : title };
  }

  function reviewDraft(entry) {
    const dialog = $('repair-dialog');
    const original = entry.data;
    $('repair-name').textContent = reviewSource(entry).title;
    let review = structuredClone(original.pendingCorrection ?? original.rawReview);
    let row, field, url, nextDraft;

    function goToPage(page = 1) {
      if (url) URL.revokeObjectURL(url);
      if (!(entry.file instanceof Blob)) {
        $('repair-preview').removeAttribute('src');
        $('repair-pdf').removeAttribute('href');
        $('repair-pdf').textContent = 'Original PDF unavailable';
        return;
      }
      $('repair-pdf').textContent = 'Open source PDF';
      url = URL.createObjectURL(entry.file);
      $('repair-preview').src = $('repair-pdf').href = url + '#page=' + page;
    }

    function label(item) {
      const area = review.cfd_schedules.find(s => s.schedule_key === item.schedule_key)?.cfd_area;
      return [item.rate_key || item.schedule_key, area, item.class_name || savedLandUse(item),
        item.max_tax_rate, item.max_tax_unit].filter(v => v != null && v !== '').join(' · ');
    }

    function inspect(item) {
      const details = $('repair-details'), citations = $('repair-evidence');
      details.replaceChildren();
      citations.replaceChildren();
      for (const [key, value] of Object.entries(item)) {
        const rejected = item === row && key === field;
        if (!rejected && (value == null || value === '')) continue;
        const name = document.createElement('dt'), content = document.createElement('dd');
        name.textContent = key.replaceAll('_', ' ');
        content.textContent = value === '' ? '(empty)' : String(value);
        if (rejected) name.className = content.className = 'rejected';
        details.append(name, content);
      }
      const context = review.review_context || {};
      const key = item.rate_key || item.schedule_key;
      const sources = (context.evidence || []).filter(a => a.record_key === key);
      if (item.rate_key) sources.push(...(context.rate_pattern_facts || []).filter(a => a.rate_key === key));
      const pages = new Set();
      for (const a of sources) {
        if (a.quote) {
          const quote = document.createElement('p');
          quote.textContent = a.quote;
          citations.append(quote);
        }
        if (!Number.isInteger(a.page) || a.page < 1 || pages.has(a.page)) continue;
        pages.add(a.page);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'secondary';
        button.textContent = 'Show PDF page ' + a.page;
        button.onclick = () => goToPage(a.page);
        citations.append(button);
      }
      goToPage(pages.values().next().value);
    }

    function edit(enabled) {
      $('repair-aside').hidden = enabled || !missingRows(original);
      $('repair-title').textContent = enabled ? 'Correct extraction' : 'Review draft';
      $('repair-editor').hidden = $('repair-review').hidden = !enabled;
      $('repair-edit').hidden = enabled;
      $('repair-sql').hidden = !shared || enabled;
      $('repair-pane').scrollTop = 0;
      if (enabled) $(row ? 'repair-value' : 'repair-json').focus();
    }

    function displayIssue(error) {
      const match = /^(?:ValueError: )?([RS]\d+)\.([a-z_]+)\b/i.exec(error);
      const key = match?.[1];
      field = match?.[2];
      const missing = missingRows(original);
      const notes = $('repair-notes');
      notes.replaceChildren();
      const issues = review.review_context?.issues || [];
      const page = issues.find(i => i.page > 0)?.page;
      if (missing) {
        for (const issue of issues) {
          const note = document.createElement('p');
          note.textContent = issue.detail || issue.kind;
          notes.append(note);
          if (issue.page > 0) {
            const link = document.createElement('button');
            link.type = 'button';
            link.className = 'secondary';
            link.textContent = 'Show PDF page ' + issue.page;
            link.onclick = () => goToPage(issue.page);
            notes.append(link);
          }
        }
      }
      const aside = $('repair-aside');
      const next = $('queue').value === 'missing' && results.find(e => e.id !== entry.id && e.queue === 'missing' && inView(e));
      aside.textContent = original.setAside ? 'Return to missing rows' :
        next ? 'Set aside and review next' : 'Set aside after review';
      aside.onclick = async () => {
        aside.disabled = $('repair-close').disabled = $('repair-edit').disabled = true;
        try {
          if (shared) await reviewHistory.aside(entry);
          else { original.setAside = !original.setAside; await save(entry, false); }
        } catch (error) {
          $('repair-error').textContent = error.message;
          return;
        } finally { aside.disabled = $('repair-close').disabled = $('repair-edit').disabled = false; }
        if (next && results.includes(next)) nextDraft = next;
        updateQueue();
        dialog.close();
      };
      const rows = [...review.cfd_schedules, ...review.cfd_rates];
      row = key && rows.find(r => (r.rate_key || r.schedule_key) === key);
      const select = $('repair-rows');
      select.parentElement.hidden = !rows.length;
      $('repair-details').replaceChildren();
      $('repair-evidence').replaceChildren();
      select.replaceChildren(...rows.map((item, i) => new Option(label(item), i)));
      select.onchange = () => inspect(rows[select.selectedIndex]);
      const focusIssue = () => {
        select.selectedIndex = Math.max(0, rows.indexOf(row));
        if (rows.length) inspect(rows[select.selectedIndex]);
        else goToPage(page);
      };
      focusIssue();
      $('repair-edit').textContent = row ? 'Correct ' + key : 'Edit draft';
      $('repair-edit').onclick = () => { focusIssue(); edit(true); };
      $('repair-review').onclick = () => edit(false);
      $('repair-field').hidden = !row;
      $('repair-full').hidden = !!row;
      const quantity = row && field === 'max_tax_qty';
      const unit = String(row?.max_tax_unit || '').replace(/^per\s+/i, '').trim();
      const simpleUnit = quantity && /^(acre|unit|parcel|lot)$/i.test(unit);
      $('repair-error').textContent = quantity
        ? label(row) + ' — the quantity must be numeric. Extracted value: ' + JSON.stringify(row[field])
        : error;
      if (missing) $('repair-error').textContent = missing;
      $('repair-help').textContent = missing
        ? 'Check the PDF for rate tables or referenced exhibits. If rates are visible, try extracting the PDF again. If the source is insufficient, set it aside. You can restore it from the Set aside queue.'
        : quantity
        ? 'Quantity means how many units the published price covers. ' + (simpleUnit
          ? `If the PDF says “per ${unit}”, use 1. Do not enter the parcel size or the dollar rate.`
          : 'For example, per 100 square feet means 100. Check the rate table before entering a number.')
        : 'Check the highlighted value against the source PDF before editing.';
      $('repair-one').hidden = !simpleUnit;
      $('repair-one').textContent = 'Use 1 ' + unit;
      $('repair-one').onclick = () => { $('repair-value').value = '1'; };
      if (row) {
        $('repair-label').textContent = label(row) + ' · ' + (quantity ? 'Quantity' : field);
        $('repair-value').value = row[field] ?? '';
      } else {
        $('repair-json').value = JSON.stringify({
          cfd_schedules: review.cfd_schedules, cfd_rates: review.cfd_rates
        }, null, 2);
      }
      edit(false);
    }

    $('repair-download').onclick = () => download(entry.file.name + '.draft.json',
      JSON.stringify(original.rawReview, null, 2), 'application/json');
    $('repair-sql').onclick = () => exportSql([savedRun(entry)], 'Draft '+entry.id.slice(0,8));
    $('repair-close').onclick = () => dialog.close();
    dialog.oncancel = event => { if ($('repair-close').disabled) event.preventDefault(); };
    dialog.onclose = () => {
      if (url) URL.revokeObjectURL(url);
      $('repair-preview').removeAttribute('src');
      $('repair-rows').onchange = $('repair-aside').onclick = null;
      $('repair-notes').replaceChildren();
      $('repair-edit').onclick = $('repair-review').onclick = $('repair-one').onclick = null;
      $('repair-evidence').replaceChildren();
      $('repair-details').replaceChildren();
      $('repair-rows').replaceChildren();
      $('repair-pdf').removeAttribute('href');
      $('repair-value').value = $('repair-json').value = '';
      $('repair-submit').onclick = $('repair-download').onclick = $('repair-sql').onclick = null;
      if (nextDraft) {
        if (shared) reviewHistory.open(nextDraft.id).catch(reviewHistory.fail);
        else reviewDraft(nextDraft);
      }
    };
    $('repair-submit').onclick = async () => {
      $('repair-submit').disabled = $('repair-close').disabled = $('repair-review').disabled = true;
      try {
        if (row) {
          const value = parseCellValue(field, $('repair-value'));
          if (field === 'max_tax_qty' && value === null)
            throw new Error('Confirm the quantity explicitly. Enter 1 only if the PDF supports it.');
          row[field] = value;
        } else {
          const candidate = JSON.parse($('repair-json').value);
          if (!Array.isArray(candidate?.cfd_rates) || !Array.isArray(candidate.cfd_schedules))
            throw new Error('Keep both the schedule and rate tables.');
          candidate.review_context = original.rawReview.review_context;
          review = candidate;
        }
        if (original.verifiedDebtId || original.assignedDebtId)
          for (const schedule of review.cfd_schedules) schedule.debt_id = original.verifiedDebtId || original.assignedDebtId;
        if (shared) {
          try { await reviewHistory.apply(entry,review); }
          catch (error) {
            if (error.status === 400) {
              original.pendingCorrection = structuredClone(review);
              return displayIssue(error.message);
            }
            throw error;
          }
          dialog.close();
          message('Corrections validated and saved. Review the corrected extraction before exporting.');
          show(entry);
          return;
        }
        const repairDebtCount = !original.outputGroup && !assignedDebt(original) ? original.candidateDebtIds?.length : undefined;
        const response = await fetch('/api/cfd-review/validate', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reviewJson: JSON.stringify(review), repairDebtCount })
        });
        const data = await response.json();
        if (!response.ok) {
          if (response.status === 400 && data.error) {
            original.pendingCorrection = structuredClone(review);
            original.validationError = data.error;
            delete original.setAside;
            await save(entry, false);
            entry.row.querySelector('.draft-status').textContent = `Needs correction · ${data.error}`;
            updateQueue();
            return displayIssue(data.error);
          }
          throw new Error(data.error || `Validation failed (HTTP ${response.status}).`);
        }
        if (!data.rawReview || !data.sqlRows) throw new Error('Incomplete validation response.');
        for (const output of [data, ...(data.additionalResults || [])]) {
          for (const name of ['sourceHash', 'extractionModel', 'ocrPages', 'quoteMismatchCount',
            'invalidEvidencePageCount', 'verifiedDebtId', 'verifiedSourcePath', 'candidateDebtIds',
            'assignedDebtId', 'outputGroup']) output[name] = original[name];
          output.debtPurpose ??= original.debtPurpose;
          output.debtWarning ??= original.debtWarning;
        }
        const records = reviewStore.completedReviews({...entry, data});
        for (const record of records) {
          record.edited = true;
          record.originalDraft = original.rawReview;
        }
        if (records.length > 1) {
          await reviewStore.finishPending(scope, records, entry.file, true);
          for (const record of records.slice(1)) {
            const sibling = {...record, file:entry.file};
            results.push(sibling);
            fileRow(sibling);
          }
        }
        Object.assign(entry, records[0]);
        if (records.length === 1) await save(entry, true);
        entry.row.remove();
        fileRow(entry);
        dialog.close();
        if ($('run-panel').dataset.entry === entry.id) $('run-step').textContent = 'Review ready';
        message('Corrections validated. Review the corrected extraction before exporting.');
        show(entry);
      } catch (error) {
        $('repair-error').textContent = error.message;
      } finally {
        $('repair-submit').disabled = $('repair-close').disabled = $('repair-review').disabled = false;
      }
    };
    dialog.showModal();
    displayIssue(original.validationError);
  }

  function fileRow(entry, restoring = false, previousRow = null) {
    const issue = entry.data?.validationError;
    if (!issue && entry.data?.rawReview?.cfd_schedules) entry.prediction ??= snapshot(entry.data);
    const row = document.createElement('div');
    row.className = 'batch-file';
    entry.row = row;
    const name = document.createElement('span');
    const source = reviewSource(entry);
    name.className = 'result-source';
    name.title = source.path;
    if (source.location) {
      const location = document.createElement('strong');
      location.textContent = source.location;
      name.append(location);
    }
    name.append(source.label);
    if (shared) {
      const batch = document.createElement('small');
      batch.className = 'result-batch';
      batch.textContent = 'Batch ' + entry.run.batch.slice(0,8) + ' · ' + entry.run.model;
      name.append(batch);
    }
    const status = document.createElement('span');
    status.className = 'muted';
    const prediction = entry.prediction;
    if (issue) status.classList.add('draft-status');
    const quantity = issue?.match(/(R\d+)\.max_tax_qty\b/);
    status.textContent = issue ? `Draft · ${quantity ? 'Check the quantity for ' + quantity[1] : missingRows(entry.data) || issue}` : entry.error ? `Failed: ${entry.error}` : prediction ?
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
      button.addEventListener('click', () => shared ? reviewHistory.open(entry.id).catch(reviewHistory.fail)
        : issue ? reviewDraft(entry) : show(entry));
      actions.append(button);
    }
    if (entry.originalDraft || entry.run?.importedDraft ||
        (!issue && entry.run?.versions[0].kind==='Original draft')) {
      const original = document.createElement('button');
      original.type = 'button';
      original.className = 'secondary';
      original.textContent = 'Download original draft';
      original.onclick = async () => {
        try {
          let draft = entry.originalDraft;
          if (!draft) {
            const payload = await reviewHistory.api(reviewHistory.reviewPath(entry.id,entry.run.versions[0].id));
            draft = payload.originalDraft || payload.original.rawReview;
          }
          download(entry.file.name + '.draft.json', JSON.stringify(draft, null, 2), 'application/json');
        } catch (error) {reviewHistory.fail(error);}
      };
      actions.append(original);
    }
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'secondary';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', `Remove saved review and PDF for ${source.title}`);
    remove.addEventListener('click', () => askRemove(entry));
    if (!shared) actions.append(remove);
    row.append(actions);
    if (previousRow) previousRow.replaceWith(row);
    else $('batch-files').append(row);
    if (!restoring) refreshScores();
    $('clear-reviews').hidden = shared || results.length === 0;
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
    $('delete-review-message').textContent = `Remove ${reviewSource(entry).title} and its source PDF from this browser?${current?.id === entry.id && pendingEdits.size ? ' Unsaved table changes will be discarded.' : ''}`;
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
      if (!entry.data.validationError && entry.data.rawReview.cfd_schedules) entry.prediction ??= snapshot(entry.data);
      await reviewStore.save(scope, { id: entry.id, data: entry.data, finishedAt: entry.finishedAt,
        relativePath: entry.relativePath, originalDraft: entry.originalDraft,
        prediction: entry.prediction, edited: entry.edited, history: entry.history, expectedRevision },
        includeFile ? entry.file : null);
      $('storage-warning').hidden = true;
    } catch (error) {
      $('storage-warning').textContent = `Review is available now, but browser storage failed: ${error.message}`;
      $('storage-warning').hidden = false;
    }
  }

  async function restore() {
    const pending = [];
    try {
      loadRules();
      await reviewHistory.init(account, {
        request, message, workspace:renderWorkspace, refresh:refreshScores, show, draft:reviewDraft, exportSql,
        scope:()=>scope, model:selectedModel, current:()=>current, dirty:isDirty, updatePending:updatePendingActions,
        find:id=>results.find(r=>r.id===id), required:id=>results.some(r=>r.id===id && ['required','draft','missing'].includes(r.queue)),
        filters:()=>Object.fromEntries(filters.map(({key,selected})=>[key,[...selected]])),
        matchingIds:()=>filters.some(f=>f.selected.size) ? visible.map(e=>e.id) : null,
        discard() { pendingReview=null; pendingEdits.clear(); activeCellEdit=null; jsonDirty=false; },
        draftValue() {
          if (!finishCellEdit(true)) throw new Error('Complete the active field before comparing.');
          return jsonDirty ? reviewIds(JSON.parse($('review-json').value), current.data.rawReview, true)
            : pendingReview || current.data.rawReview;
        },
        put(entry) {
          const index=results.findIndex(e=>e.id===entry.id);
          const previousRow=results[index]?.row;
          if (index>=0) results[index]=entry;
          else results.push(entry);
          fileRow(entry,true,previousRow);
        }
      });
      if (shared) return pending;
      for (const entry of await reviewStore.load(scope)) {
        if (entry.file && entry.pending) pending.push(entry);
        if (!entry.file || !entry.data) continue;
        // Earlier two-table saves included generated IDs only in the normalized rows.
        if (!entry.data.validationError && entry.data.rawReview?.cfd_schedules) {
          entry.data.rawReview.cfd_rates.forEach((rate, index) => {
            rate.class_id = entry.data.sqlRows.cfd_rates[index].class_id;
          });
        }
        results.push(entry);
        fileRow(entry, true);
      }
      refreshScores();
      if (results.length) message(`Restored ${results.length} saved review(s) from this browser.`);
    } catch (error) {
      message(`Could not restore saved reviews: ${error.message}`, true);
      if (shared) $('extract').disabled=true;
    }
    return pending;
  }

  let activeRun;

  function interrupt(stopBatch) {
    stop ||= stopBatch;
    if (!activeRun) return;
    activeRun.cancelled = stopBatch ? 'Stopped' : 'Skipped';
    reviewStore.markCancelled(scope, activeRun.id, activeRun.cancelled).catch(() => {});
    activeRun.controller.abort();
    $('skip').disabled = true;
    $('run-warning').textContent = 'Waiting for cancellation confirmation…';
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

  async function processPdf(item, library, model, key, run, resume) {
    const { id, controller } = run;
    const endpoint = `/api/extract/${id}`;
    const step = $('run-step');
    const history = [];
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
    const relativePath = library || resume ? item.relativePath : item.webkitRelativePath;
    let file = resume ? item.file : item;
    let start = performance.now();
    let stepStart = start, limit = 300, warning = '';
    let cancelSent = false;
    let missing = 0;
    step.textContent = resume ? 'Reconnecting to extraction'
      : library ? 'Downloading library PDF for review' : 'Preparing upload';
    renderSteps([]);

    function tick() {
      const now = performance.now();
      const age = now - stepStart;
      $('run-time').textContent = `${duration(now - start)} total · ${duration(age)} in this step · ${duration(limit * 1000)} limit`;
      $('run-warning').textContent = warning || (run.cancelled ? 'Waiting for cancellation confirmation…'
        : age > 30000 ? 'Still waiting for this step to finish. You can stop processing at any time.' : '');
    }

    async function submit() {
      const headers = { 'X-Extraction-Run': id, Prefer: 'respond-async' };
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(300000)]);
      let body;
      if (library) {
        const { debtId, direct, manualDebtId } = item;
        const pdf = await fetch(`/api/library/pdf?path=${encodeURIComponent(relativePath)}`, { signal });
        if (!pdf.ok) throw new Error(`Could not read library PDF (HTTP ${pdf.status}).`);
        file = new File([await pdf.blob()], relativePath.split('/').at(-1), { type: 'application/pdf' });
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify({ relativePath, debtId, manualDebtId, directPath: direct, model, apiKey: key });
      } else {
        body = new FormData();
        body.set('pdf', file, file.name);
        body.set('model', model);
        if (file.manualDebtId) body.set('manualDebtId', file.manualDebtId);
        if (key) body.set('apiKey', key);
      }

      // Save only the source and run identity. The request may contain a personal key.
      try {
        await reviewStore.save(scope, { id, relativePath, pending: true, finishedAt: Date.now() }, file);
      } catch (error) {
        throw new Error(`Could not save the PDF for reconnection. Extraction has not started. Check browser storage. ${error.message}`);
      }
      signal.throwIfAborted();
      step.textContent = library ? 'Requesting library extraction' : 'Uploading PDF';
      stepStart = performance.now();
      try {
        const response = await fetch('/api/cfd-review' + (library ? '/library' : ''),
          { method: 'POST', headers, body, signal });
        if (response.status === 202 || response.status === 409) return;
        if (response.status >= 500 && !response.headers.get('content-type')?.includes('json')) return;
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || data.detail || `Submission failed (HTTP ${response.status}).`);
        // Compatibility with a server still returning synchronous results.
        return data;
      } catch (error) {
        if (!(error instanceof TypeError || error instanceof SyntaxError || signal.aborted)) throw error;
        // The server may already own the job. Look up this ID, never repeat the POST.
        warning = 'Checking whether the server received this PDF…';
      }
    }

    async function checkJob() {
      const get = path => fetch(endpoint + path, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      if (run.cancelled && !cancelSent) {
        const cancel = await fetch(endpoint + '/cancel', { method: 'POST', signal: AbortSignal.timeout(5000) });
        if (cancel.status === 202) cancelSent = true;
        else if (cancel.status === 409) run.cancelled = null; // Already finished. Retrieve the result.
        else if (cancel.status !== 404) return { response: cancel };
      }
      const progress = await get(`/progress?after=${history.length}`);
      if (!progress.ok) return { response: progress };
      const status = await progress.json();
      start = performance.now() - status.elapsedMs;
      if (status.history.length) {
        history.push(...status.history);
        const current = history.at(-1);
        stepStart = start + current.startedMs;
        limit = current.limitSeconds;
        step.textContent = current.step;
        renderSteps(history);
      }
      if (!status.finished) return { response: progress };
      const result = await get('/result');
      if ([401, 403, 404, 502, 503, 202].includes(result.status)) return { response: result };
      return { response: result, data: await result.json() };
    }

    tick();
    const clock = setInterval(tick, 1000);
    try {
      const immediate = resume ? null : await submit();
      if (immediate?.rawReview) return { id, file, relativePath, data: immediate, finishedAt: Date.now() };
      for (;;) {
        let response, data;
        try {
          ({ response, data } = await checkJob());
        } catch (error) {
          if (!(error instanceof TypeError || error instanceof SyntaxError || error.name === 'TimeoutError')) throw error;
        }
        if (data) {
          if (data.steps) renderSteps(data.steps);
          if (response.status === 499) run.cancelled ||= 'Stopped';
          else run.cancelled = null;
          if (response.status === 422 && data.draft?.validationError) data = data.draft;
          else if (!response.ok || !data.rawReview)
            throw new Error(data.error || data.detail || `Extraction failed (HTTP ${response.status}).`);
          delete data.steps;
          return { id, file, relativePath, data, finishedAt: Date.now() };
        }
        if (response?.status === 404) {
          if (++missing >= 5)
            throw new Error('No job found. The upload may have been interrupted, the server restarted, or the result expired. Retry this PDF.');
          warning = 'Looking for the submitted PDF…';
        } else if (response?.status === 401 || response?.status === 403) {
          warning = 'Sign in again in another tab to reconnect to this extraction.';
        } else if (!response?.ok) {
          warning = run.cancelled ? 'Connection lost. Will send your stop request on reconnect.'
            : 'Connection lost. Reconnecting to the same extraction…';
        } else {
          missing = 0;
          warning = '';
        }
        tick();
        await pause(warning ? 2000 : 750);
      }
    } finally {
      clearInterval(clock);
      $('run-warning').textContent = '';
      $('run-time').textContent = duration(performance.now() - start) + ' total';
    }
  }

  async function extract(resuming = null) {
    await restorePromise;
    if ($('extract').disabled) return;
    const invalid = !resuming && $('library-selection').querySelector('input:invalid');
    if (invalid) return invalid.reportValidity();
    const library = !resuming && librarySelection.size > 0;
    const files = resuming || [...librarySelection.values(), ...selectedFiles()];
    if (!files.length) return message('Choose an RMA PDF from the library or your computer.', true);
    $('library-dialog').close();
    $('intake').inert = true;
    const model = selectedModel();
    const key = $('api-key').value.trim();
    if (shared) {
      $('extract').disabled = $('library-extract').disabled = true;
      try {
        for (const item of librarySelection.values()) if (!item.identity) queueIdentity(item);
        const {unidentified} = await reviewHistory.submit(files, model, key, window.reviewWorkflows?.selected() || 'baseline');
        $('pdf-files').value='';
        for (const path of librarySelection.keys()) if (!unidentified.has(path)) librarySelection.delete(path);
        $('review-list').hidden=false;
      } finally {
        $('api-key').value = '';
        $('extract').disabled = $('intake').inert = false;
        renderLibrarySelection();
      }
      return;
    }
    stop = false;
    message('');
    $('extract').disabled = $('library-extract').disabled = true;
    $('run-panel').hidden = $('cancel').hidden = false;
    $('run-panel').scrollIntoView({ block: 'nearest' });
    $('cancel').textContent = files.length > 1 ? 'Stop batch' : 'Stop processing';
    $('run-issues').replaceChildren();
    let completed = 0, failed = 0, skipped = 0, drafts = 0;
    try {
      for (let index = 0; index < files.length && !stop; index++) {
        const item = files[index];
        const name = resuming ? reviewSource(item).title : library ? item.relativePath : item.name;
        $('run-file').textContent = `PDF ${index + 1} of ${files.length} · ${name}`;
        $('skip').hidden = files.length < 2;
        $('skip').disabled = $('cancel').disabled = false;
        const run = activeRun = { id: resuming ? item.id : crypto.randomUUID(), controller: new AbortController() };
        if (resuming) {
          run.cancelled = item.cancelled;
          if (run.cancelled === 'Stopped') stop = true;
        }
        $('run-panel').dataset.entry = run.id;
        try {
          const response = await processPdf(item, library, model, key, run, !!resuming);
          activeRun = null;
          $('skip').disabled = true;
          $('cancel').disabled = index === files.length - 1;
          $('run-step').textContent = 'Saving review in this browser';
          let records = reviewStore.completedReviews(response);
          try {
            records = await reviewStore.finishPending(scope, records, response.file);
            if (!records.length) {
              $('run-step').textContent = 'Review removed in another tab';
              continue;
            }
          } catch (error) {
            $('storage-warning').textContent = `Review available in this tab. Browser storage failed. ${error.message}`;
            $('storage-warning').hidden = false;
          }
          for (const record of records) {
            const entry = {...record, file: response.file};
            results.push(entry);
            fileRow(entry);
            if (entry.data.validationError) {
              drafts++;
              $('run-step').textContent = 'Draft available · select Review in Extraction results';
              continue;
            }
            if (files.length === 1 && records.length === 1 && !$('intake').hidden) show(entry);
            completed++;
            $('run-step').textContent = 'Review ready';
          }
        } catch (error) {
          await reviewStore.discardPending(scope, run.id).catch(() => {});
          const row = document.createElement('li');
          if (run.cancelled) {
            if (run.cancelled === 'Skipped') skipped++;
            else stop = true;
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
      message(`${stop ? 'Stopped' : 'Finished'} · ${completed} ready · ${drafts} drafts for review · ${failed} failed · ${skipped} skipped`, failed > 0);
    } finally {
      if (!resuming) $('api-key').value = '';
      $('extract').disabled = $('intake').inert = false;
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
    if (editing) {
      for (const schedule of result.cfd_schedules) {
        const prior = original.cfd_schedules.find(s => s.schedule_key === schedule.schedule_key);
        if (prior && schedule.backup_tax_flag !== prior.backup_tax_flag)
          setBackupMode(result, schedule, schedule.backup_tax_flag);
      }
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
    jsonDirty = false;
    if (shared) reviewHistory.bar(entry);
    renderAudit(entry);
    $('review').hidden = false;
    $('review-title').textContent = reviewSource(entry).title;
    loadSourcePdf(1);
    $('schema-new').checked = true;
    configureSchemaView();
    $('review-json').value = JSON.stringify(reviewIds(entry.data.rawReview, entry.data.rawReview), null, 2);
    render();
    $('review').scrollIntoView({ block: 'start' });
  }

  $('approve-result').onclick = async () => {
    const entry = current;
    if (isDirty() || recording) return;
    const approved = !isApproved(entry);
    $('approve-result').disabled = true;
    try {
      if (shared) await reviewHistory.approve(entry,approved);
      else {
        await reviewStore.approve(scope,entry,approved);
        entry.data.resultApproved = approved;
      }
      refreshScores();
    } catch (error) {
      $('debt-error').textContent = error.message;
      $('debt-error').hidden = false;
    } finally {
      if (entry === current) updatePendingActions();
    }
  };

  function renderDebt(entry) {
    const root = $('result-debt'), data = entry.data, ids = data.candidateDebtIds || [];
    $('debt-error').hidden = true;
    root.replaceChildren();
    if (archivedReview()) return;
    const selected = assignedDebt(data);
    const label = document.createElement('strong');
    label.textContent = debtLabel(data);
    root.append(label);
    if (ids.length === 1 || (!ids.length && data.verifiedDebtId)) return;
    const group = outputGroup(entry);
    const other = id => group && results.find(e => e.id !== entry.id && outputGroup(e) === group && assignedDebt(e.data) === id);
    const input = document.createElement(ids.length ? 'select' : 'input');
    input.disabled = shared && (account.historyReadOnly || entry.version.id !== entry.run.head);
    input.id = 'result-debt-id';
    input.setAttribute('aria-label','Debt ID for this result');
    if (ids.length) {
      root.append('Matches · ' + ids.join(', '));
      input.add(new Option('Unassigned', ''));
      for (const id of ids) {
        const sibling = other(id);
        const option = new Option(id + (sibling ? ' · ' + sibling.data.debtPurpose : ''), id);
        option.disabled = !!sibling;
        input.add(option);
      }
    } else {
      input.placeholder = 'Optional Debt ID';
      input.type = 'number';
      input.min = 1;
      input.max = 2147483647;
      input.inputMode = 'numeric';
    }
    input.value = selected || '';
    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.id = 'confirm-debt';
    confirm.textContent = 'Confirm Debt ID';
    confirm.disabled = true;
    input.oninput = () => {
      confirm.disabled = input.value === String(selected ?? '');
      confirm.textContent = input.value ? 'Confirm Debt ID' : 'Clear Debt ID';
    };
    confirm.onclick = async () => {
      if (!input.reportValidity() || current !== entry) return;
      const error = text => { $('debt-error').textContent = text; $('debt-error').hidden = false; };
      if (isDirty() || recording) return error('Finish your pending review changes first.');
      const id = input.value ? Number(input.value) : null;
      if (id && other(id)) return error('That Debt ID is already assigned to another result from this RMA.');
      const review = structuredClone(data.rawReview);
      for (const schedule of review.cfd_schedules) schedule.debt_id = id;
      applyingChanges = true;
      confirm.disabled = true;
      updatePendingActions();
      try { await validate(review); }
      catch (e) { error(e.message); confirm.disabled = false; }
      finally { applyingChanges = false; updatePendingActions(); }
    };
    root.append(input,confirm);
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
    renderDebt(current);
    const warnings = current.data.debtWarning ? [current.data.debtWarning] : [];
    const periods = reviewContext.issues.filter(issue => issue.kind === 'index_period_review');
    if (periods.length && !legacy) {
      const schedules = periods.map(issue => issue.path.split('.')[0]).join(', ');
      warnings.push(`${schedules} — Check the index observation in Review issues. Enter a supported BLS code in escalation_index_period (for example, M12 for December) only if the source establishes it. Otherwise leave it blank.`);
    }
    const longLabels = reviewContext.issues.filter(issue => issue.kind === 'sql_shortening');
    if (longLabels.length && !legacy) {
      const rates = longLabels.map(issue => issue.path.split('.')[0]);
      const affected = rates.slice(0, 5).join(', ') + (rates.length > 5 ? ` and ${rates.length - 5} more` : '');
      warnings.push(`${affected} — land_use exceeds 100 characters. Edit the label in cfd_rates and apply changes before downloading SQL, or continue to shorten it automatically in SQL only. See Review issues for the proposed wording.`);
    }
    if (manifest.unresolved_sql_required.length)
      warnings.push(`${manifest.unresolved_sql_required.length} SQL-required fields remain unresolved (including reviewer-confirmed debt IDs).`);
    if (quoteMismatchCount)
      warnings.push(`${quoteMismatchCount} evidence quotes did not exactly match the prepared source text. Check these against the PDF.`);
    if (invalidEvidencePageCount)
      warnings.push(`${invalidEvidencePageCount} evidence page numbers are outside the source PDF. Correct them against the PDF.`);
    $('warning').textContent = warnings.join(' ');
    $('warning').hidden = !warnings.length;

    $('calculation-types').replaceChildren();
    const allocation = current.prediction?.allocation;
    if (allocation && allocation !== allocationLabels.get('none')) {
      const item = document.createElement('div');
      item.className = 'type-match';
      const title = document.createElement('strong');
      title.textContent = 'Parcel allocation · ' + allocation;
      const keys = new Set((reviewContext.rate_facts || []).filter(f => f.allocation_required === true)
        .map(f => f.rate_key));
      item.append(title, 'Rates ' + [...keys].map(key => rateIds.get(key)).join(', '));
      const pages = new Set(reviewContext.evidence.filter(a => a.field_name === 'allocation_required' &&
        a.table_name === 'cfd_rates' && keys.has(a.record_key)).map(a => a.page));
      for (const page of pages) appendSourcePage(item, page);
      $('calculation-types').append(item);
    }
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
    if (!matches.length && !variant && !$('calculation-types').childElementCount) $('calculation-types').textContent = 'No Calculation Type suggestions were recorded for this review.';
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
      if (issue.kind === 'index_period_review') {
        title.textContent = `Index observation · ${issue.path}`;
        detail.style.whiteSpace = 'pre-wrap';
      } else if (issue.kind === 'sql_shortening') {
        title.textContent = `SQL shortening · ${issue.path}`;
        detail.style.whiteSpace = 'pre-wrap';
      }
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
    updateSqlActions();
    $('advanced-review-json').hidden = legacy;
    $('validate-json').disabled = archivedReview();
  }

  async function switchSchema(legacy) {
    if (!current) return;
    if (!shared && legacy && (!current.data.legacyRows || !current.data.legacyInsertsSql)) {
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

  function loadSourcePdf(page) {
    // Native PDF readers can ignore a fragment-only navigation. A fresh blob
    // URL opens the original local file at the citation, even on repeat clicks.
    const previous = pdfUrl;
    if (!(current.file instanceof Blob)) {
      $('source-pdf').removeAttribute('src');
      $('open-source-pdf').removeAttribute('href');
      $('open-source-pdf').textContent='Original PDF unavailable';
      if (previous) URL.revokeObjectURL(previous);
      pdfUrl=null;
      return;
    }
    $('open-source-pdf').textContent='Open full-size PDF';
    pdfUrl = URL.createObjectURL(current.file);
    const target = `${pdfUrl}#page=${page}`;
    $('source-pdf').src = target;
    $('open-source-pdf').href = target;
    if (previous) URL.revokeObjectURL(previous);
  }

  function appendSourcePage(item, page) {
    if (!Number.isInteger(Number(page)) || Number(page) < 1) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary source-page-link';
    button.textContent = `Show PDF page ${page}`;
    button.addEventListener('click', () => {
      loadSourcePdf(Number(page));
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

  function isBackupSummary(tableName, key) {
    return tableName === 'cfd_schedules' && key === 'backup_tax_flag';
  }

  function automaticBackup(review, schedule) {
    return review.cfd_rates.some(rate => rate.schedule_key === schedule.schedule_key && rate.backup_tax_flag === true);
  }

  function backupMode(review, schedule) {
    const fact = review.review_context.schedule_facts?.find(f => f.schedule_key === schedule.schedule_key);
    return fact?.manual_backup_tax_flag === true ? schedule.backup_tax_flag : 'auto';
  }

  function setBackupMode(review, schedule, mode) {
    const facts = review.review_context.schedule_facts ??= [];
    let fact = facts.find(f => f.schedule_key === schedule.schedule_key);
    if (mode === 'auto') {
      if (fact) delete fact.manual_backup_tax_flag;
      schedule.backup_tax_flag = automaticBackup(review, schedule);
    } else {
      if (!fact) {
        fact = { schedule_key: schedule.schedule_key };
        facts.push(fact);
      }
      fact.manual_backup_tax_flag = true;
      schedule.backup_tax_flag = mode;
    }
  }

  function savedLandUse(rate) {
    return typeof rate.class_land_use === 'string' && rate.class_land_use.trim() ? rate.class_land_use : rate.land_use;
  }

  function reviewFieldValue(tableName, index, key, value) {
    if (tableName === 'cfd_rates' && key === 'land_use' && !pendingEdits.has(`${tableName}:${index}:${key}`))
      return savedLandUse(current.data.rawReview.cfd_rates[index]);
    if (isBackupSummary(tableName, key)) {
      const review = pendingReview || current.data.rawReview;
      const schedule = review.cfd_schedules[index];
      return backupMode(review, schedule) === 'auto' ? automaticBackup(review, schedule) : value;
    }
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
        && !(tableName === 'cfd_rates' && key === 'debt_id')
        && !(tableName === 'cfd_schedules' && hiddenScheduleFields.has(key)));
    return [...new Set([...links, ...columns, ...rows.flatMap(row => Object.keys(row))]
      .map(key => key === 'class_land_use' ? 'land_use' : key))]
      .filter(key => !(tableName === 'cfd_schedules' && hiddenScheduleFields.has(key)));
  }

  function updateSqlActions() {
    const legacy = $('schema-legacy').checked;
    const preview = shared && !legacy && !current.data.insertsSql;
    $('download-sql').textContent = legacy ? 'Download original-schema inserts.sql' :
      preview ? 'Download SQL preview' : 'Download inserts.sql';
    $('download-sql').disabled = isDirty() || !(preview || (legacy ? current.data.legacyInsertsSql : current.data.insertsSql));
    if (shared) $('filtered-sql').disabled = isDirty() || !shownEntries.length;
  }
  function updatePendingActions() {
    const count = pendingEdits.size;
    const dirty = count > 0;
    $('pending-edit-count').textContent = dirty
      ? `${count} unsaved field change${count === 1 ? '' : 's'}.`
      : archivedReview() ? 'Archived review is read-only.'
        : activeCellEdit ? 'Editing a field…' : 'Double-click a field to edit.';
    $('discard-table-changes').hidden = !(dirty || jsonDirty);
    $('discard-table-changes').disabled = applyingChanges;
    $('apply-table-changes').disabled = applyingChanges || !dirty && !activeCellEdit;
    const unsaved=dirty || jsonDirty || !!activeCellEdit || applyingChanges;
    $('approve-result').hidden = archivedReview();
    $('approve-result').textContent = isApproved(current) ? 'Undo result approval' : 'Approve result';
    $('approve-result').disabled = unsaved || (shared && (account.historyReadOnly || current.version.id !== current.run.head ||
      reviewHistory.held(current.run) || !['complete','partial'].includes(current.run.status)));
    $('download-csv').disabled = unsaved;
    $('download-json').disabled = unsaved;
    $('download-rows').disabled = unsaved;
    updateSqlActions();
    $('validate-json').disabled = applyingChanges || dirty || archivedReview();
    updateNextReview();
  }

  function renderCell(cell, tableName, index, key, value, legacy) {
    const locked = !legacy && !archivedReview() && (key === 'debt_id' || Boolean(reviewIdField(tableName, key)));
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
      cell.title = key === 'debt_id' ? 'Use the Debt ID control above the review.' : key === 'class_id' ? 'Assigned by class definition in first-appearance order within this Schedule.'
        : 'SQL Server assigns the final ID on insert.';
    } else if (editable) {
      cell.classList.add('editable-cell');
      cell.title = isBackupSummary(tableName, key)
        ? 'Double-click to edit the Schedule flag. Rate flags stay unchanged.'
        : `Double-click to edit ${key}`;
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
    const summary = isBackupSummary(tableName, key);
    let value;
    if (save) {
      try { value = parseCellValue(key, editor); }
      catch (error) { message(error.message, true); return false; }
    }
    if (save && summary) {
      const review = pendingReview || current.data.rawReview;
      const schedule = review.cfd_schedules[index];
      const derived = automaticBackup(review, schedule);
      const mode = backupMode(review, schedule);
      // Opening and closing the editor must preserve an existing override.
      if (value === mode) save = false;
      else if (value === derived) value = 'auto';
    }
    activeCellEdit = null;
    const path = `${tableName}:${index}:${key}`;
    if (save) {
      const original = current.data.rawReview[tableName][index];
      const baseline = summary ? backupMode(current.data.rawReview, original)
        : tableName === 'cfd_rates' && key === 'land_use' ? savedLandUse(original)
        : key === 'cfd_area' && tableName === 'cfd_schedules'
        ? current.data.sqlRows[tableName][index].cfd_area : original[key];
      if (value !== baseline) {
        pendingReview ??= structuredClone(current.data.rawReview);
        if (summary) setBackupMode(pendingReview, pendingReview[tableName][index], value);
        else pendingReview[tableName][index][key] = value;
        pendingEdits.add(path);
      } else {
        if (pendingReview) {
          if (summary) setBackupMode(pendingReview, pendingReview[tableName][index], baseline);
          else if (Object.hasOwn(original, key)) pendingReview[tableName][index][key] = original[key];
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
      if (value == null && !isBackupSummary(tableName, key)) editor.add(new Option('', ''));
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
        if (cell.classList.contains('editable-cell')) {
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
    // An explicit edit must win over the class label in an older saved review.
    if (review.cfd_rates?.some(rate => Object.hasOwn(rate, 'class_land_use'))) {
      review = structuredClone(review);
      const originals = new Map(entry.data.rawReview.cfd_rates.map(r => [r.rate_key, r]));
      review.cfd_rates.forEach((rate, index) => {
        const prior = originals.get(rate.rate_key);
        if (!prior || !rate.class_land_use || rate.class_land_use !== prior.class_land_use) return;
        if (pendingEdits.has(`cfd_rates:${index}:land_use`) || rate.land_use !== prior.land_use) {
          rate.class_land_use = rate.land_use;
          if (rate.land_use) rate.land_use = prior.land_use;
        }
      });
    }
    if (shared) {
      const data = await reviewHistory.apply(entry,review);
      pendingReview=null;
      pendingEdits.clear();
      activeCellEdit=null;
      jsonDirty=false;
      $('review-json').value=JSON.stringify(reviewIds(data.rawReview,data.rawReview),null,2);
      reviewHistory.bar(entry);
      renderAudit(entry);
      render();
      message('Validated and saved a new review revision.');
      return;
    }
    const ids = new Set(review.cfd_schedules.map(s=>s.debt_id ?? null));
    const [debt] = ids;
    const candidates = current.data.candidateDebtIds || (current.data.verifiedDebtId ? [current.data.verifiedDebtId] : []);
    if (ids.size !== 1 || debt != null && (!Number.isInteger(debt) || debt < 1 || debt > 2147483647 ||
        candidates.length && !candidates.includes(debt)) || candidates.length === 1 && candidates[0] !== debt)
      throw new Error('Use one matching Debt ID for this result.');
    if (debt && outputGroup(entry) && results.some(e=>e.id!==entry.id && outputGroup(e)===outputGroup(entry) && assignedDebt(e.data)===debt))
      throw new Error('That Debt ID is already assigned to another result from this RMA.');
    const data = await request('/api/cfd-review/validate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reviewJson: JSON.stringify(review) })
    });
    if (current !== entry || recording) throw new Error('Review changed during validation. Retry the edit.');
    data.quoteMismatchCount = current.data.quoteMismatchCount;
    data.invalidEvidencePageCount = current.data.invalidEvidencePageCount;
    data.ocrPages = current.data.ocrPages;
    data.sourceHash = current.data.sourceHash;
    data.extractionModel = current.data.extractionModel;
    for (const key of ['candidateDebtIds','debtPurpose','debtWarning','outputGroup'])
      data[key] = current.data[key];
    data.assignedDebtId = debt;
    data.verifiedDebtId = candidates.includes(debt) ? debt : null;
    data.verifiedSourcePath = data.verifiedDebtId ? current.data.verifiedSourcePath || current.relativePath : null;
    pendingReview = null;
    pendingEdits.clear();
    activeCellEdit = null;
    current.data = data;
    jsonDirty = false;
    const revision = current.history?.length || 0;
    current.edited = true;
    current.revisedMethod = methodGroup(snapshot(data));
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
    const local = selectedFiles();
    const count = items.length + local.length;
    $('selection-panel').hidden = !count;
    $('clear-local').hidden = !local.length;
    $('clear-library').hidden = !items.length;
    $('multiple-pdfs').disabled = local.length > 1;
    const cloudPickerName = $('cloud-picker-name');
    cloudPickerName.textContent = items.length === 1
      ? items[0].relativePath.split('/').at(-1)
      : items.length ? `${items.length} PDFs selected` : 'No PDFs selected';
    cloudPickerName.title = items.length === 1 ? items[0].relativePath : '';
    $('library-extract').disabled = !count || $('extract').disabled;
    $('extract').textContent = $('library-extract').textContent = count
      ? `Process ${count} PDF${count === 1 ? '' : 's'}` : 'Process selected PDFs';
    $('library-selection-status').textContent = `${count} selected`;
    const summary = [];
    if (local.length) summary.push(local.length === 1 ? 'Local PDF · ' + local[0].name : local.length + ' local PDFs');
    if (items.length) summary.push(`${items.length} library PDF${items.length === 1 ? '' : 's'}`);
    $('selection-summary').textContent = summary.join(' · ') || 'Choose a PDF, a folder or the entire library.';
    for (const item of [...items, ...local]) {
      const row = document.createElement('div');
      row.className = 'library-selection-row';
      const path = document.createElement('span');
      path.textContent = item.relativePath || item.name;
      const ids = item.match?.candidateDebtIds ?? [];
      const debt = document.createElement(ids.length ? 'span' : 'input');
      if (ids.length) {
        debt.textContent = (ids.length === 1 ? 'Debt ID ' : 'Debt IDs ') + ids.join(', ');
        debt.title = Object.values(item.match.matchPaths || {}).join('\n');
      } else {
        debt.placeholder = 'Debt ID (optional)';
        debt.setAttribute('aria-label', `Optional Debt ID for ${path.textContent}`);
        debt.inputMode = 'numeric';
        debt.value = item.manualDebtId ?? '';
        debt.oninput = () => {
          const value = debt.value.trim();
          const valid = !value || (/^[0-9]+$/.test(value) && Number(value) > 0 && Number(value) <= 2147483647);
          debt.setCustomValidity(valid ? '' : 'Enter a positive whole Debt ID up to 2147483647 or leave blank.');
          item.manualDebtId = !value ? undefined : valid ? Number(value) : value;
        };
        debt.oninput();
      }
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'secondary';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', `Remove ${path.textContent} from selection`);
      remove.onclick = () => {
        if (item instanceof File) {
          const remaining = new DataTransfer();
          for (const file of local) if (file !== item) remaining.items.add(file);
          $('pdf-files').files = remaining.files;
        } else librarySelection.delete(item.relativePath);
        renderLibrarySelection();
      };
      row.append(path, debt, remove);
      container.append(row);
    }
  }

  let identityQueue = Promise.resolve();
  // Preserve selection-time PDF checks without opening thousands of requests at once.
  function queueIdentity(item) {
    item.identity = identityQueue = identityQueue.then(() =>
      librarySelection.get(item.relativePath) === item ? reviewHistory.libraryIdentity(item.relativePath) : null
    ).catch(() => null);
  }

  function addLibraryFile(file) {
    if (librarySelection.has(file.relativePath)) return;
    if (!shared) $('pdf-files').value = '';
    const ids = file.match?.candidateDebtIds ?? [];
    const item = {
      relativePath: file.relativePath, match: file.match,
      debtId: ids.length === 1 ? ids[0] : null, direct: ids.length !== 1
    };
    librarySelection.set(item.relativePath, item);
    if (shared) queueIdentity(item);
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

  async function addLibraryFolder(path) {
    $('library-add-all').disabled = $('library-add-folder').disabled = true;
    $('library-status').textContent = 'Finding RMA PDFs beneath this folder…';
    try {
      const data = await request(`/api/library/scan?path=${encodeURIComponent(path)}`);
      const before = librarySelection.size;
      for (const file of data.files) addLibraryFile(file);
      renderLibrarySelection();
      $('library-status').textContent = `Found ${data.files.length} RMA PDF${data.files.length === 1 ? '' : 's'} beneath this folder; added ${librarySelection.size - before}.`;
    } finally {
      $('library-add-all').disabled = $('library-add-folder').disabled = false;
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
      addLibraryFile(file);
      renderLibrarySelection();
      $('library-path-status').textContent = `Selected ${file.relativePath}. Press ${$('library-extract').textContent} to start.`;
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
    $('library-dialog').append($('selection-panel'));
    $('library-dialog').showModal();
    browseLibrary(libraryDirectory).catch(error => { $('library-status').textContent = error.message; });
  });
  $('close-library').addEventListener('click', () => $('library-dialog').close());
  $('library-dialog').addEventListener('close', () => $('selection-summary').after($('selection-panel')));
  $('library-extract').addEventListener('click', () => {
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
  $('library-add-all').addEventListener('click', () => addLibraryFolder('')
    .catch(error => { $('library-status').textContent = error.message; }));
  $('library-add-folder').addEventListener('click', () => addLibraryFolder(libraryDirectory)
    .catch(error => { $('library-status').textContent = error.message; }));
  $('multiple-pdfs').addEventListener('change', () => {
    $('pdf-files').multiple = $('multiple-pdfs').checked;
    $('pdf-label').textContent = $('pdf-files').multiple ? 'Upload PDFs from this device' : 'Upload one PDF from this device';
  });
  $('clear-local').addEventListener('click', () => {
    $('pdf-files').value = '';
    renderLibrarySelection();
  });
  $('clear-library').addEventListener('click', () => {
    librarySelection.clear();
    renderLibrarySelection();
  });
  $('pdf-files').addEventListener('change', () => {
    if (!shared && selectedFiles().length) librarySelection.clear();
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
    if (jsonDirty) {
      $('review-json').value=JSON.stringify(reviewIds(current.data.rawReview,current.data.rawReview),null,2);
      jsonDirty=false;
    }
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
    applyingChanges=true;
    updatePendingActions();
    try { await validate(reviewIds(JSON.parse($('review-json').value), current.data.rawReview, true)); }
    catch (error) { message(error.message, true); }
    finally { applyingChanges=false; updatePendingActions(); }
  });
  $('review-json').addEventListener('input',()=>{jsonDirty=true;updatePendingActions();});
  window.addEventListener('beforeunload', event => {
    if (!isDirty()) return;
    event.preventDefault();
    event.returnValue = '';
  });
  const downloadName = () => outputGroup(current) ? [current.file.name,current.data.debtPurpose,assignedDebt(current)].filter(Boolean).join('.') : current.file.name;
  $('download-json').addEventListener('click', () => {
    if (current) download(`${downloadName()}.review.json`, JSON.stringify(current.data.rawReview, null, 2), 'application/json');
  });
  $('download-rows').addEventListener('click', () => {
    if (!current) return;
    const legacy = $('schema-legacy').checked;
    const rows = legacy ? current.data.legacyRows : current.data.sqlRows;
    download(`${downloadName()}.${legacy ? 'legacy-rows' : 'sql-rows'}.json`, JSON.stringify(rows, null, 2), 'application/json');
  });
  $('download-sql').addEventListener('click', async () => {
    if (shared && current) {
      const entry=current;
      const preview=()=>exportSql([savedRun(entry)], 'Review '+entry.id.slice(0,8));
      if (!$('schema-legacy').checked && !entry.data.insertsSql) return preview();
      try {
        const {data}=await reviewHistory.api(reviewHistory.reviewPath(entry.id,entry.version.id));
        if (current!==entry || isDirty()) return;
        entry.data.insertsSql=data.insertsSql;
        entry.data.legacyInsertsSql=data.legacyInsertsSql;
        updatePendingActions();
        if (!$('schema-legacy').checked && !data.insertsSql) return preview();
        if ($('download-sql').disabled) return message('SQL unavailable for this schema.',true);
      } catch (e) { return message(e.message,true); }
    }
    if (!current) return;
    const legacy = $('schema-legacy').checked;
    const sql = legacy ? current.data.legacyInsertsSql : current.data.insertsSql;
    if (sql) download(`${downloadName()}.${legacy ? 'original' : 'detailed'}.inserts.sql`, sql, 'application/sql');
  });
  $('download-csv').addEventListener('click', () => {
    if (!current) return;
    const name = $('table-choice').value;
    const legacy = $('schema-legacy').checked;
    const columns = [...(legacy ? current.data.manifest.legacy_table_columns[name] : current.data.manifest.table_columns[name]), 'source_file_path'];
    const source = current.data.reviewContext.source_ref || current.file.name;
    const rows = (legacy ? current.data.legacyRows[name] : current.data.sqlRows[name])
      .map(row => ({ ...row, source_file_path: source }));
    download(`${downloadName()}.${name}.csv`, csv(rows, columns), 'text/csv');
  });
  restorePromise = restore();
  restorePromise.then(pending => pending.length && extract(pending)).catch(error => message(error.message, true));
  renderLibrarySelection();
  browseLibrary().catch(error => { $('library-status').textContent = error.message; });
})();
