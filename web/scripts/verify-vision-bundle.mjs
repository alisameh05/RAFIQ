import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const read = (path) => readFile(new URL(path, root));
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const json = async (path) => JSON.parse(await read(path));
const pin = await json('app/account/vision-bundle-pin.json');
const directory = 'public/vision/' + pin.directory + '/';
const manifestBytes = await read(directory + 'manifest.json');
if (digest(manifestBytes) !== pin.sha256) throw new Error('Vision manifest checksum mismatch');

const manifest = JSON.parse(manifestBytes);
const lock = await json('package-lock.json');
for (const [name, { version, integrity }] of Object.entries(manifest.runtimes)) {
  const dependency = lock.packages['node_modules/' + name];
  if (lock.packages[''].dependencies[name] !== version || dependency?.version !== version || dependency.integrity !== integrity) {
    throw new Error('Vision runtime does not match the exact locked version and package integrity: ' + name);
  }
}

const npmAssets = {
  mediaPipeLoader: 'node_modules/@mediapipe/tasks-vision/wasm/',
  mediaPipeWasm: 'node_modules/@mediapipe/tasks-vision/wasm/',
  onnxLoader: 'node_modules/onnxruntime-web/dist/',
  onnxWasm: 'node_modules/onnxruntime-web/dist/',
};
const entries = Object.entries(manifest.assets);
const expectedFiles = new Set(['.gitattributes', 'manifest.json', ...entries.map(([, asset]) => asset.filename)]);
for (const name of await readdir(new URL(directory, root))) {
  if (!expectedFiles.has(name)) throw new Error('Unlisted vision bundle file: ' + name);
}

for (const [role, asset] of entries) {
  const bytes = await read(directory + asset.filename);
  if (bytes.length !== asset.bytes || digest(bytes) !== asset.sha256) {
    throw new Error('Vision asset checksum or length mismatch: ' + asset.filename);
  }
  if (role in npmAssets && !bytes.equals(await read(npmAssets[role] + asset.filename))) {
    throw new Error('Vendored vision runtime differs from the locked npm package: ' + asset.filename);
  }
}

console.log(`Verified ${entries.length} browser vision assets and two pinned runtimes (${pin.sha256}).`);
