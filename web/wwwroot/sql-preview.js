// The selection and revision IDs are fixed when the dialog opens. Polling can
// continue to update the live queue while the saved SQL is being fetched.
const sqlPreview = (() => {
  const element = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  // Keep all labels in single-line SQL comments, including in SQLCMD mode.
  const comment = text => '-- ' + text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')
    .replaceAll('$(', '$ (') + '\n';
  const count = (n, noun, plural = noun + 's') => n + ' ' + (n === 1 ? noun : plural);

  async function open({runs, title, api, dirty, download}) {
    if (document.querySelector('#sql-preview-dialog[open]')) return;
    const selection = runs.map(r => ({
      id:r.id, batch:r.batch, revision:r.head, pdf:r.pdf, status:r.status,
      group:r.outputGroup || r.id, source:[r.input.relativePath || r.input.name, r.debtPurpose].filter(Boolean).join(' · ')
    }));
    const batches = new Set(selection.map(r => r.batch)).size;
    const scope = [title, count(selection.length, 'run'), count(batches, 'batch', 'batches')].join(' · ');
    const controller = new AbortController();
    const dialog = element('dialog');
    dialog.id = 'sql-preview-dialog';
    const heading = element('h2', 'SQL preview');
    heading.id = 'sql-preview-heading';
    dialog.setAttribute('aria-labelledby', heading.id);
    const status = element('p', 'Preparing saved revisions…');
    status.id = 'sql-preview-status';
    status.setAttribute('role', 'status');
    const progress = element('progress');
    progress.setAttribute('aria-label', 'Runs checked');
    progress.max = selection.length || 1;
    progress.value = 0;
    const error = element('p', '', 'error');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    const actions = element('div', '', 'row');
    const close = element('button', 'Close', 'secondary');
    const save = element('button', 'Download SQL');
    close.type = save.type = 'button';
    save.id = 'save-sql-preview';
    save.disabled = true;
    close.onclick = () => dialog.close();
    dialog.onclose = () => { controller.abort(); dialog.remove(); };
    actions.append(close, save);
    dialog.append(heading, element('p', scope, 'muted'), status, progress, error, actions);
    document.body.append(dialog);
    dialog.showModal();

    const parts = [], skipped = [], seen = new Map();
    let inserts = 0, drafts = 0, held = 0, unchecked = 0, flagged = 0, repeats = 0, unbound = 0;
    function append(run, result) {
      const verdict = result?.verdict || 'Unchecked';
      const label = run.source + ' · Batch ' + run.batch + ' · Run ' + run.id;
      parts.push(comment(label), comment('Revision ' + (run.revision || 'none') +
        ' · ' + run.status + ' · Escalation ' + verdict));
      if (!result?.sql?.trim()) {
        const reason = result?.reason || (run.revision ? 'SQL unavailable' : 'No saved revision · ' + run.status);
        skipped.push(run.source + ' — ' + reason);
        parts.push(comment('SKIPPED · ' + reason), '\n');
        return;
      }
      if (result.held) {
        held++;
        parts.push(comment('WARNING · A review hold is still in effect.'));
      }
      if (result.reason) parts.push(comment(result.reason));
      if (verdict === 'Unchecked') unchecked++;
      if (verdict === 'Incorrect' || verdict === 'Unsure') flagged++;
      if (run.pdf && seen.has(run.pdf) && seen.get(run.pdf)!==run.group) {
        repeats++;
        parts.push(comment('WARNING · This PDF already appears in this file.'));
      }
      if (run.pdf) seen.set(run.pdf,run.group);
      if (result.draft) {
        drafts++;
        parts.push(comment('DRAFT · Read-only SELECT of unvalidated data.'));
      } else {
        inserts++;
        if (result.sql.includes('DECLARE @debt_id int = NULL;')) unbound++;
      }
      // Keep each script intact, including its actor and Debt ID guards.
      parts.push(result.sql, '\nGO\n\n');
    }
    function checkEdits() {
      if (dirty()) throw new Error('Apply or discard pending changes before downloading SQL.');
    }
    function fail(e) {
      progress.hidden = true;
      save.disabled = true;
      status.textContent = 'No file was downloaded.';
      error.textContent = e.message || 'Could not prepare SQL. Close this dialog and try again.';
      error.hidden = false;
    }
    try {
      checkEdits();
      for (let i = 0; i < selection.length; i += 20) {
        const group = selection.slice(i, i + 20);
        const requested = group.filter(r => r.revision);
        const pairs = requested.map(r => encodeURIComponent(r.id) + ':' + encodeURIComponent(r.revision));
        const data = pairs.length ? await api('/api/history/sql-previews?items=' + pairs.join(','),
          {signal:controller.signal}) : [];
        if (!dialog.open) return;
        if (!Array.isArray(data) || data.length !== requested.length || requested.some((r, index) => {
          const item = data[index];
          return item?.id !== r.id || item.revision !== r.revision ||
            (item.sql !== null && typeof item.sql !== 'string') ||
            typeof item.held !== 'boolean' || typeof item.draft !== 'boolean';
        })) throw new Error('The returned SQL did not match the saved revisions. Refresh and try again.');
        let index = 0;
        for (const run of group) append(run, run.revision ? data[index++] : null);
        progress.value = i + group.length;
        status.textContent = 'Checked ' + progress.value + ' of ' + selection.length + ' runs…';
      }
      checkEdits();
      progress.hidden = true;
      const coverage = [count(inserts, 'insert script'), count(drafts, 'read-only draft'), skipped.length + ' skipped'].join(' · ');
      status.textContent = coverage;
      const warnings = [
        held && held + ' on hold. Check confirmed errors against the source before use.',
        unchecked && unchecked + ' without an escalation check.',
        unbound && count(unbound, 'script') + (unbound === 1 ? ' needs' : ' need') + ' a Debt ID before use.',
        flagged && flagged + ' marked Incorrect or Unsure.',
        repeats && count(repeats, 'repeat') + ' of previously included PDFs. Check for duplicate inserts.',
        drafts && 'Drafts contain read-only SELECT statements with unvalidated data.'
      ].filter(Boolean);
      if (warnings.length) {
        const warning = element('div', '', 'review-issue');
        warning.append(element('strong', 'Review before use'));
        for (const text of warnings) warning.append(element('div', text));
        error.before(warning);
      }
      if (skipped.length) {
        const details = element('details');
        const list = element('ul');
        for (const text of skipped.slice(0, 8)) list.append(element('li', text));
        details.append(element('summary', skipped.length > 8 ? 'First 8 skipped runs' : 'Skipped runs'), list);
        error.before(details);
      }
      if (!inserts && !drafts) {
        error.before(element('p', 'No saved SQL or draft data is available for this selection.'));
        return;
      }
      const notice = 'This preview does not approve reviews, clear holds or run SQL.';
      error.before(element('p', notice + (skipped.length ? ' The file lists each skipped run and its reason.' : ''), 'muted'));
      const file = new Blob([comment('SQL review preview · ' + scope), comment(coverage), comment(notice),
        ...warnings.map(comment), '\n', ...parts], {type:'application/sql;charset=utf-8'});
      save.disabled = false;
      save.onclick = () => {
        try {
          checkEdits();
          const name = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 80);
          download((name || 'review') + '.preview.sql', file, 'application/sql');
          dialog.close();
        } catch (e) { fail(e); }
      };
    } catch (e) {
      if (dialog.open) fail(e);
    }
  }
  return {open};
})();
