const sourcePageTools = (() => {
  const labels = {
    cfd_name: 'District', agency: 'Agency', base_fiscal_year: 'Base fiscal year',
    'escalation.rate': 'Escalation rate', class_name: 'Class name', max_tax_rate: 'Base maximum',
    backup_tax_rate: 'Backup tax', land_use: 'Land use', max_tax_unit: 'Unit'
  };

  function log(result) {
    return result.sourcePages ?? result.approval?.sourcePages
      ?? (result.suggestedSourcePage ? { suggestedPage: result.suggestedSourcePage, anchors: [] } : null);
  }

  function anchor(result, field, schedule, rate) {
    const [scheduleType] = (schedule ?? '').split(':');
    const matches = (log(result)?.anchors ?? []).filter(item => item.field === field
      && (schedule
        ? (item.schedule === schedule || item.schedule === scheduleType) && item.classId === rate.class_id
        : !item.schedule));
    if (matches.length === 1) return matches[0];
    return matches.find(item => item.displayOrder === rate?.display_order);
  }

  function rowPage(result, schedule, rate) {
    const matching = anchor(result, 'max_tax_rate', schedule, rate) ?? anchor(result, 'class_name', schedule, rate);
    return matching ? { page: matching.page, matched: true }
      : { page: log(result)?.suggestedPage, matched: false };
  }

  function pageButton(result, page, label = `PDF page ${page}`, title = label) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary source-page-link';
    button.textContent = label;
    button.title = title;
    button.disabled = !result.file || Boolean(result.approval?.sqlRunAt);
    button.addEventListener('click', () => sourceReview.goToPage(page));
    return button;
  }

  function renderLog(result, onLocate, onDownload) {
    const evidence = log(result);
    const saved = result.sourcePages || result.approval?.sourcePages;
    const section = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'Source page log';
    section.open = Boolean(result.sourceLogOpen);
    section.addEventListener('toggle', () => { result.sourceLogOpen = section.open; });
    section.append(summary);

    if (evidence?.suggestedPage) {
      const p = document.createElement('p');
      p.className = 'muted';
      p.append('Suggested rate table start · ', pageButton(result, evidence.suggestedPage));
      section.append(p);
    }
    if (evidence?.anchors?.length) {
      const list = document.createElement('ul');
      for (const item of evidence.anchors) {
        const entry = document.createElement('li');
        const [scheduleType, scheduleId] = (item.schedule ?? '').split(':');
        const scope = item.schedule
          ? `${scheduleType === 'one_time_taxes' ? 'One-time taxes' : 'Rate schedule'} ${scheduleId ? `· Schedule ${scheduleId} ` : ''}row ${item.displayOrder ?? item.classId} · `
          : '';
        entry.append(`${scope}${labels[item.field] ?? item.field} · ${item.value} · `,
          pageButton(result, item.page));
        list.append(entry);
      }
      section.append(list);
    } else {
      const status = document.createElement('p');
      status.className = 'muted';
      status.textContent = saved ? 'No specific fields could be matched to one page.' : 'No field page matches were saved for this run.';
      section.append(status);
    }

    const actions = document.createElement('div');
    actions.className = 'row';
    if (!saved && result.file && !result.approval) {
      const locate = document.createElement('button');
      locate.type = 'button';
      locate.className = 'secondary';
      locate.textContent = result.locatingSourcePages ? 'Finding pages…' : 'Find pages in saved PDF';
      locate.disabled = Boolean(result.locatingSourcePages);
      locate.addEventListener('click', onLocate);
      actions.append(locate);
    }
    if (evidence?.suggestedPage || evidence?.anchors?.length) {
      const download = document.createElement('button');
      download.type = 'button';
      download.className = 'secondary';
      download.textContent = 'Download page log';
      download.addEventListener('click', onDownload);
      actions.append(download);
    }
    if (actions.childElementCount) section.append(actions);
    return section;
  }

  return { log, anchor, rowPage, pageButton, renderLog };
})();
