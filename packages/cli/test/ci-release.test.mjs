import { test } from 'node:test';
import assert from 'node:assert/strict';
import { releaseFor } from '../ci-release.mjs';

const release = (ref, attempt = '1') => releaseFor({
  GITHUB_REF: ref, GITHUB_RUN_NUMBER: '42', GITHUB_RUN_ATTEMPT: attempt,
}, '0.1.0-rc.2');
test('main builds use distinct prereleases even on rerun', () => {
  assert.deepEqual(release('refs/heads/main'), { channel: 'next', version: '0.1.0-next.42.1' });
  assert.equal(release('refs/heads/main', '2').version, '0.1.0-next.42.2');
  assert.equal(release('refs/heads/v1.0.0').channel, 'next');
});
test('only canonical stable tags select latest', () => {
  assert.deepEqual(release('refs/tags/v1.2.30'), { channel: 'latest', version: '1.2.30' });
  for (const tag of ['v1', 'v01.2.3', 'v1.2.3-rc.1', 'v1.2.3+foo', 'v1.2.3/x']) {
    assert.throws(() => release('refs/tags/' + tag));
  }
});
