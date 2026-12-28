'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { matchSetNames, findSet } = require('../set-names');

const keys = ['center_grps', 'testing_grp', 'hatha_yoga_vols', 'bc_grps'];

test('several sets typed at once', () => {
  for (const hint of ['vjn grps and bc', 'all the grps and bc', 'vjn grps and to bc grps', 'center, bc', '1 and 4']) {
    assert.strictEqual(matchSetNames(hint, keys), 'center_grps+bc_grps', hint);
  }
  assert.strictEqual(matchSetNames('hatha yoga vols', keys), 'hatha_yoga_vols');
  assert.strictEqual(matchSetNames('bc and nobody', keys), null);
});

test('a combined set lists each group once', () => {
  const sets = { a: ['1', '2'], b: ['2', '3'] };
  assert.deepStrictEqual(findSet(sets, 'a+b'), ['1', '2', '3']);
  assert.strictEqual(findSet(sets, 'a+zz'), undefined);
});
