'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { matchSetNames, findSet, findAudience, useGroups, unreadNames } = require('../set-names');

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

test('group names typed beside sets', () => {
  useGroups(() => [
    { name: 'Sunday Satsang 🙏', jid: 's@g.us' },
    { name: 'Yoga and Wellness', jid: 'y@g.us' },
    { name: 'Youth (North)', jid: 'n@g.us' },
    { name: 'Youth (South)', jid: 'o@g.us' },
  ]);
  assert.strictEqual(matchSetNames('sunday satsang, yoga and wellness', keys), 'sunday satsang 🙏+yoga and wellness');
  assert.strictEqual(matchSetNames('youth north and bc', keys), 'youth (north)+bc_grps');
  assert.strictEqual(matchSetNames('satsang', keys), 'sunday satsang 🙏');
  assert.strictEqual(matchSetNames('youth', keys), null);
  assert.deepStrictEqual(findAudience({ bc_grps: ['b@g.us'] }, 'youth (north)+bc_grps'), ['n@g.us', 'b@g.us']);
  const { parsePlanningCommand } = require('../planning-send');
  const read = parsePlanningCommand('@sv send to Sunday Satsang, Youth (North) at 6pm today');
  assert.strictEqual(read.setHint, 'Sunday Satsang, Youth (North)');
  assert.strictEqual(read.timeStr, '6pm today');
  useGroups(() => [{ name: 'Isha RR Nagar Sangha', jid: 'r@g.us' }, { name: 'Vijayanagar Isha Sangha', jid: 'v@g.us' }]);
  assert.strictEqual(matchSetNames('isha RR nagar and Vijayanagar Sangha grp', keys), 'isha rr nagar sangha+vijayanagar isha sangha');
  assert.deepStrictEqual(unreadNames('sangha and nobody', keys), [
    { name: 'sangha', like: ['Isha RR Nagar Sangha', 'Vijayanagar Isha Sangha'] },
    { name: 'nobody', like: [] },
  ]);
  useGroups(() => []);
});
