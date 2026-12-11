function renderRateReview(result, onEdit) {
  const tableArea = document.getElementById('rate-table');
  const metadata = document.getElementById('rate-metadata');
  tableArea.replaceChildren();
  metadata.replaceChildren();

  const fieldsPanel = document.getElementById('source-fields');
  const fieldArea = document.getElementById('source-rate-fields');
  const rowChoice = document.getElementById('source-rate');
  fieldsPanel.hidden = true;
  rowChoice.replaceChildren();
  fieldArea.replaceChildren();

  let extraction;
  try {
    extraction = JSON.parse(result.draftJson ?? result.extractionJson);
    if (!extraction || typeof extraction !== 'object' || Array.isArray(extraction)) throw new Error();
  } catch {
    tableArea.textContent = 'The extraction JSON could not be read. Check the advanced editor.';
    return;
  }

  const source = extraction.source || {};
  const escalation = source.escalation || {};
  const amount = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
  const percent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 4 });
  const fiscalYear = result.runDate
    ? Number(result.runDate.slice(0, 4)) - (Number(result.runDate.slice(5, 7)) < 7 ? 1 : 0)
    : null;
  const yearLabel = fiscalYear ? `${fiscalYear}–${String(fiscalYear + 1).slice(-2)}` : '';
  const escalationLabel = {
    percent_annual: escalation.rate == null ? 'Annual percentage increase' : `${percent.format(escalation.rate)} annually`,
    multiplier_annual: escalation.multiplier == null ? 'Annual multiplier' : `×${escalation.multiplier} annually`,
    none: 'None'
  }[escalation.type] || (escalation.type ? String(escalation.type).replaceAll('_', ' ') : 'Unspecified');

  function cell(tag, value) {
    const element = document.createElement(tag);
    element.textContent = value;
    return element;
  }

  for (const [name, value, key] of [
    ['District', source.cfd_name, 'cfd_name'], ['Agency', source.agency, 'agency'],
    ['Base fiscal year', source.base_fiscal_year, 'base_fiscal_year'], ['Computed fiscal year', yearLabel],
    ['Escalation', escalation.start ? `${escalationLabel} from ${escalation.start}` : escalationLabel, 'escalation.rate']
  ]) {
    if (!value) continue;
    const field = document.createElement('div');
    const details = cell('dd', value);
    const anchor = key && sourcePageTools.anchor(result, key);
    if (anchor) details.append(' ', sourcePageTools.pageButton(result, anchor.page));
    field.append(cell('dt', name), details);
    metadata.append(field);
  }

  const rows = [];
  const money = (value) => Number.isFinite(value) ? amount.format(value) : '—';

  function change(row, property, value) {
    row.rate[property] = value;
    row.computedMaximum = null;
    if (property !== 'current_max_tax_rate' && row.rate.current_max_tax_rate == null && row.currentMaxInput)
      row.currentMaxInput.value = '';
    row.updateSummary();
    onEdit(JSON.stringify(extraction, null, 2));
  }

  function showFields(index) {
    const row = rows[index];
    result.sourceRateSelection = index;
    rowChoice.value = index;
    fieldArea.replaceChildren();
    const disabled = Boolean(result.rejectedAt || result.changingDisposition || result.regenerating || result.approval || result.savingApproval);
    const sqftNotApplicable = Boolean(row.rate.sqft_bounds_not_applicable);
    const sqftFieldsEmpty = row.rate.min_sqft == null && row.rate.max_sqft == null;
    for (const [key, name, type] of [
      ['class_name', 'Class name', 'text'],
      ['land_use', 'Land use', 'text'],
      ...(!sqftNotApplicable ? [
        ['min_sqft', 'Min sq ft', 'number'],
        ['max_sqft', 'Max sq ft', 'number']
      ] : []),
      ['max_tax_unit', 'Unit', 'text'],
      ['max_tax_rate', 'Base maximum (USD)', 'number'],
      ['current_max_tax_rate', 'Current maximum (USD)', 'number'],
      ['backup_tax_rate', 'Backup tax (USD)', 'number'],
      ['backup_tax_flag', 'Backup tax applies', 'checkbox']
    ]) {
      const label = cell('label', name);
      const input = document.createElement('input');
      input.type = type;
      input.disabled = disabled;
      if (key === 'current_max_tax_rate') row.currentMaxInput = input;
      if (type === 'checkbox') {
        label.className = 'inline';
        input.checked = Boolean(row.rate[key]);
        label.prepend(input);
      } else {
        if (type === 'number') input.step = 'any';
        const value = key === 'current_max_tax_rate'
          ? (row.rate.current_max_tax_rate ?? row.computedMaximum)
          : row.rate[key];
        input.value = value ?? '';
        label.append(input);
      }
      input.addEventListener('input', () => {
        if (input.validity.badInput) return;
        const value = type === 'checkbox' ? input.checked
          : type === 'number' ? (input.value === '' ? null : input.valueAsNumber) : input.value;
        change(row, key, value);
      });
      const evidenceKey = key === 'current_max_tax_rate' ? 'max_tax_rate' : key;
      const anchor = sourcePageTools.anchor(result, evidenceKey, row.scheduleKey, row.rate);
      if (anchor) {
        const field = document.createElement('div');
        field.className = 'source-rate-field';
        field.append(label, sourcePageTools.pageButton(result, anchor.page));
        fieldArea.append(field);
      } else {
        fieldArea.append(label);
      }
      if (key === 'current_max_tax_rate') {
        const partial = cell('small', '');
        partial.className = 'error';
        row.currentMaxStatus = partial;
        fieldArea.append(partial);
      }
      if (key === 'max_tax_rate') {
        const partial = cell('small', 'Partial extraction — base maximum is unavailable.');
        partial.className = 'error';
        partial.hidden = row.rate.max_tax_rate != null;
        fieldArea.append(partial);
      }
    }

    if (sqftNotApplicable || sqftFieldsEmpty) {
      const sqftAction = cell('button', sqftNotApplicable ? 'Restore sqft fields' : 'No min or max sqft present');
      sqftAction.type = 'button';
      sqftAction.className = 'secondary';
      sqftAction.disabled = disabled;
      sqftAction.addEventListener('click', () => {
        const notApplicable = !row.rate.sqft_bounds_not_applicable;
        row.rate.sqft_bounds_not_applicable = notApplicable;
        if (notApplicable) {
          row.rate.min_sqft = null;
          row.rate.max_sqft = null;
          extraction.flags = (extraction.flags || []).filter(flag =>
            flag !== `sqft_band_unparsed: ${row.rate.class_name || 'unnamed class'}`
            && flag !== `sqft_bounds_from_context: ${row.rate.class_name || 'unnamed class'}`);
        }
        change(row, 'sqft_bounds_not_applicable', notApplicable);
        showFields(index);
      });
      fieldArea.append(sqftAction);
    }
  }

  for (const [title, schedule, rates, computed] of [
    ['Rate schedule', 'rate_classes', extraction.rate_classes, result.computed?.rateClasses],
    ['One-time taxes', 'one_time_taxes', extraction.one_time_taxes, result.computed?.oneTimeTaxes]
  ]) {
    if (!Array.isArray(rates) || rates.length === 0) continue;
    const table = document.createElement('table');
    table.className = 'rate-summary';
    table.createCaption().textContent = title;
    const header = table.createTHead().insertRow();
    for (const label of ['Class', 'Land use', 'Min sq ft', 'Max sq ft', 'Unit', 'Base maximum', 'Computed maximum', 'Backup tax', 'Source']) {
      const th = cell('th', label);
      th.scope = 'col';
      header.append(th);
    }
    const body = table.createTBody();
    rates.forEach((rate, index) => {
      if (!rate || typeof rate !== 'object') return;
      const rowIndex = rows.length;
      const row = body.insertRow();
      const name = cell('th', '');
      name.scope = 'row';
      const className = cell('span', '');
      name.append(className);
      if (rate.class_description) name.append(cell('small', rate.class_description));

      const landUse = cell('td', '');
      const minSqft = cell('td', '');
      const maxSqft = cell('td', '');
      const unit = cell('td', '');
      const base = cell('td', '');
      const computedMaximum = cell('td', money(computed?.[index]?.maximum));
      computedMaximum.dataset.computed = '';
      const partialMaximum = cell('small', 'Partial extraction');
      partialMaximum.className = 'error';
      computedMaximum.append(partialMaximum);
      const backup = cell('td', '');
      const backupBase = cell('span', '');
      const computedBackup = cell('small', `Computed: ${money(computed?.[index]?.backup)}`);
      computedBackup.dataset.computedBackup = '';
      backup.append(backupBase, computedBackup);
      const action = cell('td', '');
      const scheduleKey = `${schedule}:${rate.schedule_id ?? 1}`;
      const location = sourcePageTools.rowPage(result, scheduleKey, rate);
      const edit = cell('button', 'Review');
      edit.type = 'button';
      edit.className = 'secondary rate-source-action';
      edit.addEventListener('click', () => {
        showFields(rowIndex);
        if (location.page && result.file && !result.approval?.sqlRunAt) {
          sourceReview.goToPage(location.page);
        } else {
          document.getElementById('source-review').focus({ preventScroll: true });
          document.getElementById('source-review').scrollIntoView({ block: 'start' });
        }
      });
      action.append(edit);
      if (location.page)
        action.append(cell('small', location.matched ? `PDF page ${location.page}` : `Table start · ${location.page}`));
      const option = new Option('', String(rowIndex));
      rowChoice.append(option);
      rows.push({
        rate, schedule, scheduleKey, location, computedMaximum: computed?.[index]?.maximum ?? null,
        updateSummary() {
          className.textContent = rate.class_name || 'Unnamed class';
          landUse.textContent = rate.land_use || '—';
          minSqft.textContent = Number.isFinite(rate.min_sqft) ? String(rate.min_sqft) : '—';
          maxSqft.textContent = Number.isFinite(rate.max_sqft) ? String(rate.max_sqft) : '—';
          unit.textContent = rate.max_tax_unit || '—';
          base.textContent = money(rate.max_tax_rate);
          const currentMaximum = rate.current_max_tax_rate ?? this.computedMaximum;
          computedMaximum.firstChild.textContent = money(currentMaximum);
          partialMaximum.hidden = currentMaximum != null;
          if (this.currentMaxStatus) {
            this.currentMaxStatus.hidden = currentMaximum != null;
            this.currentMaxStatus.textContent = rate.max_tax_rate == null
              ? 'Partial extraction — current maximum is unavailable.'
              : 'Apply changes to recalculate the current maximum.';
          }
          partialMaximum.textContent = rate.max_tax_rate == null
            ? 'Partial extraction'
            : 'Recalculate after applying changes';
          backupBase.textContent = rate.backup_tax_flag
            ? (rate.backup_tax_rate == null ? 'Applies' : money(rate.backup_tax_rate)) : '—';
          computedBackup.hidden = !rate.backup_tax_flag;
          option.textContent = `${title} · ${rate.class_name || `Row ${index + 1}`}`;
          edit.setAttribute('aria-label', `Review ${rate.class_name || `row ${index + 1}`}`);
        }
      });
      rows.at(-1).updateSummary();
      row.append(name, landUse, minSqft, maxSqft, unit, base, computedMaximum, backup, action);
    });
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll';
    wrapper.append(table);
    tableArea.append(wrapper);
  }
  if (!rows.length) {
    tableArea.textContent = 'No rate rows were extracted.';
    return;
  }

  fieldsPanel.hidden = false;
  rowChoice.onchange = () => {
    const index = Number(rowChoice.value);
    showFields(index);
    if (rows[index].location.page) sourceReview.goToPage(rows[index].location.page, false);
  };
  showFields(Math.min(result.sourceRateSelection ?? 0, rows.length - 1));
}
