'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveRelease, versionFromTag } = require('../scripts/prepare-windows-release.cjs');

function fixture({ version = '2.7.3', annotated = false, alter = () => {} } = {}) {
  const tag = `v${version}`;
  const commit = 'a'.repeat(40);
  const base = '/repos/jayson-sheyue/fuci';
  const asset = { id: 100, name: `fuci-${version}-win-x64.zip`, state: 'uploaded',
    digest: `sha256:${'b'.repeat(64)}`,
    browser_download_url: `https://github.com/jayson-sheyue/fuci/releases/download/${encodeURIComponent(tag)}/fuci-${encodeURIComponent(version)}-win-x64.zip` };
  const release = { id: 900, tag_name: tag, draft: false, published_at: '2026-12-09T08:00:00Z', assets: [asset] };
  const pkg = { version };
  const metadata = { entries: 800001, databaseSha256: 'c'.repeat(64) };
  alter({ release, asset, pkg, metadata });
  const encode = value => ({ encoding: 'base64', content: Buffer.from(JSON.stringify(value)).toString('base64') });
  const routes = {
    [`${base}/releases/900`]: release, [`${base}/releases/tags/${encodeURIComponent(tag)}`]: release,
    [`${base}/releases/latest`]: release,
    [`${base}/git/ref/tags/${encodeURIComponent(tag)}`]: { object: { type: annotated ? 'tag' : 'commit', sha: annotated ? 'd'.repeat(40) : commit } },
    [`${base}/git/tags/${'d'.repeat(40)}`]: { object: { type: 'commit', sha: commit } },
    [`${base}/contents/package.json?ref=${commit}`]: encode(pkg),
    [`${base}/contents/assets/dictionaries/metadata.json?ref=${commit}`]: encode(metadata),
  };
  const calls = [];
  const options = { eventName: 'release', event: { action: 'published', release: { id: 900, tag_name: tag } },
    repository: 'jayson-sheyue/fuci', api: async route => {
      calls.push(route); assert(Object.hasOwn(routes, route), `Unexpected API request: ${route}`); return routes[route];
    } };
  return { options, calls, tag, commit, routes, base };
}

test('published event verifies its release ID and future version, never latest or main', async () => {
  const f = fixture();
  const result = await resolveRelease(f.options);
  assert.equal(result.version, '2.7.3'); assert.equal(result.commit, f.commit);
  assert.equal(result.assetName, 'fuci-2.7.3-win-x64.zip');
  assert.equal(result.dictionaryEntries, 800001);
  assert.equal(result.sha256, 'b'.repeat(64));
  assert(!f.calls.some(route => route.includes('/latest') || route.includes('ref=main')));
});

test('manual tag selects exactly that release and peels annotated tags', async () => {
  const f = fixture({ version: '3.0.0-rc.2', annotated: true });
  const result = await resolveRelease({ ...f.options, eventName: 'workflow_dispatch', event: {}, releaseTag: f.tag });
  assert.equal(result.version, '3.0.0-rc.2'); assert.equal(result.commit, f.commit);
  assert.equal(f.calls[0], `${f.base}/releases/tags/${f.tag}`);
});

test('manual blank tag and verifier push select latest published stable release', async () => {
  for (const eventName of ['workflow_dispatch', 'push', 'workflow_call']) {
    const f = fixture(); await resolveRelease({ ...f.options, eventName, event: {} });
    assert.equal(f.calls[0], `${f.base}/releases/latest`);
  }
});

test('missing or wrongly versioned Windows asset fails without using another release', async () => {
  for (const alter of [({ release }) => { release.assets = []; },
    ({ asset }) => { asset.name = 'fuci-1.5.0-win-x64.zip'; },
    ({ release }) => { release.assets.push({ ...release.assets[0] }); }]) {
    const f = fixture({ alter });
    await assert.rejects(resolveRelease(f.options), /exactly one/);
    assert(!f.calls.some(route => route.endsWith('/latest')));
  }
});

test('incomplete upload, invalid digest or unexpected download origin fails', async () => {
  for (const alter of [({ asset }) => { asset.state = 'new'; },
    ({ asset }) => { asset.digest = null; },
    ({ asset }) => { asset.browser_download_url = 'https://example.com/package.zip'; }]) {
    const f = fixture({ alter }); await assert.rejects(resolveRelease(f.options));
  }
});

test('draft, changed event identity and source version mismatch fail', async () => {
  for (const alter of [({ release }) => { release.draft = true; },
    ({ release }) => { release.tag_name = 'v2.8.0'; },
    ({ pkg }) => { pkg.version = '1.5.0'; }]) {
    const f = fixture({ alter }); await assert.rejects(resolveRelease(f.options));
  }
});

test('unknown release lookup errors propagate without a latest fallback', async () => {
  const f = fixture(); const calls = [];
  await assert.rejects(resolveRelease({ ...f.options, api: async route => { calls.push(route); throw new Error('404'); } }), /404/);
  assert.deepEqual(calls, [`${f.base}/releases/900`]);
});

test('invalid tag/manifest and non-published events are rejected', async () => {
  for (const tag of ['', 'main', 'v1.2', 'v01.2.3', 'v1.2.3\n', 'v1.2.3\nINJECT=value', '../../path']) {
    assert.throws(() => versionFromTag(tag));
  }
  assert.equal(versionFromTag('v1.6.0-beta.1'), '1.6.0-beta.1');
  for (const alter of [({ metadata }) => { metadata.entries = 0; },
    ({ metadata }) => { metadata.databaseSha256 = 'invalid'; }]) {
    const f = fixture({ alter }); await assert.rejects(resolveRelease(f.options));
  }
  const f = fixture();
  await assert.rejects(resolveRelease({ ...f.options, event: { ...f.options.event, action: 'edited' } }), /published/);
});
