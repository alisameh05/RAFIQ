import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import test from 'node:test';

test('inspect a foundation board and a nested title by Pen id', () => {
  function inspect(id) {
    return JSON.parse(execFileSync(process.execPath, ['scripts/pen-blueprint.mjs', id]));
  }

  const board = inspect('v3WGH');
  assert.equal(board.width, 1184);
  assert.equal(board.padding, 56);
  assert.equal(board.fill.toLowerCase(), '#0e100f');
  assert.equal(board.children[0].id, 'VhAtC');
  assert.equal(inspect('iSVDn').fontSize, 94);
  assert.throws(() => inspect('unknown-id'), /Unknown Pen node/);
});
