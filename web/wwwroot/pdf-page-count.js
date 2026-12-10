const showPdfPageCount = (() => {
  const pending = [];
  let worker;
  let current;
  let unavailable = false;

  function display(task, count) {
    if (!task?.isCurrent()) return;
    task.label.textContent = count === null ? 'Page count unavailable' : `${count} ${count === 1 ? 'page' : 'pages'}`;
  }

  function next() {
    if (current) return;
    while (pending.length) {
      const task = pending.shift();
      if (!task.isCurrent()) continue;
      current = task;
      worker.postMessage(task.file);
      return;
    }
  }

  function stop() {
    unavailable = true;
    worker?.terminate();
    display(current, null);
    current = null;
    for (const task of pending.splice(0)) display(task, null);
  }

  return (file, label, isCurrent = () => label.isConnected) => {
    const task = { file, label, isCurrent };
    if (unavailable || !file) {
      display(task, null);
      return;
    }
    label.textContent = 'Counting pages…';
    pending.push(task);

    if (!worker) {
      try {
        worker = new Worker('/pdf-page-count-worker.js');
        worker.onmessage = ({ data }) => {
          display(current, data);
          current = null;
          next();
        };
        worker.onerror = stop;
      } catch {
        stop();
        return;
      }
    }

    next();
  };
})();
