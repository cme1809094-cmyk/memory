const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const model = 'bge-small-zh-v1.5-int8-v1';
const dimensions = 512;
const tokenWindow = 192;
const tokenStride = 160;
const maxChunks = 12;

function modelDirectory() {
  const appRoot = path.dirname(__dirname);
  return path.basename(appRoot) === 'app.asar'
    ? path.join(path.dirname(appRoot), 'embedding-model')
    : path.join(appRoot, '.model-cache', 'bge-small-zh-v1.5');
}

function chunksOf(ids, limit) {
  if (ids.length <= tokenWindow) return [ids];
  const count = Math.min(limit, Math.ceil((ids.length - tokenWindow) / tokenStride) + 1);
  const last = ids.length - tokenWindow;
  return Array.from({ length: count }, (_, i) => {
    const start = Math.round(last * i / (count - 1));
    return ids.slice(start, start + tokenWindow);
  });
}

function extractForIndex(value) {
  const window = 3200;
  if (value.length <= window * 3) return value;
  const middle = Math.floor((value.length - window) / 2);
  return [value.slice(0, window), value.slice(middle, middle + window), value.slice(-window)].join('\n');
}

async function createEmbedder() {
  const directory = modelDirectory();
  const load = (name) => JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
  const modelBytes = fs.readFileSync(path.join(directory, 'model_quantized.onnx'));
  const { Tokenizer } = require('@huggingface/tokenizers');
  const ort = require('onnxruntime-web');
  const tokenizer = new Tokenizer(load('tokenizer.json'), load('tokenizer_config.json'));
  const cls = tokenizer.token_to_id('[CLS]');
  const sep = tokenizer.token_to_id('[SEP]');
  const wasm = require.resolve('onnxruntime-web/ort-wasm-simd-threaded.mjs')
    .replace(/([/\\])app\.asar([/\\])/, '$1app.asar.unpacked$2');
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.wasm.wasmPaths = { mjs: pathToFileURL(wasm).href };
  ort.env.wasm.wasmBinary = fs.readFileSync(require.resolve('onnxruntime-web/ort-wasm-simd-threaded.wasm'));
  const session = await ort.InferenceSession.create(modelBytes, { executionProviders: ['wasm'] });

  async function embed(ids) {
    const tokens = [cls, ...ids, sep];
    const shape = [1, tokens.length];
    const input = new ort.Tensor('int64', BigInt64Array.from(tokens, BigInt), shape);
    const mask = new ort.Tensor('int64', new BigInt64Array(tokens.length).fill(1n), shape);
    const segments = new ort.Tensor('int64', new BigInt64Array(tokens.length), shape);
    const output = await session.run({ input_ids: input, attention_mask: mask, token_type_ids: segments });
    const vector = output.last_hidden_state.data.slice(0, dimensions);
    let length = 0;
    for (const value of vector) length += value * value;
    const norm = Math.sqrt(length);
    if (vector.length !== dimensions || !Number.isFinite(norm) || norm === 0) {
      throw new Error('本地模型返回了无效向量。');
    }
    return vector.map((value) => value / norm);
  }

  return {
    async query(text) {
      const ids = tokenizer.encode('为这个句子生成表示以用于检索相关文章：' + text, { add_special_tokens: false }).ids;
      return embed(ids.slice(0, tokenWindow));
    },
    async document(text) {
      const sample = extractForIndex(text);
      const options = { add_special_tokens: false };
      const ids = tokenizer.encode(sample, options).ids;
      if (!ids.length) return new Float32Array(0);
      const blocks = sample.split(/\n[ \t]*\n/);
      const passages = blocks.length > 1 ? blocks.filter((block) => block.trim().length >= 20) : [];
      const count = Math.min(4, passages.length);
      const selected = Array.from({ length: count }, (_, i) =>
        passages[count === 1 ? 0 : Math.round((passages.length - 1) * i / (count - 1))]);
      const windows = chunksOf(ids, maxChunks - count);
      for (const passage of selected) {
        const tokens = tokenizer.encode(passage, options).ids.slice(0, tokenWindow);
        if (tokens.length) windows.push(tokens);
      }
      const vectors = new Float32Array(windows.length * dimensions);
      for (let index = 0; index < windows.length; index++) {
        vectors.set(await embed(windows[index]), index * dimensions);
      }
      return vectors;
    }
  };
}

module.exports = { createEmbedder, modelDirectory, model, dimensions };
