import test from 'node:test';
import assert from 'node:assert/strict';
import { followCheck } from '../frontend/src/check-client.ts';

const run = async (responses, accepted = false) => {
  const output = [], methods = [];
  await followCheck('one', new AbortController().signal, report => output.push(report), accepted,
    async (_, options) => {
      methods.push([options.method, options.headers['X-Check-Id']]);
      const data = responses.shift();
      if (!data) throw new Error('disconnected');
      return Response.json(data);
    }, async () => {});
  return { output, methods };
};
test('lost acknowledgement reuses the ID and an intermittent GET does not end a check', async () => {
  const { output, methods } = await run([null, { id: 'one', status: 'running' }, null, { id: 'one', status: 'complete' }]);
  assert.deepEqual(methods, [['POST', 'one'], ['POST', 'one'], ['GET', undefined], ['GET', undefined]]);
  assert.deepEqual(output.map(item => item.phase ?? item.status), ['reconnecting','running','reconnecting','complete']);
});
test('the client joins a running job but never presents a later report as its own', async () => {
  const { output } = await run([{ id: 'other', status: 'running' }, { id: 'new', status: 'complete' }]);
  assert.equal(output.at(-1).status, 'superseded');
  assert.ok(!output.some(item => item.status === 'complete'));
});
test('a prolonged local disconnect gives an actionable result and stops polling', async () => {
  const { output, methods } = await run([]);
  assert.equal(methods.length, 4);
  assert.deepEqual(output.at(-1), { status: 'offline', id: 'one', accepted: false });
});
test('reconnecting an acknowledged job does not start another or follow a different run', async () => {
  const { output } = await run([{ status: 'running', id: 'one' }]);
  assert.equal(output.at(-1).accepted, true);
  for (const answer of [{ status: 'idle' }, { id: 'other', status: 'running' }]) {
    const resumed = await run([answer], output.at(-1).accepted);
    assert.deepEqual(resumed.methods, [['GET', undefined]]);
    assert.equal(resumed.output[0].status, 'superseded');
  }
});
