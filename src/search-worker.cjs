const { parentPort, workerData } = require('node:worker_threads');
const { createEmbedder } = require('./embedding.cjs');
const { readConfig, run } = require('./store.cjs');

const { configFile, agent } = workerData;
const options = { agent };
let embedder;
let pending = Promise.resolve();

function getModel() {
  embedder ??= createEmbedder().catch((error) => {
    embedder = null;
    throw error;
  });
  return embedder;
}

async function index(input) {
  const { scope, value: rows } = run(configFile, 'pendingEmbeddings', input, options);
  if (!rows.length) return;
  const model = await getModel();
  for (const row of rows) {
    const vectors = await model.document(row.text);
    run(configFile, 'saveEmbedding', {
      ...row, scope, vectors: Buffer.from(vectors.buffer, vectors.byteOffset, vectors.byteLength)
    }, options);
  }
}

async function perform(operation, input) {
  if (operation === 'index') return index({ batchSize: 2 });
  const { scope } = readConfig(configFile);
  await index({ ...input, scope, batchSize: 4 });
  const vector = await (await getModel()).query(input.query);
  return run(configFile, 'hybridPage', { ...input, scope, vector }, options);
}

parentPort.on('message', ({ id, operation, input }) => {
  pending = pending.then(async () => {
    try {
      parentPort.postMessage({ id, value: await perform(operation, input) });
    } catch (error) {
      parentPort.postMessage({ id, error: error.message });
    }
  });
});
