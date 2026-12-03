const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { modelDirectory } = require('./embedding.cjs');
const { run } = require('./store.cjs');

function isConceptQuery(query) {
  if (!/\p{L}{2}/u.test(query)) return false;
  if (/^[\x00-\x7f]+$/.test(query) && !/\s/.test(query)) {
    return !/[\d_./\\:@-]/.test(query) && !/^[A-Z]{2,}$/.test(query);
  }
  return true;
}

function createHybridSearch(configFile, { agent = false } = {}) {
  let worker;
  let sequence = 0;
  let retryAt = 0;
  const jobs = new Map();

  function issue(operation, input) {
    if (!worker) {
      const current = new Worker(path.join(__dirname, 'search-worker.cjs'), { workerData: { configFile, agent } });
      worker = current;
      const failJobs = (error) => {
        if (worker !== current) return;
        worker = null;
        for (const job of jobs.values()) job.reject(error);
        jobs.clear();
      };
      current.on('error', failJobs);
      current.on('exit', () => failJobs(new Error('本地语义检索进程已停止。')));
      current.on('message', ({ id, value, error }) => {
        const job = jobs.get(id);
        if (!job) return;
        jobs.delete(id);
        if (error) job.reject(new Error(error));
        else job.resolve(value);
        if (!jobs.size) current.unref();
      });
    }
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      worker.ref();
      jobs.set(id, { resolve, reject });
      worker.postMessage({ id, operation, input });
    });
  }

  function available() {
    return Date.now() >= retryAt && fs.existsSync(path.join(modelDirectory(), 'model_quantized.onnx'));
  }

  function delayRetry() {
    retryAt = Date.now() + 15000;
  }

  return {
    async search(input) {
      const query = (input.query ?? '').trim().slice(0, 500);
      const limit = Math.max(1, Math.min(input.limit ?? 15, 200));
      const exact = () => run(configFile, 'list', { ...input, query, limit }, { agent });
      const lexical = exact();
      if (input.mode === 'exact' || input.view === 'trash' || lexical.value.more ||
          !isConceptQuery(query.normalize('NFKC')) || !available()) return lexical;
      try {
        return await issue('search', { ...input, limit, query });
      } catch {
        delayRetry();
        return exact();
      }
    },
    async warm() {
      if (jobs.size || !available()) return;
      try {
        await issue('index');
      } catch {
        delayRetry();
      }
    }
  };
}

module.exports = { createHybridSearch, isConceptQuery };
