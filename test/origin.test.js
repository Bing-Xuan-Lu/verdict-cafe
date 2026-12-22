const test = require('node:test');
const assert = require('node:assert/strict');
const { isForeign } = require('../lib/infra/origin');

test('會議室網頁和命令列放行，別的網站擋下', () => {
  assert.equal(isForeign({ host: '127.0.0.1:3939' }), false);
  assert.equal(isForeign({ host: '127.0.0.1:3939', origin: 'http://127.0.0.1:3939' }), false);
  assert.equal(isForeign({ host: 'localhost:3939', origin: 'http://localhost:3939' }), false);

  assert.equal(isForeign({ host: '127.0.0.1:3939', origin: 'https://evil.example' }), true);
  assert.equal(isForeign({ host: '127.0.0.1:3939', origin: 'http://127.0.0.1:8080' }), true);
  assert.equal(isForeign({ host: '127.0.0.1:3939', origin: 'null' }), true);
  assert.equal(isForeign({ host: 'evil.example:3939', origin: 'http://evil.example:3939' }), true);
  assert.equal(isForeign({ host: '127.0.0.1.evil.example' }), true);
  assert.equal(isForeign({}), true);
});
