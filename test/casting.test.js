const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { castRole, checkUsual, roleRoster } = require('../lib/meeting/casting');
const { Roles } = require('../lib/infra/roles');
const { collectMatch, rankPlayers, DEFAULT_SCORING } = require('../lib/meeting/scoring');
const template = require('../templates/roles.json');

const templateRoles = template.groups.flatMap((g) => g.roles);

/**
 * @param {import('node:test').TestContext} t
 */
function tempRoles(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meet-roles-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new Roles({ file: path.join(dir, 'data', 'roles.json') });
}

test('範本裡每種會議建議的角色都在名單裡，而且不重複', () => {
  const known = new Set(templateRoles.map((r) => r.name));
  for (const s of template.scenes) {
    assert.equal(new Set(s.roles).size, 3, s.name);
    for (const name of s.roles) assert.ok(known.has(name), `${s.name}：${name}`);
  }
  for (const r of templateRoles) assert.ok(r.tip, r.name);
});

test('只寫角色名稱會補上職責；自己寫的不算名單角色；名單沒有的名稱要擋', () => {
  const cast = (b) => castRole(b, templateRoles);
  assert.match(cast({ role: '審查' }).role, /邏輯漏洞/);
  assert.deepEqual(cast({ role: '專看稅額', roleName: '審查' }), { role: '專看稅額', roleName: '審查', steps: templateRoles.find((r) => r.name === '審查').steps, muted: false });
  assert.deepEqual(cast({ role: '專看稅額' }), { role: '專看稅額', roleName: '', steps: [], muted: false });
  assert.equal(cast({ role: '架構師' }).muted, true);
  assert.equal(cast({ role: '架構師', muted: false }).muted, false);
  assert.throws(() => cast({ roleName: '總經理' }), /可以選：後端/);
});

test('同一個角色換專案、換名稱，戰績還是合在一起', () => {
  const match = (name, dir, at) => collectMatch({
    messages: [{ id: name, from: name, kind: 'ai', time: at, text: '看完了' }],
    participants: [{ name, dir, engine: 'claude', roleName: '審查' }], startedAt: at, endedAt: at + 1,
  });
  const items = rankPlayers([match('Sonnet', 'D:\\a', 1), match('b-審查', 'D:\\b', 2)], DEFAULT_SCORING);
  assert.deepEqual(items.map((x) => [x.name, x.matches, x.dir]), [['審查', 2, '']]);
  assert.equal(roleRoster(template, items).groups.flatMap((g) => g.roles).find((r) => r.name === '審查').records[0].matches, 2);
});

test('第一次使用放一份範本到 data，之後只認 data 那份', (t) => {
  const roles = tempRoles(t);
  assert.deepEqual(roles.read(), template);
  roles.write({ groups: [{ group: '自訂', roles: [{ name: '會計', tip: '稅額', role: '會計，看稅額' }] }], scenes: [] });
  assert.deepEqual(roles.list().map((r) => r.name), ['會計']);
});

test('角色可以新增、改名、換分類；改名後建議的組合跟著改', (t) => {
  const roles = tempRoles(t);
  roles.saveRole({ group: '財務', name: '會計', tip: '稅額', role: '會計，\n看稅額', muted: true, strong: true });
  assert.deepEqual(roles.read().groups.at(-1), { group: '財務', roles: [{ name: '會計', tip: '稅額', level: 'strong', muted: true, role: '會計， 看稅額' }] });
  roles.saveScene({ name: '對帳', roles: ['會計', '查證', '會計'] });
  roles.saveRole({ old: '會計', group: '顧需求', name: '出納', tip: '付款', role: '出納，看付款' });
  assert.deepEqual(roles.read().scenes.at(-1), { name: '對帳', roles: ['出納', '查證'] });
  assert.ok(!roles.read().groups.some((g) => g.group === '財務'));
  assert.throws(() => roles.saveRole({ group: '財務', name: '出納', tip: 'x', role: 'x' }), /已經有「出納」/);
  assert.throws(() => roles.saveRole({ group: '財務', name: '出 納', tip: 'x', role: 'x' }), /不能有空格/);
  assert.throws(() => roles.saveRole({ old: '沒有的', group: '財務', name: '新的', tip: 'x', role: 'x' }), /找不到/);
});

