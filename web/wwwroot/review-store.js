const reviewStore = (() => {
  let database;

  function connect() {
    database ??= new Promise((resolve, reject) => {
      const request = indexedDB.open('melloroos-review', 1);
      request.onupgradeneeded = () => {
        for (const name of ['results', 'pdfs']) {
          const store = request.result.createObjectStore(name, { keyPath: ['scope', 'id'] });
          store.createIndex('scope', 'scope');
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Review storage is open in an older tab.'));
    });
    return database;
  }

  async function use(stores, mode, action) {
    const db = await connect();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(stores, mode);
      transaction.onabort = () => reject(transaction.error ?? new Error('Review storage was interrupted.'));
      const result = action(transaction);
      transaction.oncomplete = () => resolve(result?.());
    });
  }

  return {
    load(scope) {
      return use(['results', 'pdfs'], 'readonly', (tx) => {
        const results = tx.objectStore('results').index('scope').getAll(scope);
        const pdfs = tx.objectStore('pdfs').index('scope').getAll(scope);
        return () => {
          const files = new Map(pdfs.result.map(({ id, file }) => [id, file]));
          return results.result.sort((a, b) => a.finishedAt - b.finishedAt)
            .map(({ scope, ...result }) => ({ ...result, file: files.get(result.id) }));
        };
      });
    },

    save(scope, result, file) {
      return use(file ? ['results', 'pdfs'] : ['results'], 'readwrite', (tx) => {
        const store = tx.objectStore('results');
        if (file) {
          store.put({ ...result, scope });
          tx.objectStore('pdfs').put({ scope, id: result.id, file });
        } else {
          const previous = store.getKey([scope, result.id]);
          previous.onsuccess = () => { if (previous.result) store.put({ ...result, scope }); };
        }
      });
    },

    remove(scope, ids) {
      return use(['results', 'pdfs'], 'readwrite', (tx) => {
        for (const id of ids) {
          tx.objectStore('results').delete([scope, id]);
          tx.objectStore('pdfs').delete([scope, id]);
        }
      });
    }
  };
})();
