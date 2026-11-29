import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const databaseUrl = process.env.DATABASE_URL;
const runId = randomUUID();

if (!databaseUrl) {
  throw new Error('Set DATABASE_URL to the isolated PostgreSQL test database before running this test.');
}
const databaseName = new URL(databaseUrl).pathname.replace(/^\//, '');
if (!databaseName.endsWith('_test')) {
  throw new Error(`Refusing to run distributed tests against database "${databaseName}"; it must end in _test.`);
}
const queuePrefix = `wager-test-${randomUUID().replaceAll('-', '').slice(0, 10)}`;

const testEnv = {
  ...process.env,
  DATABASE_URL: databaseUrl,
  TYPEORM_MIGRATIONS_RUN: 'false',
  AWS_REGION: process.env.AWS_REGION ?? 'us-east-1',
  AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID ?? 'test',
  AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
  SQS_ENDPOINT: process.env.SQS_ENDPOINT ?? 'http://localhost:4566',
  SQS_QUEUE_PREFIX: queuePrefix,
  SQS_CREATE_QUEUES: 'true',
  SQS_CONSUMER_ENABLED: 'false',
  OUTBOX_PUBLISHER_ENABLED: 'false',
};

const migration = spawnSync(
  process.execPath,
  ['node_modules/typeorm/cli.js', 'migration:run', '-d', 'dist/database/data-source.js'],
  { cwd: projectRoot, env: testEnv, stdio: 'inherit' },
);
if (migration.status !== 0) {
  throw new Error(`Could not apply database migrations (exit ${migration.status ?? migration.signal}).`);
}

async function unusedPort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((done, reject) => server.close((error) => error ? reject(error) : done()));
  return port;
}

function startApi(port) {
  const child = spawn(process.execPath, ['dist/main.js'], {
    cwd: projectRoot,
    env: { ...testEnv, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const recentOutput = [];
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      recentOutput.push(...chunk.split(/\r?\n/).filter(Boolean));
      if (recentOutput.length > 30) recentOutput.splice(0, recentOutput.length - 30);
    });
  }
  return { child, port, recentOutput };
}

