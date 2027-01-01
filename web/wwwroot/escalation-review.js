const escalationReview = (() => {
  const names = {
    0: 'No escalation', 1: 'Fixed percentage', 5: 'Fixed amount', 10: 'Index',
    11: 'Index with floor', 12: 'Index with cap', 13: 'Index with floor and cap',
    14: 'Index plus percentage', 19: 'Custom index', 30: 'ENRCCI',
    31: 'ENRCCI with floor', 32: 'ENRCCI with cap', 33: 'ENRCCI with floor and cap',
    40: 'Average of two indices'
  };
  const purposes = ['Unknown', 'Facilities', 'Services', 'Maintenance', 'Environment'];
  const exceptions = {discretionary: 'Discretionary', staged: 'Staged'};
  const indexNames = new Set(Object.entries(names).filter(([id]) => Number(id) >= 10).map(([, name]) => name));

  // Derive the UI group from the original prediction, including older saved batches.
  function methodGroup(p) {
    // Earlier unsplit predictions need review before a class can be assigned a rule.
    if (p.method === 'Class-specific') return 'Unresolved';
    if (indexNames.has(p.method) || (p.method === 'Mixed' && p.rules?.length &&
        p.rules.every(r => indexNames.has(r.name)))) return 'Index';
    return p.method;
  }
  const methodOrder = ['No escalation', 'Fixed percentage', 'Fixed amount', 'Discretionary', 'Index',
    'Staged', 'Mixed', 'Other complex', 'Unresolved'];

  function mixedMethods(prediction) {
    const methods = new Set();
    for (const rule of prediction.rules ?? []) {
      methods.add(methodGroup({method:rule.name}));
      if (rule.indexType) methods.add('Index');
    }
    return methodOrder.filter(method => method !== 'Mixed' && methods.has(method));
  }

  function methodLabel(prediction) {
    const group = methodGroup(prediction);
    if (group !== 'Mixed') return group;
    const methods = mixedMethods(prediction);
    return methods.length ? group + ' · ' + methods.join(' + ') : group;
  }

  // Only interactive filters opt in to Mixed schedules. Saved review rules
  // keep their original matching semantics in values() below.
  function filterValues(entry, key, includeMixed = false) {
    if (key !== 'method') return values(entry, key);
    const group = methodGroup(entry.prediction);
    return includeMixed && group === 'Mixed' ? [group, ...mixedMethods(entry.prediction)] : [group];
  }

  function restoreRule(rule) {
    const methods = rule.filters.method;
    if (rule.groupedMethods || !methods?.some(m => indexNames.has(m) || m === 'Mixed')) return rule;
    // An existing rule for plain Index authorized only type 10.
    const {method, ...filters} = rule.filters;
    return {...rule, filters:{...filters, originalMethod:method}};
  }
  const unique = values => [...new Set(values)].sort();
  const label = value => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const count = values => values.every(Boolean) ? String(unique(values).length) : 'Unknown';

  const allocationLabels = new Map([
    ['all', 'Required throughout'], ['some', 'Mixed'], ['none', 'Not required']
  ]);

  function snapshot(data) {
    const schedules = data.sqlRows.cfd_schedules;
    const rates = data.sqlRows.cfd_rates;
    const profile = data.manifest.escalation_profile;
    const methods = unique(schedules.map(s => names[s.escalation_type_id] || 'Unresolved'));
    const parameters = unique(schedules.map(s => JSON.stringify([s.escalation_rate,
      s.escalation_rate_min, s.escalation_rate_max, s.escalation_series_id,
      s.escalation_index_year, s.escalation_index_period, s.escalation_start_date, s.escalation_end_date])));
    const method = exceptions[profile?.status] || (profile?.status === 'complex' ? 'Other complex' :
      profile?.status === 'mixed' ? 'Mixed' :
      profile?.status === 'unresolved' || methods.includes('Unresolved') ? 'Unresolved' :
      methods.length > 1 || (!profile && parameters.length > 1) ? 'Mixed' : methods[0]);
    const supported = !!(profile?.supported && data.sourceHash && data.extractionModel &&
      profile.status === 'single' && [0, 1].includes(profile.type_id));
    const components = data.manifest.variant_identification?.components || [];
    const types = unique([...(data.manifest.calculation_type_matches || [])
      .filter(m => m.code && m.status !== 'conflict').map(m => 'Type ' + m.code),
      ...components.filter(c => c.calculation_type_code).map(c => 'Type ' + c.calculation_type_code)]);
    const classes = rates.map(r => {
      const id = label(r.class_id);
      return id && JSON.stringify([r.cfd_schedule_id, id]);
    });
    const facts = new Map((data.reviewContext.schedule_facts || []).map(f => [f.schedule_key, f]));
    return {
      allocation: allocationLabels.get(data.manifest.allocation_scope),
      method, supported, model: data.extractionModel || 'Earlier save', hash: data.sourceHash,
      reason: profile?.reason || 'Earlier save without page verification. Check against the PDF.',
      purpose: unique(schedules.map(s => purposes[s.rate_type_id] || 'Unknown')),
      area: unique(schedules.map(s => label(s.cfd_area) || 'Unknown')),
      areas: count(schedules.map(s => label(s.cfd_area))),
      basis: unique(rates.map(r => label(r.max_tax_unit) || (r.max_tax_text ? 'Formula' : 'Unknown'))),
      selectors: components.length ? unique(components.flatMap(c => c.selectors?.length ?
        c.selectors.map(v => v.replaceAll('_', ' ')) : c.valid === false ? 'Unknown' : 'Flat rate')) : ['Unknown'],
      types: types.length ? types : ['Unknown'], classes: classes.some(Boolean) ? count(classes.filter(Boolean)) : 'Unknown',
      rules: data.rawReview.cfd_schedules.map(s => ({
        name: exceptions[facts.get(s.schedule_key)?.escalation_exception] ||
          (facts.get(s.schedule_key)?.complex_escalation ? 'Other complex' : names[s.escalation_type_id] || 'Unresolved'),
        indexType: indexNames.has(names[s.escalation_type_id]) ? names[s.escalation_type_id] : undefined,
        basis: s.escalation_type_id === 0 ? facts.get(s.schedule_key)?.no_escalation_basis : undefined,
        justification: s.escalation_type_id === 0 ? facts.get(s.schedule_key)?.no_escalation_reason : undefined,
        fields: Object.fromEntries(Object.entries(s).filter(([k,v]) =>
          k.startsWith('escalation_') && v != null && k !== 'escalation_type_id')),
        evidence: data.reviewContext.evidence.filter(a => a?.record_key === s.schedule_key &&
          String(a.field_name).startsWith('escalation'))
      }))
    };
  }

  function interval(correct, total) {
    if (!total) return null;
    const z = 1.96, p = correct / total, adjust = z*z / total;
    const mid = p + adjust / 2, spread = z * Math.sqrt((p*(1-p) + adjust/4) / total);
    return [(mid-spread)/(1+adjust), (mid+spread)/(1+adjust)];
  }

  const verdict = entry => entry.history?.at(-1)?.decision || 'Unchecked';
  // A reviewer may inspect the original after someone else has saved a correction.
  // Its check belongs to the prediction. The new revision keeps its own queue state.
  const originalVerdict = entry => (entry.originalHistory ?? entry.history)?.at(-1)?.decision || 'Unchecked';
  const knownOriginal = e => !!(e.prediction?.hash && e.prediction.model && e.prediction.model !== 'Earlier save' &&
    !e.duplicate && !e.run?.outputGroup && !e.data?.outputGroup && !e.originalDraft && !e.data?.validationError &&
    (!e.run || (!e.run.import && e.run.engine !== 'unavailable' && e.run.versions[0].kind === 'Original review')));
  const sampleable = e => knownOriginal(e) && !e.data?.debtWarning && !e.edited && verdict(e) === 'Unchecked';
  function summarize(entries) {
    const sample = entries.filter(e => knownOriginal(e) && ['Correct','Incorrect'].includes(originalVerdict(e)));
    const correct = sample.filter(e => originalVerdict(e) === 'Correct').length;
    const checked = sample.length;
    const pending = entries.filter(e => verdict(e) === 'Unchecked');
    // Keep one accuracy group. Only direct evidence can authorize a batch decision.
    const targets = pending.filter(e => sampleable(e) && e.prediction.supported &&
      !e.prediction.rules?.some(rule => rule.basis === 'inferred'));
    const bounds = interval(correct, checked);
    const eligible = bounds?.[0] >= .90 && sample.every(e => e.prediction.supported);
    return { correct, checked, bounds, pending, sample, targets, eligible };
  }
  // Routing is reversible. It never records a verdict or grants batch approval.
  const defaultRules = () => [{ filters: {method: ['Fixed percentage']}, minimum: null }];
  function values(entry, key) {
    if (key === 'method') {
      const p = entry.prediction, group = methodGroup(p);
      const result = [group];
      // Surface relevant schedules without routing mixed RMAs through simple-method rules.
      if (group !== 'Index' && p.rules?.some(r => r.indexType || indexNames.has(r.name))) result.push('Index');
      if (group !== 'Discretionary' && p.rules?.some(r => r.name === 'Discretionary')) result.push('Discretionary');
      return result;
    }
    if (key === 'originalMethod') return [entry.prediction.method];
    if (key === 'check') return [entry.check];
    // A missing assessment on an older save is not evidence of zero allocation.
    if (key === 'allocation') return entry.prediction.allocation ? [entry.prediction.allocation] : [];
    return [].concat(entry.prediction[key] ?? 'Unknown');
  }
  function evaluateRule(entries, rule) {
    const criteria = Object.entries(rule.filters);
    const matches = entries.filter(e => criteria.length && knownOriginal(e) &&
      criteria.every(([key, selected]) => values(e, key).some(v => selected.includes(v))));
    const { correct, checked, bounds, pending } = summarize(matches);
    const active = rule.minimum === null || (bounds !== null && bounds[0] >= rule.minimum / 100);
    const targets = active ? pending.filter(e => !e.edited && !e.data?.debtWarning && !e.data?.validationError &&
      methodGroup(e.prediction) !== 'Unresolved') : [];
    return { correct, checked, bounds, active, targets, count: matches.length };
  }

  function reviewStatus(entry, optionalRule) {
    const decision = verdict(entry);
    if (decision === 'Correct' || decision === 'Batch approved') return 'Reviewed';
    if (decision !== 'Unchecked') return 'Needs attention';
    return optionalRule ? 'Review optional' : 'Review required';
  }
  return { snapshot, methodGroup, methodOrder, restoreRule, interval, verdict, summarize, defaultRules, sampleable, knownOriginal,
    allocationLabels, values, filterValues, methodLabel, evaluateRule, reviewStatus };
})();
if (typeof module !== 'undefined') module.exports = escalationReview;
