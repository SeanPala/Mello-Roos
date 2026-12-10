const extractionComparison = (() => {
  const labels = {
    cfd_name: 'District name',
    base_fiscal_year: 'Base fiscal year',
    max_tax_rate: 'Base maximum',
    max_tax_unit: 'Unit',
    max_tax_qty: 'Quantity',
    max_tax_qty_source: 'Quantity source',
    backup_tax_flag: 'Backup tax applies',
    backup_tax_rate: 'Backup tax rate',
    backup_tax_text: 'Backup tax terms'
  };
  const label = (field) => labels[field] ?? field.replaceAll('_', ' ');
  const normalized = (value) => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value ?? null;

  function read(json) {
    try { return JSON.parse(json); }
    catch { return null; }
  }

  function matchRows(rows) {
    const keyed = new Map();
    const counts = new Map();
    for (const row of rows ?? []) {
      const name = normalized(row.class_name)?.toLowerCase() || `Class ${row.class_id}`;
      const occurrence = (counts.get(name) ?? 0) + 1;
      counts.set(name, occurrence);
      keyed.set(JSON.stringify([name, occurrence]), row);
    }
    return keyed;
  }

  function compare(earlierJson, laterJson) {
    const earlier = read(earlierJson);
    const later = read(laterJson);
    if (!earlier || !later) return null;

    const changes = [];
    function fields(section, before, after) {
      for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
        if (key === 'escalation') continue;
        const left = before?.[key];
        const right = after?.[key];
        if (normalized(left) !== normalized(right)) changes.push([section, label(key), left, right]);
      }
    }

    fields('RMA', earlier.source, later.source);
    fields('Escalation', earlier.source?.escalation, later.source?.escalation);
    for (const [key, section] of [['rate_classes', 'Rate schedule'], ['one_time_taxes', 'One-time taxes']]) {
      const before = matchRows(earlier[key]);
      const after = matchRows(later[key]);
      for (const id of new Set([...before.keys(), ...after.keys()])) {
        const oldRow = before.get(id);
        const newRow = after.get(id);
        const row = newRow ?? oldRow;
        const name = `${section} · ${row.class_name || `Class ${row.class_id}`}`;
        if (oldRow && newRow) {
          fields(name, oldRow, newRow);
        } else {
          const detail = [row.max_tax_rate, row.max_tax_unit].filter(value => value != null).join(' / ');
          const present = detail ? `Present · ${detail}` : 'Present';
          changes.push([name, 'Rate row', oldRow ? present : 'Absent', newRow ? present : 'Absent']);
        }
      }
    }
    return changes;
  }

  return { compare };
})();
