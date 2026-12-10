function createModelSettings($, api) {
  const details = $('model-settings');
  const enabled = $('use-personal-model');
  const keyInput = $('model-api-key');
  const providerInput = $('model-provider');
  const modelInput = $('discovered-model');
  const modelField = $('discovered-model-field');
  const find = $('find-models');
  const message = $('model-discovery-status');
  const jevInput = $('system-one-jev');
  const clairicInput = $('system-one-clairic');
  let catalog = null;
  let revision = 0;

  function setMessage(text, isError = false) {
    message.className = isError ? 'error' : 'muted';
    message.textContent = text;
    message.hidden = !text;
  }

  function updateSummary() {
    let label = 'Server default';
    if (enabled.checked) {
      const option = modelInput.selectedOptions[0];
      label = catalog?.supportsExtraction && option?.value ? option.textContent : 'Personal API key';
    }
    $('model-source-label').textContent = ' · ' + label;
  }

  function resetCatalog() {
    revision++;
    catalog = null;
    modelInput.replaceChildren();
    modelField.hidden = true;
    find.disabled = false;
    setMessage('');
    updateSummary();
  }

  function updateMode() {
    $('personal-model-settings').hidden = !enabled.checked;
    if (!enabled.checked) {
      keyInput.value = '';
      providerInput.value = '';
    }
    resetCatalog();
  }

  enabled.addEventListener('change', updateMode);
  keyInput.addEventListener('input', resetCatalog);
  providerInput.addEventListener('change', resetCatalog);
  modelInput.addEventListener('change', updateSummary);

  find.addEventListener('click', async () => {
    const key = keyInput.value.trim();
    if (!key) {
      setMessage('Enter an API key.', true);
      keyInput.focus();
      return;
    }
    resetCatalog();
    const lookup = revision;
    find.disabled = true;
    setMessage('Checking the key and loading its models…');
    try {
      const result = await api('/api/models/discover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: key, provider: providerInput.value || null }),
        cache: 'no-store'
      });
      if (lookup !== revision) return;
      catalog = result;
      const providerName = [...providerInput.options].find(option => option.value === result.provider)?.textContent;
      if (!result.models.length) {
        setMessage(providerName + ' returned no compatible models for this key.');
        return;
      }
      modelInput.add(new Option('Select a model', ''));
      for (const { id, label } of result.models) {
        modelInput.add(new Option(label === id ? id : label + ' (' + id + ')', id));
      }
      modelField.hidden = false;
      setMessage(result.supportsExtraction
        ? 'Key verified with ' + providerName + '. Select a model for extraction.'
        : 'Key verified with Cursor. You can select a Cloud Agents model here. PDF extraction uses the server default or a direct provider key.');
    } catch (err) {
      if (lookup === revision) setMessage(err.message, true);
    } finally {
      if (lookup === revision) find.disabled = false;
    }
  });

  function snapshot() {
    const jev = jevInput.value.trim();
    const clairic = clairicInput.value.trim();
    for (const [input, value] of [[jevInput, jev], [clairicInput, clairic]]) {
      if (value && !/^[a-z0-9][a-z0-9._:-]{0,199}$/i.test(value)) {
        details.open = true;
        input.setCustomValidity('Enter a model ID using letters, numbers, dots, hyphens, underscores, or colons.');
        input.reportValidity();
        input.setCustomValidity('');
        return null;
      }
    }
    if (!enabled.checked) return { personal: null, jev, clairic };

    const key = keyInput.value.trim();
    const model = modelInput.value;
    if (catalog?.supportsExtraction && key && model) {
      return { personal: { provider: catalog.provider, key, model }, jev, clairic };
    }

    details.open = true;
    if (catalog?.provider === 'cursor') {
      setMessage('Choose the server default or use an OpenAI, Anthropic, or Gemini key to extract PDFs.', true);
      enabled.focus();
    } else if (!catalog) {
      setMessage('Enter your API key and choose Find models first.', true);
      keyInput.focus();
    } else if (catalog.models.length) {
      setMessage('Choose a model before starting extraction.', true);
      modelInput.focus();
    }
    details.scrollIntoView({ block: 'nearest' });
    return null;
  }

  // Credentials are scoped to this page, including when restored from browser history.
  window.addEventListener('pagehide', () => {
    enabled.checked = false;
    updateMode();
  });

  updateMode();
  return { snapshot };
}
