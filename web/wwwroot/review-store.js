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
    load(scope, includeOrphans = false) {
      return use(['results', 'pdfs'], 'readonly', (tx) => {
        const results = tx.objectStore('results').index('scope').getAll(scope);
        const pdfs = tx.objectStore('pdfs').index('scope').getAll(scope);
        return () => {
          const files = new Map(pdfs.result.map(({ id, file }) => [id, file]));
          const records = results.result.sort((a, b) => a.finishedAt - b.finishedAt)
            .map(({ scope, ...result }) => {
              const file=files.get(result.id);
              files.delete(result.id);
              return { ...result, file };
            });
          if (includeOrphans) for (const [id,file] of files) records.push({id,file,orphan:true});
          return records;
        };
      });
    },

    save(scope, result, file, removeFile = false) {
      return use(file || removeFile ? ['results', 'pdfs'] : ['results'], 'readwrite', (tx) => {
        const store = tx.objectStore('results');
        if (result.failure || result.batchReport) {
          store.put({ ...result, scope });
        } else if (file) {
          store.put({ ...result, scope });
          tx.objectStore('pdfs').put({ scope, id: result.id, file });
        } else {
          const previous = store.get([scope, result.id]);
          previous.onsuccess = () => {
            if (result.prediction && (!previous.result ||
                (previous.result.history?.length || 0) !== result.expectedRevision)) {
              tx.abort();
              return;
            }
            delete result.expectedRevision;
            if (previous.result) store.put({ ...result, scope, rejectedAt: previous.result.rejectedAt });
          };
          if (removeFile) tx.objectStore('pdfs').delete([scope, result.id]);
        }
      });
    },

    approve(scope, entry, approved) {
      return use(['results'], 'readwrite', tx => {
        const store = tx.objectStore('results');
        const request = store.get([scope,entry.id]);
        request.onsuccess = () => {
          const row = request.result;
          if (!row || JSON.stringify(row.data.rawReview) !== JSON.stringify(entry.data.rawReview)) return tx.abort();
          row.data.resultApproved = approved;
          store.put(row);
        };
      });
    },

    recordChecks(scope, checks, event) {
      return use(['results'], 'readwrite', tx => {
        const store = tx.objectStore('results');
        // Check that the manual sample has not changed in another tab.
        for (const sample of event.evidence?.sample || []) {
          const request = store.get([scope, sample.id]);
          request.onsuccess = () => {
            if (request.result?.history?.length !== sample.revision) tx.abort();
          };
        }
        for (const check of checks) {
          const request = store.get([scope, check.id]);
          request.onsuccess = () => {
            const row = request.result;
            if (!row || (row.history?.length || 0) !== check.revision || !!row.edited !== check.edited) {
              tx.abort();
              return;
            }
            row.prediction ??= check.prediction;
            (row.history ??= []).push(event);
            store.put(row);
          };
        }
      });
    },

    disposition(scope, id) {
      return use(['results'], 'readonly', (tx) => {
        const request = tx.objectStore('results').get([scope, id]);
        return () => request.result ? { rejectedAt: request.result.rejectedAt } : null;
      });
    },

    setRejected(scope, id, rejectedAt) {
      return use(['results'], 'readwrite', (tx) => {
        const store = tx.objectStore('results');
        const request = store.get([scope, id]);
        request.onsuccess = () => {
          if (request.result && !request.result.approval) store.put({ ...request.result, rejectedAt });
        };
        return () => !request.result ? 'missing' : request.result.approval ? 'approved' : 'saved';
      });
    },

    completedReviews({id, relativePath, data, finishedAt}) {
      const {additionalResults, ...first} = data;
      return [first, ...(additionalResults || [])].map((data, index) => ({
        id: index ? id + '-' + index : id, relativePath, finishedAt,
        data: additionalResults?.length ? {...data, outputGroup: id} : data,
        prediction: data.validationError ? undefined : escalationReview.snapshot(data)
      }));
    },

    // Only the first tab can replace a pending PDF or draft with its reviews.
    finishPending(scope, records, file, repairing = false) {
      return use(['results', 'pdfs'], 'readwrite', tx => {
        const store = tx.objectStore('results');
        const request = store.get([scope, records[0].id]);
        request.onsuccess = () => {
          if (repairing) {
            if (!request.result?.data?.validationError) return tx.abort();
          } else if (!request.result?.pending) return;
          for (const result of records) {
            store.put({ ...result, scope });
            if (result !== records[0]) tx.objectStore('pdfs').put({ scope, id: result.id, file });
          }
        };
        return () => repairing || request.result?.pending ? records : request.result ? [request.result] : [];
      });
    },

    markCancelled(scope, id, cancelled) {
      return use(['results'], 'readwrite', tx => {
        const store = tx.objectStore('results');
        const request = store.get([scope, id]);
        request.onsuccess = () => {
          if (request.result?.pending) store.put({ ...request.result, cancelled });
        };
      });
    },

    discardPending(scope, id) {
      return use(['results', 'pdfs'], 'readwrite', tx => {
        const store = tx.objectStore('results');
        const request = store.get([scope, id]);
        request.onsuccess = () => {
          if (!request.result?.pending) return;
          store.delete([scope, id]);
          tx.objectStore('pdfs').delete([scope, id]);
        };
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
