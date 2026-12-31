import test from 'node:test';
import assert from 'node:assert/strict';
import { CarGateway } from '../src/carGateway.js';

async function startGateway(options = {}) {
  const gateway = new CarGateway({ token: 'test-token', leaseMs: 200, ackTimeoutMs: 2000, ...options });
  const server = await gateway.start({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { gateway, server, base };
}

function headers() {
  return { authorization: 'Bearer test-token', 'content-type': 'application/json' };
}

test('unauthorized requests are rejected', async (t) => {
  const { server, base } = await startGateway();
  t.after(() => server.close());
  const response = await fetch(`${base}/health`);
  assert.equal(response.status, 401);
});

test('mode toggle and health', async (t) => {
  const { server, base } = await startGateway();
  t.after(() => server.close());
  let response = await fetch(`${base}/mode`, {
    method: 'POST', headers: headers(), body: JSON.stringify({ carMode: true })
  });
  assert.deepEqual(await response.json(), { ok: true, carMode: true });
  response = await fetch(`${base}/health`, { headers: headers() });
  const health = await response.json();
  assert.equal(health.carMode, true);
  assert.equal(health.queued, 0);
});

test('job delivery, ack printed resolves enqueue', async (t) => {
  const { gateway, server, base } = await startGateway();
  t.after(() => server.close());
  const printed = gateway.enqueue(Buffer.from([0x1b, 0x40, 0x41]), 'message');
  const response = await fetch(`${base}/jobs/next?wait=1`, { headers: headers() });
  assert.equal(response.status, 200);
  const { job } = await response.json();
  assert.equal(job.label, 'message');
  assert.deepEqual([...Buffer.from(job.data, 'base64')], [0x1b, 0x40, 0x41]);
  const ack = await fetch(`${base}/jobs/${job.id}/ack`, {
    method: 'POST', headers: headers(), body: JSON.stringify({ status: 'printed' })
  });
  assert.equal(ack.status, 200);
  await printed;
});

test('ack failed rejects enqueue', async (t) => {
  const { gateway, server, base } = await startGateway();
  t.after(() => server.close());
  const printed = gateway.enqueue(Buffer.from('x'), 'message');
  const rejection = assert.rejects(printed, /paper out/);
  const { job } = await (await fetch(`${base}/jobs/next?wait=1`, { headers: headers() })).json();
  await fetch(`${base}/jobs/${job.id}/ack`, {
    method: 'POST', headers: headers(),
    body: JSON.stringify({ status: 'failed', error: 'paper out' })
  });
  await rejection;
});

test('long poll returns 204 when no job, wakes on enqueue', async (t) => {
  const { gateway, server, base } = await startGateway();
  t.after(() => server.close());
  const empty = await fetch(`${base}/jobs/next?wait=0`, { headers: headers() });
  assert.equal(empty.status, 204);

  const pending = fetch(`${base}/jobs/next?wait=5`, { headers: headers() });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const printed = gateway.enqueue(Buffer.from('y'), 'slot');
  const response = await pending;
  assert.equal(response.status, 200);
  const { job } = await response.json();
  await fetch(`${base}/jobs/${job.id}/ack`, {
    method: 'POST', headers: headers(), body: JSON.stringify({ status: 'printed' })
  });
  await printed;
});

test('leased job is redelivered after lease expiry with same id', async (t) => {
  const { gateway, server, base } = await startGateway();
  t.after(() => server.close());
  const printed = gateway.enqueue(Buffer.from('z'), 'message');
  const first = await (await fetch(`${base}/jobs/next?wait=1`, { headers: headers() })).json();
  // リース中は再配信されない
  const during = await fetch(`${base}/jobs/next?wait=0`, { headers: headers() });
  assert.equal(during.status, 204);
  await new Promise((resolve) => setTimeout(resolve, 250));
  const second = await (await fetch(`${base}/jobs/next?wait=1`, { headers: headers() })).json();
  assert.equal(second.job.id, first.job.id);
  await fetch(`${base}/jobs/${first.job.id}/ack`, {
    method: 'POST', headers: headers(), body: JSON.stringify({ status: 'printed' })
  });
  await printed;
});

test('ack timeout rejects and drops the job', async (t) => {
  const { gateway, server, base } = await startGateway({ ackTimeoutMs: 150 });
  t.after(() => server.close());
  const printed = gateway.enqueue(Buffer.from('w'), 'message');
  const rejection = assert.rejects(printed, /ACK/);
  await rejection;
  const response = await fetch(`${base}/jobs/next?wait=0`, { headers: headers() });
  assert.equal(response.status, 204);
});
