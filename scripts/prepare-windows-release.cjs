'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

function versionFromTag(tag) {
  const match = /^v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?)$/.exec(tag || '');
  assert(match && match[0] === tag, `Release tag must contain a version, received: ${JSON.stringify(tag)}`);
  return match[1];
}

// Resolve identity from the selected release and its actual tag, never from the
// moving main branch or target_commitish. Exported for isolated regression tests.
async function resolveRelease({ eventName, event = {}, releaseTag = '', repository, api }) {
  assert(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository), 'Invalid repository');
  const base = `/repos/${repository}`;
  let route;
  if (eventName === 'release') {
    assert.equal(event.action, 'published', 'Only published releases may be verified');
    assert(Number.isSafeInteger(event.release?.id) && event.release.id > 0, 'Release event has no release ID');
    route = `/releases/${event.release.id}`;
  } else if (releaseTag) {
    versionFromTag(releaseTag);
    route = `/releases/tags/${encodeURIComponent(releaseTag)}`;
  } else {
    route = '/releases/latest';
  }
  const release = await api(base + route);
  assert(!release.draft && release.published_at, 'Selected release is not published');
  if (eventName === 'release') {
    assert.equal(release.id, event.release.id);
    assert.equal(release.tag_name, event.release.tag_name, 'Release changed after its published event');
  } else if (releaseTag) assert.equal(release.tag_name, releaseTag);
  const tag = release.tag_name;
  const version = versionFromTag(tag);
  const name = `fuci-${version}-win-x64.zip`;
  const assets = release.assets.filter(asset => asset.name === name);
  assert.equal(assets.length, 1, `Release ${tag} must contain exactly one ${name}; do not fall back to another release`);
  const asset = assets[0];
  assert.equal(asset.state, 'uploaded', 'Windows asset upload is incomplete');
  assert(/^sha256:[0-9a-f]{64}$/.test(asset.digest || ''), 'Windows asset has no valid GitHub SHA-256 digest');
  assert.equal(asset.browser_download_url,
    `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`,
    'Unexpected Windows download URL');
  let object = (await api(`${base}/git/ref/tags/${encodeURIComponent(tag)}`)).object;
  for (let depth = 0; object.type === 'tag' && depth < 8; depth++) {
    assert(/^[0-9a-f]{40}$/.test(object.sha), 'Invalid annotated tag object');
    object = (await api(`${base}/git/tags/${object.sha}`)).object;
  }
  assert(object.type === 'commit' && /^[0-9a-f]{40}$/.test(object.sha), 'Release tag does not resolve to a commit');
  const commit = object.sha;
  async function sourceJson(file) {
    const item = await api(`${base}/contents/${file}?ref=${commit}`);
    assert.equal(item.encoding, 'base64', `Cannot read committed ${file}`);
    return JSON.parse(Buffer.from(item.content, 'base64').toString('utf8'));
  }
  const pkg = await sourceJson('package.json');
  assert.equal(pkg.version, version, 'Source package version does not match the release tag');
  const metadata = await sourceJson('assets/dictionaries/metadata.json');
  assert(/^[0-9a-f]{64}$/.test(metadata.databaseSha256), 'Invalid committed dictionary digest');
  assert(Number.isSafeInteger(metadata.entries) && metadata.entries > 0, 'Invalid committed dictionary entry count');
  return { tag, version, commit, assetId: asset.id, assetName: name,
    downloadUrl: asset.browser_download_url, sha256: asset.digest.slice(7),
    dictionarySha256: metadata.databaseSha256, dictionaryEntries: metadata.entries,
    releaseUrl: `https://github.com/${repository}/releases/tag/${encodeURIComponent(tag)}` };
}

async function main() {
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' };
  if (process.env.GH_TOKEN) headers.Authorization = `Bearer ${process.env.GH_TOKEN}`;
  const api = async route => {
    const response = await fetch('https://api.github.com' + route, { headers, signal: AbortSignal.timeout(30000) });
    assert(response.ok, `GitHub metadata request failed (${response.status}): ${route}`);
    return response.json();
  };
  const target = await resolveRelease({ eventName: process.env.GITHUB_EVENT_NAME,
    event: JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')),
    releaseTag: (process.env.FUCI_RELEASE_TAG || '').trim(), repository: process.env.GITHUB_REPOSITORY, api });
  const output = path.resolve('windows-verification');
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, 'asset.json'), JSON.stringify(target, null, 2));
  console.log(`Verifying ${target.tag}: ${target.assetName} from commit ${target.commit}`);
  const archive = path.join(process.env.RUNNER_TEMP, target.assetName);
  // Never forward the API token to an asset redirect or packaged application.
  const response = await fetch(target.downloadUrl, { signal: AbortSignal.timeout(120000) });
  assert(response.ok, `Windows asset download failed (${response.status})`);
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(archive));
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(archive)) hash.update(chunk);
  assert.equal(hash.digest('hex'), target.sha256, 'Downloaded Windows ZIP SHA-256 mismatch');
  const values = {
    FUCI_VERIFY_ARCHIVE: archive, FUCI_VERIFY_TAG: target.tag,
    FUCI_VERIFY_VERSION: target.version, FUCI_VERIFY_COMMIT: target.commit,
    FUCI_VERIFY_DICTIONARY_SHA: target.dictionarySha256,
    FUCI_VERIFY_DICTIONARY_ENTRIES: target.dictionaryEntries,
  };
  fs.appendFileSync(process.env.GITHUB_ENV, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(''));
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    `## Windows package verification\n\nRelease: [${target.tag}](${target.releaseUrl})\n\n` +
    `Package: \`${target.assetName}\`\n\nCommit: \`${target.commit}\`\n\nSHA-256: \`${target.sha256}\`\n\n`);
}

module.exports = { resolveRelease, versionFromTag };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