test('刪角色會從建議的組合拿掉；某個按鈕只剩它時要擋', (t) => {
  const roles = tempRoles(t);
  roles.removeRole('查證');
  assert.ok(!roles.list().some((r) => r.name === '查證'));
  assert.ok(roles.read().scenes.every((s) => !s.roles.includes('查證')));
  roles.saveScene({ name: '看版面', roles: ['介面設計'] });
  assert.throws(() => roles.removeRole('介面設計'), /看版面/);
  roles.removeScene('看版面');
  roles.removeRole('介面設計');
  assert.throws(() => roles.saveScene({ name: '空的', roles: [] }), /至少選一個/);
  assert.throws(() => roles.saveScene({ name: '亂選', roles: ['查證'] }), /沒有「查證」/);
});

test('名單檔案壞掉時講明，不拿範本蓋掉', (t) => {
  const roles = tempRoles(t);
  roles.read();
  fs.writeFileSync(roles.file, '{壞掉');
  assert.throws(() => roles.read(), /角色名單檔案壞了/);
  assert.equal(fs.readFileSync(roles.file, 'utf8'), '{壞掉');
});

test('做事步驟一行一步存起來，入座後寫進規則；沒寫的角色不多講', (t) => {
  const roles = tempRoles(t);
  assert.ok(roles.list().every((r) => r.steps.length === 3));
  const base = { group: '財務', name: '會計', tip: '稅額', role: '會計，看稅額' };
  roles.saveRole({ ...base, steps: '1. 先列金額\n\n② 對單據\n- 寫出差額\n3 月的另外列' });
  const steps = ['先列金額', '對單據', '寫出差額', '3 月的另外列'];
  assert.deepEqual(roles.list().at(-1).steps, steps);
  roles.saveRole({ ...base, old: '會計', tip: '改說明' });
  assert.deepEqual(castRole({ roleName: '會計' }, roles.list()).steps, steps);
  const { fakeProvider } = require('./helpers/fakes');
  const { buildTurnPrompt } = require('../lib/meeting/prompt');
  const say = (p) => buildTurnPrompt({ p: { name: 'a', dir: 'D:\\a', mcp: [], seen: 0, reqSent: '', summary: '', ownIds: new Set(), ...p }, provider: fakeProvider('a'), participants: [], messages: [], topic: '', requirements: [], readable: [], writable: [], length: 'brief' }).prompt;
  assert.match(say({ role: '會計', steps }), /1\. 先列金額\n  2\. 對單據/);
  assert.doesNotMatch(say({ role: '會計', steps: [] }), /照下面的順序做事/);
  roles.saveRole({ ...base, old: '會計', steps: '' });
  assert.equal(roles.list().at(-1).steps, undefined);
});

test('角色記住平常由誰擔任；改內容、改名都留著，說不記了才拿掉', (t) => {
  const roles = tempRoles(t);
  const base = { group: '挑毛病', name: '審查', tip: '找漏洞', role: '審查' };
  const usual = { engine: 'codex', model: 'big', modelLabel: 'Big' };
  roles.saveUsual('審查', usual);
  roles.saveRole({ ...base, old: '審查', name: '稽核' });
  assert.deepEqual(roles.list().find((r) => r.name === '稽核').usual, usual);
  roles.saveRole({ ...base, old: '稽核', forgetUsual: true });
  assert.equal(roles.list().find((r) => r.name === '審查').usual, undefined);
  assert.throws(() => roles.saveUsual('沒有的', usual), /名單裡沒有/);
});

test('記住的 AI 不能用要講原因；模型下架改用建議模型', () => {
  const models = { options: [{ value: 'big', label: 'Big' }, { value: 'mid', label: 'Mid' }], recommended: 'mid', defaultLabel: '預設' };
  const env = { unusable: () => '', modelsOf: () => models };
  const usual = { engine: 'codex', model: 'big', modelLabel: 'Big' };
  assert.equal(checkUsual(undefined, env), null);
  assert.deepEqual(checkUsual(usual, env), { ...usual, blocked: '', note: '' });
  assert.equal(checkUsual(usual, { ...env, unusable: () => '沒登入' }).blocked, '沒登入');
  const moved = checkUsual({ ...usual, model: 'old', modelLabel: 'Old' }, env);
  assert.deepEqual([moved.model, moved.modelLabel], ['mid', 'Mid']);
  assert.match(moved.note, /Old 已經沒有了/);
});
