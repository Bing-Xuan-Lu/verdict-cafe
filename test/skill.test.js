const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { installSkill } = require('../lib/infra/skill');

test('只裝給這台有的 AI，並填上會議室實際位置', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'meet-skill-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.deepEqual(installSkill({ home, env: {} }), []);
  fs.mkdirSync(path.join(home, '.claude'));
  const [one, ...rest] = installSkill({ home, env: {} });
  assert.deepEqual(rest, []);
  const text = fs.readFileSync(one.file, 'utf8');
  assert.doesNotMatch(text, /\{MEET_ROOM\}/);
  const room = text.match(/node (\S+)\/room\.js/)[1];
  assert.ok(fs.existsSync(path.join(room, 'room.js')));
});
