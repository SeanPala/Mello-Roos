// Source wording, catalog candidates and mechanical checks stay outside the Schedule export.
window.indexRefinement = (() => {
  const fields = {
    escalation_type_id: 'Method', escalation_series_id: 'Series', escalation_index_period: 'Observation',
    escalation_index_year: 'Reference year', escalation_rate: 'Spread', escalation_rate_min: 'Floor',
    escalation_rate_max: 'Cap', escalation_start_date: 'First increase', escalation_end_date: 'Last increase',
    escalation_description: 'Formula'
  };
  const detail = {
    calculation_basis: 'Calculation basis', operation_order: 'Order', rounding: 'Rounding', stages: 'Stages',
    discretion: 'Discretion', successor: 'Successor language'
  };
  const component = {
    publisher: 'Publisher', geography: 'Area', population: 'Population', frequency: 'Frequency',
    observation: 'Rule', period: 'Proposed period', reference_year: 'Reference year', comparison: 'Compared with',
    lag: 'Lag', weight: 'Weight'
  };
  const add = (root, tag, text, className) => {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    root.append(node);
    return node;
  };
  function facts(root, labels, values) {
    for (const [key, label] of Object.entries(labels)) {
      if (values[key] == null || values[key] === '') continue;
      const line = add(root, 'div');
      add(line, 'strong', label + ' ');
      add(line, 'span', values[key]);
    }
  }
  function citations(root, evidence) {
    if (!Array.isArray(evidence)) return;
    for (const citation of evidence) {
      if (!citation?.quote) continue;
      const quote = add(root, 'blockquote', null, 'review-issue');
      add(quote, 'small', 'Page ' + citation.page + ' · ' + (fields[citation.field_name] || citation.field_name?.replaceAll('_',' ')));
      add(quote, 'div', citation.quote);
    }
  }
  function changes(root, audit) {
    const changed = Object.entries(fields).filter(([key]) => audit.before?.[key] !== audit.after?.[key]);
    if (!changed.length) return add(root, 'p', 'No change to the Schedule fields.', 'muted');
    const table = add(add(root, 'div', null, 'table-scroll'), 'table');
    const header = add(add(table, 'thead'), 'tr');
    for (const text of ['Schedule field', 'Input', 'Validated candidate']) add(header, 'th', text);
    const body = add(table, 'tbody');
    for (const [key, label] of changed) {
      const row = add(body, 'tr');
      add(row, 'th', label).scope = 'row';
      add(row, 'td', audit.before?.[key] ?? '—');
      add(row, 'td', audit.after?.[key] ?? '—');
    }
  }
  // A partial acceptance must carry only the selected facts' citations.
  // Preserve other Schedules, the reviewer's notes and every Rate anchor.
  function mergeEvidence(combined, proposed, chosen) {
    const parent = combined.review_context;
    const incoming = proposed.review_context;
    const report = incoming.index_refinement;
    const scope = s => JSON.stringify([s.rate_type_id, s.cfd_area, s.description_short || s.description]);
    const picked = new Map();
    for (const change of chosen) {
      if (change.target?.type !== 'cfd_schedules' || !Object.hasOwn(fields, change.field)) continue;
      const schedule = combined.cfd_schedules[change.target.index];
      if (!picked.has(schedule)) picked.set(schedule,new Set());
      picked.get(schedule).add(change.field);
    }
    if (!picked.size) return;
    const saved = [];
    for (const [row, selected] of picked) {
      const matches = proposed.cfd_schedules.filter(s => scope(s) === scope(row));
      const source = matches[0];
      const audit = report.schedules.find(a => a.schedule_key === source?.schedule_key);
      if (matches.length !== 1 || !audit || audit.status !== 'governing_index')
        throw new Error('Check the Schedule scope and cited index rule before applying this proposal.');
      const same = key => (row[key] ?? null) === (source[key] ?? null);
      const requireTogether = keys => {
        if (!keys.some(k => selected.has(k))) return;
        const missing = keys.filter(k => !same(k));
        if (missing.length)
          throw new Error('Review dependent changes for Schedule ' + row.schedule_key + ' · ' +
            missing.map(k => fields[k]).join(', '));
      };
      requireTogether(['escalation_type_id','escalation_rate','escalation_rate_min','escalation_rate_max']);
      requireTogether(['escalation_series_id','escalation_index_period','escalation_index_year']);
      if (row.escalation_start_date && row.escalation_end_date && row.escalation_start_date > row.escalation_end_date)
        throw new Error('Review the first and last adjustment dates together.');
      if (selected.has('escalation_type_id')) {
        const fact = parent.schedule_facts?.find(f => f.schedule_key === row.schedule_key);
        if (fact) {
          delete fact.no_escalation_basis;
          delete fact.no_escalation_reason;
        }
      }
      const fieldsToCopy = new Set(selected);
      if (selected.has('escalation_index_period')) fieldsToCopy.add('index_observation');
      const relevant = (e,key) => e.table_name === 'cfd_schedules' && e.record_key === key &&
        fieldsToCopy.has(e.field_name);
      parent.evidence = parent.evidence.filter(e => !relevant(e,row.schedule_key));
      for (const citation of incoming.evidence.filter(e => relevant(e,source.schedule_key)))
        parent.evidence.push({...citation,record_key:row.schedule_key});
      saved.push({...structuredClone(audit), schedule_key:row.schedule_key, selected_fields:[...selected],
        catalog:report.catalog});
    }
    const existing = parent.index_refinement;
    for (const audit of existing?.schedules || []) {
      if (!saved.some(s => s.schedule_key === audit.schedule_key))
        saved.push({...audit,catalog:audit.catalog ?? existing.catalog});
    }
    parent.index_refinement = {catalog:report.catalog,schedules:saved};
  }
  function render(root, result) {
    const report = result?.reviewContext?.index_refinement;
    if (!Array.isArray(report?.schedules)) return;
    const panel = add(root, 'section');
    add(panel, 'h3', 'Index refinement');
    const catalog = typeof report.catalog === 'string' ? report.catalog : '';
    add(panel, 'p', catalog ? 'Series catalog ' + catalog.slice(0, 12) + ' · Machine proposal' :
      'No series catalog · Machine proposal', 'muted').title = catalog;
    for (const audit of report.schedules) {
      if (!audit?.proposal) continue;
      const proposal = audit.proposal;
      const item = add(panel, 'details');
      const status = {non_index: 'No governing index', unresolved: 'Needs review', governing_index: 'Governing index'}[audit.status];
      add(item, 'summary', 'Schedule ' + audit.schedule_key + ' · ' + (status || 'Check source'));
      if (Array.isArray(audit.selected_fields))
        add(item, 'p', 'Chosen from this proposal · ' + audit.selected_fields.map(k => fields[k]).join(', '));
      if (typeof audit.catalog === 'string' && audit.catalog !== catalog)
        add(item, 'small', 'Earlier series catalog ' + audit.catalog.slice(0,12)).title = audit.catalog;
      add(item, 'p', proposal.reason);
      changes(item, audit);
      if (Array.isArray(audit.notes))
        for (const note of audit.notes) add(item, 'p', note, 'review-issue');
      facts(item, detail, proposal);
      citations(item, proposal.evidence);
      if (!Array.isArray(proposal.indices)) continue;
      for (const [i, reading] of proposal.indices.entries()) {
        if (!reading) continue;
        add(item, 'h4', reading.name || 'Index ' + (i+1));
        facts(item, component, reading);
        if (Array.isArray(reading.candidate_series_ids))
          add(item, 'div', 'Proposed IDs · ' + (reading.candidate_series_ids.join(', ') || 'None'));
        const matching = audit.matches?.[i];
        if (Array.isArray(matching))
          add(item, 'div', 'Catalog wording matches · ' + (matching.join(', ') || 'None'));
        citations(item, reading.evidence);
      }
    }
  }
  return {render,mergeEvidence};
})();