async function waitUntilReady(instance) {
  const deadline = Date.now() + 45_000;
  let lastError;
  while (Date.now() < deadline) {
    if (instance.child.exitCode !== null) {
      throw new Error(`API process exited early:\n${instance.recentOutput.join('\n')}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${instance.port}/health/live`);
      if (response.ok) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  const reason = lastError instanceof Error
    ? lastError.message
    : typeof lastError === 'string' ? lastError : 'unknown error';
  throw new Error(`API process did not become ready (${reason}):\n${instance.recentOutput.join('\n')}`);
}

async function stopApi(instance) {
  if (instance.child.exitCode !== null) return;
  const exited = once(instance.child, 'exit');
  instance.child.kill('SIGTERM');
  let timeout;
  const stopped = await Promise.race([
    exited.then(() => true),
    new Promise((done) => { timeout = setTimeout(() => done(false), 8_000); }),
  ]);
  clearTimeout(timeout);
  if (!stopped) {
    instance.child.kill('SIGKILL');
    await exited;
  }
}

async function jsonRequest(port, path, { method = 'GET', headers = {}, body } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const payload = await response.json();
  return { status: response.status, payload };
}

async function createWallet(port, initialAmount) {
  const { status, payload } = await jsonRequest(port, '/wallets', {
    method: 'POST',
    body: {
      playerId: `distributed-test-${randomUUID()}`,
      initialBalance: { amount: initialAmount, currency: 'BRL' },
    },
  });
  assert.equal(status, 201, JSON.stringify(payload));
  return payload;
}

function wager(wallet, { amount, kind = 'BET', externalId, referenceExternalTransactionId } = {}) {
  return {
    providerId: 'distributed-test-provider',
    externalTransactionId: externalId ?? `tx-${randomUUID()}`,
    playerId: wallet.playerId,
    walletId: wallet.id,
    roundId: 'distributed-test-round',
    gameId: 'distributed-test-game',
    kind,
    money: { amount, currency: 'BRL' },
    ...(referenceExternalTransactionId ? { referenceExternalTransactionId } : {}),
  };
}

async function submit(port, payload, idempotencyKey) {
  return jsonRequest(port, '/wagering/transactions', {
    method: 'POST',
    headers: { 'idempotency-key': idempotencyKey },
    body: payload,
  });
}

async function waitUntil(description, action, predicate, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let latest;
  while (Date.now() < deadline) {
    latest = await action();
    if (predicate(latest)) return latest;
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error(`Timed out waiting for ${description}; last value: ${JSON.stringify(latest)}`);
}

async function assertReconciled(port, walletId, expectedBalance) {
  const { status, payload } = await jsonRequest(port, `/wallets/${walletId}/reconciliation`, { method: 'POST' });
  assert.equal(status, 200, JSON.stringify(payload));
  assert.equal(payload.consistent, true, JSON.stringify(payload));
  assert.equal(payload.storedBalance.amount, expectedBalance);
  assert.equal(payload.calculatedBalance.amount, expectedBalance);
  return payload;
}

const instances = [];
try {
  const ports = await Promise.all([unusedPort(), unusedPort(), unusedPort()]);
  instances.push(...ports.map(startApi));
  await Promise.all(instances.map(waitUntilReady));
  console.log('Started three independent API processes.');

  const duplicateWallet = await createWallet(instances[0].port, '100.00');
  const duplicateWager = wager(duplicateWallet, { amount: '80.00', externalId: `${runId}-same-operation-50-times` });
  const sharedKey = `${runId}-same-idempotency-key-50-times`;
  const duplicateResponses = await Promise.all(Array.from({ length: 50 }, (_, index) =>
    submit(instances[index % instances.length].port, duplicateWager, sharedKey)),
  );
  const failedDuplicateResponses = duplicateResponses.filter(({ status, payload }) =>
    status !== 200 || payload.status !== 'PROCESSED');
  assert.equal(failedDuplicateResponses.length, 0, JSON.stringify({
    failed: failedDuplicateResponses.slice(0, 5),
    logs: instances.map(({ port, recentOutput }) => ({
      port,
      failures: recentOutput.filter((line) => /wager_transaction_infrastructure_failure|database_operation_failed|wallet_balance_update_failed/.test(line)),
    })),
  }));
  assert.equal(new Set(duplicateResponses.map(({ payload }) => payload.transactionId)).size, 1);
  assert.equal(duplicateResponses.filter(({ payload }) => payload.idempotentReplay === false).length, 1);
  assert.equal(duplicateResponses.filter(({ payload }) => payload.idempotentReplay === true).length, 49);
  const conflictingReplay = await submit(instances[2].port,
    { ...duplicateWager, money: { amount: '81.00', currency: 'BRL' } }, sharedKey);
  assert.equal(conflictingReplay.status, 409);
  assert.equal(conflictingReplay.payload.code, 'IDEMPOTENCY_PAYLOAD_CONFLICT');
  const duplicateBalance = (await jsonRequest(instances[2].port, `/wallets/${duplicateWallet.id}`)).payload.balance.amount;
  assert.equal(duplicateBalance, '20.00');
  const duplicateLedger = (await jsonRequest(instances[1].port, `/wallets/${duplicateWallet.id}/ledger`)).payload.items;
  assert.equal(duplicateLedger.filter(({ direction }) => direction === 'DEBIT').length, 1);
  await assertReconciled(instances[0].port, duplicateWallet.id, '20.00');
  console.log('50 redeliveries produced one debit and a consistent ledger.');

  const contentionWallet = await createWallet(instances[1].port, '100.00');
  const competing = await Promise.all([0, 1].map((index) => {
    const payload = wager(contentionWallet, { amount: '80.00', externalId: `${runId}-competing-bet-${index}` });
    return submit(instances[index].port, payload, `${runId}-competing-bet-key-${index}`);
  }));
  assert.equal(competing.filter(({ payload }) => payload.status === 'PROCESSED').length, 1);
  assert.equal(competing.filter(({ payload }) => payload.status === 'REJECTED' && payload.failureCode === 'INSUFFICIENT_FUNDS').length, 1);
  const contentionBalance = (await jsonRequest(instances[2].port, `/wallets/${contentionWallet.id}`)).payload.balance.amount;
  assert.equal(contentionBalance, '20.00');
  const contentionLedger = (await jsonRequest(instances[0].port, `/wallets/${contentionWallet.id}/ledger`)).payload.items;
  assert.equal(contentionLedger.filter(({ direction }) => direction === 'DEBIT').length, 1);
  await assertReconciled(instances[1].port, contentionWallet.id, '20.00');
  console.log('Two 80.00 bets against 100.00 yielded one debit and one insufficient-funds rejection.');

  const separateWallets = await Promise.all(instances.map((instance) => createWallet(instance.port, '50.00')));
  const independentResults = await Promise.all(separateWallets.map((wallet, index) =>
    submit(instances[(index + 1) % instances.length].port,
      wager(wallet, { amount: '10.00', externalId: `${runId}-independent-${index}` }),
      `${runId}-independent-key-${index}`),
  ));
  assert.ok(independentResults.every(({ status, payload }) => status === 200 && payload.status === 'PROCESSED'));
  await Promise.all(separateWallets.map((wallet, index) =>
    assertReconciled(instances[index].port, wallet.id, '40.00'),
  ));
  console.log('Different wallets processed concurrently and reconciled independently.');

  const referenceWallet = await createWallet(instances[0].port, '100.00');
  const delayedRefund = wager(referenceWallet, {
    amount: '20.00',
    kind: 'REFUND',
    externalId: `${runId}-refund-before-bet`,
    referenceExternalTransactionId: `${runId}-bet-arrived-later`,
  });
  const pending = await submit(instances[1].port, delayedRefund, `${runId}-pending-refund-key`);
  assert.equal(pending.status, 202);
  assert.equal(pending.payload.status, 'PENDING_REFERENCE');

  const lateBet = wager(referenceWallet, { amount: '20.00', externalId: `${runId}-bet-arrived-later` });
  const processedBet = await submit(instances[2].port, lateBet, `${runId}-late-bet-key`);
  assert.equal(processedBet.status, 200);
  assert.equal(processedBet.payload.status, 'PROCESSED');
  const resolvedRefund = await waitUntil('pending refund to resolve after its bet arrives', async () => {
    const response = await jsonRequest(instances[0].port,
      `/wagering/transactions/${pending.payload.transactionId}`);
    return response.payload;
  }, (transaction) => transaction.status === 'PROCESSED');
  assert.ok(resolvedRefund.referenceTransactionId);
  const referenceBalance = (await jsonRequest(instances[1].port, `/wallets/${referenceWallet.id}`)).payload.balance.amount;
  assert.equal(referenceBalance, '100.00');
  await assertReconciled(instances[2].port, referenceWallet.id, '100.00');
  console.log('A REFUND delivered before its BET resolved without losing ledger consistency.');
} finally {
  await Promise.all(instances.map(stopApi));
}
