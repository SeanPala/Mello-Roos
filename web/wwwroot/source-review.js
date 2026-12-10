const sourceReview = (() => {
  const panel = document.getElementById('source-review');
  const panelLocation = document.getElementById('source-review-location');
  const dialog = document.getElementById('source-dialog');
  const expand = document.getElementById('source-expand');
  const close = document.getElementById('source-close');
  const back = document.getElementById('back-to-rates');
  const link = document.getElementById('source-pdf');
  const form = document.getElementById('source-page-form');
  const input = document.getElementById('source-page');
  const total = document.getElementById('source-page-count');
  const previous = document.getElementById('source-previous');
  const next = document.getElementById('source-next');
  const zoom = document.getElementById('source-zoom');
  const status = document.getElementById('source-status');
  const image = document.getElementById('source-image');
  const scroll = document.getElementById('source-image-scroll');
  let file;
  let request;
  let pageCount;
  let currentPage = 1;
  let downloadUrl;
  let imageUrl;

  function clearImage() {
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = null;
    image.removeAttribute('src');
    scroll.hidden = true;
    zoom.disabled = true;
  }

  async function showPage(page) {
    if (!file || !Number.isInteger(page) || page < 1 || (pageCount && page > pageCount)) return;

    request?.abort();
    const controller = new AbortController();
    request = controller;
    clearImage();
    currentPage = page;
    input.value = page;
    status.textContent = `Loading PDF page ${page}…`;
    previous.disabled = page <= 1;
    next.disabled = pageCount ? page >= pageCount : true;

    try {
      const data = new FormData();
      data.set('pdf', file);
      data.set('page', String(page));
      const response = await fetch('/api/source-page', { method: 'POST', body: data, signal: controller.signal });
      if (response.status === 404)
        throw new Error('This extractor instance does not have the PDF preview endpoint. You can still download the PDF.');
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error ?? error.detail ?? 'Page preview is unavailable. You can download the PDF.');
      }
      const rendered = await response.blob();
      if (controller.signal.aborted) return;

      pageCount = Number(response.headers.get('X-Pdf-Page-Count'));
      total.textContent = `of ${pageCount}`;
      input.max = pageCount;
      next.disabled = page >= pageCount;
      imageUrl = URL.createObjectURL(rendered);
      image.src = imageUrl;
      image.alt = `Source PDF, page ${page} of ${pageCount}`;
      status.textContent = '';
      scroll.hidden = false;
      zoom.disabled = false;
      scroll.scrollTop = 0;
      scroll.scrollLeft = 0;
    } catch (error) {
      if (!controller.signal.aborted)
        status.textContent = error instanceof TypeError ? 'Could not reach the PDF preview. You can download the PDF.' : error.message;
    } finally {
      if (request === controller) request = null;
    }
  }

  function movePanel(container) {
    const position = [scroll.scrollLeft, scroll.scrollTop];
    container.append(panel);
    scroll.scrollTo(...position);
  }

  expand.addEventListener('click', () => {
    dialog.showModal();
    movePanel(dialog);
    close.hidden = false;
    expand.hidden = true;
    back.hidden = true;
    close.focus();
  });
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    movePanel(panelLocation);
    close.hidden = true;
    expand.hidden = !file;
    back.hidden = false;
    if (!expand.hidden) expand.focus({ preventScroll: true });
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    showPage(input.valueAsNumber);
  });
  previous.addEventListener('click', () => showPage(currentPage - 1));
  next.addEventListener('click', () => showPage(currentPage + 1));
  zoom.addEventListener('click', () => {
    zoom.textContent = scroll.classList.toggle('source-zoomed') ? 'Fit width' : 'Zoom in';
  });

  return {
    goToPage(page, scrollToViewer = true) {
      if (!file || !Number.isInteger(page) || page < 1) return;
      if (page !== currentPage || (!imageUrl && !request)) showPage(page);
      if (scrollToViewer) {
        panel.focus({ preventScroll: true });
        panel.scrollIntoView({ block: 'start' });
      }
    },
    open(source, suggestedPage) {
      if (file === source && file) return;
      request?.abort();
      request = null;
      clearImage();
      if (downloadUrl) URL.revokeObjectURL(downloadUrl);
      downloadUrl = source ? URL.createObjectURL(source) : null;
      if (!source && dialog.open) dialog.close();
      link.hidden = !source;
      expand.hidden = !source || dialog.open;
      link.removeAttribute('href');
      if (source) {
        link.href = downloadUrl;
        link.download = source.name || 'RMA.pdf';
      }

      file = source;
      pageCount = null;
      scroll.classList.remove('source-zoomed');
      zoom.textContent = 'Zoom in';
      input.removeAttribute('max');
      total.textContent = '';
      form.hidden = !source;
      status.textContent = source ? '' : 'No saved PDF is available for this run.';
      if (source) showPage(suggestedPage || 1);
    }
  };
})();
