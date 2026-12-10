function renderRateReview(result, onEdit) {
  const tableArea = document.getElementById('rate-table');
  const metadata = document.getElementById('rate-metadata');
  tableArea.replaceChildren();
  metadata.replaceChildren();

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

  for (const [name, value] of [
    ['District', source.cfd_name], ['Agency', source.agency],
    ['Base fiscal year', source.base_fiscal_year], ['Computed fiscal year', yearLabel],
    ['Escalation', escalation.start ? `${escalationLabel} from ${escalation.start}` : escalationLabel]
  ]) {
    if (!value) continue;
    const field = document.createElement('div');
    field.append(cell('dt', name), cell('dd', value));
    metadata.append(field);
  }

  function editable(rate, key, name, type = 'text') {
    const input = document.createElement('input');
    input.type = type;
    if (type === 'number') input.step = 'any';
    input.value = rate[key] ?? '';
    input.setAttribute('aria-label', name);
    input.disabled = !!result.regenerating;
    input.addEventListener('input', () => {
      if (input.validity.badInput) return;
      rate[key] = type === 'number' ? (input.value === '' ? null : input.valueAsNumber) : input.value;
      onEdit(JSON.stringify(extraction, null, 2));
    });
    const td = document.createElement('td');
    td.append(input);
    return td;
  }

  for (const [title, rates, computed] of [
    ['Rate schedule', extraction.rate_classes, result.computed?.rateClasses],
    ['One-time taxes', extraction.one_time_taxes, result.computed?.oneTimeTaxes]
  ]) {
    if (!Array.isArray(rates) || rates.length === 0) continue;
    const table = document.createElement('table');
    const caption = table.createCaption();
    caption.textContent = title;
    const header = table.createTHead().insertRow();
    for (const label of ['Class', 'Land use', 'Unit', 'Base maximum (USD)', 'Computed maximum (USD)', 'Backup tax (USD)']) {
      const th = cell('th', label);
      th.scope = 'col';
      header.append(th);
    }
    const body = table.createTBody();
    const money = (value) => Number.isFinite(value) ? amount.format(value) : '—';
    rates.forEach((rate, index) => {
      if (!rate || typeof rate !== 'object') return;
      const row = body.insertRow();
      const label = `${title}, row ${index + 1}`;
      const name = editable(rate, 'class_name', `${label}, class name`);
      if (rate.class_description) name.append(cell('small', rate.class_description));
      const current = cell('td', money(computed?.[index]?.maximum));
      current.dataset.computed = '';
      const backup = editable(rate, 'backup_tax_rate', `${label}, base backup tax`, 'number');
      const backupApplies = cell('label', 'Applies');
      backupApplies.className = 'inline backup-applies';
      const backupFlag = document.createElement('input');
      backupFlag.type = 'checkbox';
      backupFlag.checked = !!rate.backup_tax_flag;
      backupFlag.disabled = !!result.regenerating;
      backupFlag.setAttribute('aria-label', `${label}, backup tax applies`);
      backupFlag.addEventListener('change', () => {
        rate.backup_tax_flag = backupFlag.checked;
        onEdit(JSON.stringify(extraction, null, 2));
      });
      backupApplies.prepend(backupFlag);
      backup.append(backupApplies);
      if (rate.backup_tax_flag) {
        const computedBackup = cell('small', `Computed: ${money(computed?.[index]?.backup)}`);
        computedBackup.dataset.computedBackup = '';
        backup.append(computedBackup);
      }
      row.append(name, editable(rate, 'land_use', `${label}, land use`), editable(rate, 'max_tax_unit', `${label}, unit`),
        editable(rate, 'max_tax_rate', `${label}, base maximum`, 'number'), current, backup);
    });
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll';
    wrapper.append(table);
    tableArea.append(wrapper);
  }
  if (!tableArea.childElementCount) tableArea.textContent = 'No rate rows were extracted.';
}
