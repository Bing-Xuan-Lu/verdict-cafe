const test = require('node:test');
const assert = require('node:assert/strict');
const { billed } = require('../lib/ai/usage');
const { usageOf } = require('../lib/providers/agy');

test('用量上限：新讀與輸出全算，重複讀只算一成', () => {
  assert.equal(billed({ context: 1000, output: 50, cacheRead: 0 }), 1050);
  assert.equal(billed({ context: 1000, output: 50, cacheRead: 900 }), 240);
  assert.equal(billed(undefined), 0);
});

test('agy：只算這次發言的每一步，思考已含在輸出裡不重複加', () => {
  const steps = [
    { input_tokens: 16181, output_tokens: 282, thinking_tokens: 196, cache_read_tokens: 0 },
    { input_tokens: 3187, output_tokens: 272, thinking_tokens: 145, cache_read_tokens: 13976 },
  ];
  const usage = usageOf(steps);
  assert.deepEqual([usage.context, usage.output, usage.cacheRead, usage.lastContext], [33344, 554, 13976, 17163]);
  assert.equal(usageOf([]).lastContext, null);
});
