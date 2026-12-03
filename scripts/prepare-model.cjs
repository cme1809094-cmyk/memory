const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { modelDirectory } = require('../src/embedding.cjs');

const revision = '75c43b069aac4d136ba6bc1122f995fedcfd2781';
const source = 'https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/' + revision + '/';
const files = {
  'onnx/model_quantized.onnx': '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc',
  'tokenizer.json': '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26',
  'tokenizer_config.json': 'e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a'
};
const checksum = (data) => createHash('sha256').update(data).digest('hex');

async function prepare() {
  const directory = modelDirectory();
  await fs.mkdir(directory, { recursive: true });
  for (const [name, expected] of Object.entries(files)) {
    const destination = path.join(directory, path.basename(name));
    let current;
    try {
      current = await fs.readFile(destination);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (current && checksum(current) === expected) continue;

    const response = await fetch(source + name, { signal: AbortSignal.timeout(90000) });
    if (!response.ok) throw new Error('模型下载失败：' + name + ' (HTTP ' + response.status + ')');
    const bytes = Buffer.from(await response.arrayBuffer());
    if (checksum(bytes) !== expected) throw new Error('模型文件校验失败：' + name);
    const temporary = destination + '.' + randomUUID();
    try {
      await fs.writeFile(temporary, bytes, { flag: 'wx' });
      await fs.rename(temporary, destination);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }
  await fs.copyFile(path.resolve(__dirname, '../build/embedding/LICENSE'), path.join(directory, 'LICENSE'));
}

prepare().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
