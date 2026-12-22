'use strict';
/** The invite code still works when WhatsApp Web has not loaded the invite-link module yet. */
const assert = require('assert');
const { fetchInviteCode, sendGroupInviteLink } = require('../add-participants');

// A stand-in for the WhatsApp Web page: modules that exist at once, and ones a bundle load brings in.
function page({ lazy, via }) {
  const modules = {};
  const fetchMex = async (id) => ({ code: `CODE-${id}` });
  const bundle = () => { modules.WAWebMexFetchGroupInviteCodeJob = { fetchMexGroupInviteCode: fetchMex }; };
  if (!lazy) bundle();
  const win = { require: (name) => {
    if (name === 'JSResourceForInteraction') {
      if (via !== 'resource') return undefined;
      return (component) => ({ load: async () => { assert.strictEqual(component, 'WAWebGroupInviteLinkDrawer.react'); bundle(); } });
    }
    if (name === 'WAWebGroupInviteLinkDrawerLoadable') return via === 'loadable' ? { requireBundle: async () => bundle() } : undefined;
    return modules[name];
  } };
  return { evaluate: async (fn, arg) => { global.window = win; try { return await fn(arg); } finally { delete global.window; } } };
}
const client = (p, sent = []) => ({ pupPage: p, getChatById: async () => ({ name: 'Seva' }), sendMessage: async (to, text) => sent.push([to, text]) });

(async () => {
  assert.strictEqual(await fetchInviteCode(client(page({ lazy: false })), 'g@g.us'), 'CODE-g@g.us');
  assert.strictEqual(await fetchInviteCode(client(page({ lazy: true, via: 'resource' })), 'g@g.us'), 'CODE-g@g.us'); // loaded through the screen's resource
  assert.strictEqual(await fetchInviteCode(client(page({ lazy: true, via: 'loadable' })), 'g@g.us'), 'CODE-g@g.us'); // or through its loadable
  await assert.rejects(fetchInviteCode(client(page({ lazy: true, via: 'none' })), 'g@g.us'), /has not loaded its invite-link code/);
  const sent = [];
  const link = await sendGroupInviteLink(client(page({ lazy: true, via: 'resource' }), sent), 'g@g.us', '919876543210', { groupName: 'Seva' });
  assert.strictEqual(link, 'https://chat.whatsapp.com/CODE-g@g.us');
  assert.strictEqual(sent[0][0], '919876543210@c.us');
  assert.ok(sent[0][1].includes(link));
  console.log('invite-code.test.js: ok');
})().catch((e) => { console.error(e); process.exit(1); });
