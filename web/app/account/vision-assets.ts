import type { Versions } from './session-contract';
import bundlePin from './vision-bundle-pin.json';

export const visionAssetRoles = [
  'faceModel', 'handModel', 'yoloModel', 'objectModel', 'mediaPipeLoader', 'mediaPipeWasm', 'onnxLoader', 'onnxWasm',
  'apacheLicense', 'onnxLicense', 'onnxNotices', 'bundleNotices',
] as const;

export type VerifiedVisionAssets = Record<(typeof visionAssetRoles)[number], ArrayBuffer>;

export type AssetCheck =
  | { state: 'fixture'; versions: Versions; label: string }
  | { state: 'verified'; versions: Versions; label: string; assets: VerifiedVisionAssets }
  | { state: 'unavailable'; label: string };

export type AssetVerificationOptions = {
  manifestUrl?: string;
  fetchBytes?: (url: string, signal: AbortSignal) => Promise<ArrayBuffer>;
};

type ManifestAsset = { role: string; path: string; sha256: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64;
}

function isLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function parseManifest(value: unknown): { label: string; versions: Versions; assets: ManifestAsset[] } | null {
  if (!isRecord(value) || value.fixture !== true || !isLabel(value.label) || !isRecord(value.versions)
    || !Array.isArray(value.assets) || value.assets.length !== 3) return null;
  const { catalog, model, policy } = value.versions;
  if (!isVersion(catalog) || !isVersion(model) || !isVersion(policy)) return null;
  const assets: ManifestAsset[] = [];
  for (const item of value.assets) {
    if (!isRecord(item) || !isVersion(item.role) || !isVersion(item.path)
      || typeof item.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(item.sha256)) return null;
    assets.push({ role: item.role, path: item.path, sha256: item.sha256 });
  }
  if (new Set(assets.map((asset) => asset.role)).size !== 3) return null;
  return { label: value.label, versions: { catalog, model, policy }, assets };
}

async function defaultFetchBytes(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, cache: 'no-cache', redirect: 'error' });
  if (!response.ok) throw new Error('Asset unavailable');
  return response.arrayBuffer();
}

async function sha256(bytes: ArrayBuffer) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function verifyProductionAssets(
  fetchBytes: NonNullable<AssetVerificationOptions['fetchBytes']>, signal: AbortSignal,
): Promise<AssetCheck> {
  const base = '/vision/' + bundlePin.directory + '/';
  const manifestBytes = await fetchBytes(base + 'manifest.json', signal);
  if (await sha256(manifestBytes) !== bundlePin.sha256) {
    throw new Error('Vision manifest failed verification');
  }
  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes));
  const entries = await Promise.all(visionAssetRoles.map(async (role) => {
    const { filename, sha256: expected, bytes: size } = manifest.assets[role];
    if (typeof filename !== 'string' || !/^[a-z\d][a-z\d_.-]*$/i.test(filename)) {
      throw new Error('Invalid vision asset filename');
    }
    const bytes = await fetchBytes(base + filename, signal);
    if (bytes.byteLength !== size || await sha256(bytes) !== expected) {
      throw new Error('Vision asset failed verification');
    }
    return [role, bytes] as const;
  }));
  signal.throwIfAborted();
  return {
    state: 'verified', label: 'Monitoring files verified.',
    versions: { ...manifest.versions, model: bundlePin.sha256 },
    assets: Object.fromEntries(entries) as VerifiedVisionAssets,
  };
}

export async function verifyVisionAssets(
  fixture: boolean,
  signal: AbortSignal,
  options: AssetVerificationOptions = {},
): Promise<AssetCheck> {
  signal.throwIfAborted();
  const fetchBytes = options.fetchBytes ?? defaultFetchBytes;
  const manifestUrl = options.manifestUrl ?? '/vision/fixture/manifest.json';
  try {
    if (!fixture) return await verifyProductionAssets(fetchBytes, signal);
    const manifest = parseManifest(JSON.parse(new TextDecoder().decode(await fetchBytes(manifestUrl, signal))));
    if (!manifest) return { state: 'unavailable', label: 'The vision asset manifest is invalid. Start is blocked.' };
    for (const asset of manifest.assets) {
      const actual = await sha256(await fetchBytes(asset.path, signal));
      if (actual !== asset.sha256) {
        return { state: 'unavailable', label: 'A vision asset failed verification. Start is blocked.' };
      }
    }
    return { state: 'fixture', versions: manifest.versions, label: manifest.label };
  } catch (error) {
    if (signal.aborted) throw error;
    return { state: 'unavailable', label: 'Vision assets could not be verified. Start is blocked.' };
  }
}
