import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import pg from 'pg';
import {
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';

const { Client } = pg;
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('Set DATABASE_URL to the isolated PostgreSQL test database.');
const databaseName = new URL(databaseUrl).pathname.replace(/^\//, '');
if (!databaseName.endsWith('_test')) {
  throw new Error(`Refusing to run messaging tests against database "${databaseName}"; it must end in _test.`);
}
const queuePrefix = `wager-test-${randomUUID().replaceAll('-', '').slice(0, 10)}`;

const endpoint = process.env.SQS_ENDPOINT ?? 'http://localhost:4566';
const baseEnv = {
  ...process.env,
  NODE_ENV: 'test',
  DATABASE_URL: databaseUrl,
  TYPEORM_MIGRATIONS_RUN: 'false',
  AWS_REGION: process.env.AWS_REGION ?? 'us-east-1',
  AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID ?? 'test',
  AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
  SQS_ENDPOINT: endpoint,
  SQS_QUEUE_PREFIX: queuePrefix,
  SQS_VISIBILITY_TIMEOUT_SECONDS: '2',
  SQS_CREATE_QUEUES: 'true',
};
const migration = spawnSync(
  process.execPath,
  ['node_modules/typeorm/cli.js', 'migration:run', '-d', 'dist/database/data-source.js'],
  { cwd: projectRoot, env: baseEnv, stdio: 'inherit' },
);
if (migration.status !== 0) {
  throw new Error(`Could not apply database migrations (exit ${migration.status ?? migration.signal}).`);
}

const database = new Client({ connectionString: databaseUrl });
await database.connect();
const schemaRules = await database.query(
  `SELECT conname AS name FROM pg_constraint
   WHERE conname = ANY($1::text[])
   UNION ALL
   SELECT indexname AS name FROM pg_indexes WHERE indexname = 'ix_outbox_aggregate_due'
   UNION ALL
   SELECT tgname AS name FROM pg_trigger WHERE tgname = 'trg_wallet_ledger_immutable'`,
  [[
    'uq_wallet_player_currency',
    'uq_wager_provider_idempotency',
    'ck_ledger_balances',
    'ix_outbox_aggregate_due',
    'trg_wallet_ledger_immutable',
  ]],
);
const schemaRuleNames = new Set(schemaRules.rows.map(({ name }) => name));
for (const name of [
  'uq_wallet_player_currency',
  'uq_wager_provider_idempotency',
  'ck_ledger_balances',
  'ix_outbox_aggregate_due',
  'trg_wallet_ledger_immutable',
]) assert.ok(schemaRuleNames.has(name), `expected database rule ${name}`);

async function expectSqlFailure(sql, values, expectedCode, expectedMessage) {
  await database.query('BEGIN');
  let failure;
  try {
    await database.query(sql, values);
  } catch (error) {
    failure = error;
  }
  await database.query('ROLLBACK');
  assert.ok(failure, 'expected the database statement to fail');
  if (expectedCode) assert.equal(failure.code, expectedCode);
  if (expectedMessage) assert.match(failure.message, expectedMessage);
}

const sqs = new SQSClient({
  region: baseEnv.AWS_REGION,
  endpoint,
  credentials: {
    accessKeyId: baseEnv.AWS_ACCESS_KEY_ID,
    secretAccessKey: baseEnv.AWS_SECRET_ACCESS_KEY,
  },
});
const queueUrl = async (name) => {
  const result = await sqs.send(new GetQueueUrlCommand({ QueueName: `${queuePrefix}-${name}` }));
  assert.ok(result.QueueUrl, `SQS queue ${name} should exist`);
  return result.QueueUrl;
};

async function unusedPort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((done, reject) => server.close((error) => error ? reject(error) : done()));
  return port;
}

function launch(port, { consumer, publisher, pauseBeforeAckMs = 0 }) {
  const child = spawn(process.execPath, ['dist/main.js'], {
    cwd: projectRoot,
    env: {
      ...baseEnv,
      PORT: String(port),
      SQS_CONSUMER_ENABLED: String(consumer),
      OUTBOX_PUBLISHER_ENABLED: String(publisher),
      WAGER_TEST_PAUSE_BEFORE_ACK_MS: String(pauseBeforeAckMs),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = [];
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      output.push(...chunk.split(/\r?\n/).filter(Boolean));
      if (output.length > 40) output.splice(0, output.length - 40);
    });
  }
  return { child, port, output };
}

async function waitForReady(app) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (app.child.exitCode !== null) throw new Error(`API exited early:\n${app.output.join('\n')}`);
    try {
      const response = await fetch(`http://127.0.0.1:${app.port}/health/ready`);
      if (response.ok) return;
    } catch {
      // The service may still be starting or provisioning its queues.
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error(`API did not become ready:\n${app.output.join('\n')}`);
}

async function stop(app) {
  if (!app || app.child.exitCode !== null) return;
  const exited = once(app.child, 'exit');
  app.child.kill('SIGTERM');
  let timeout;
  const graceful = await Promise.race([
    exited.then(() => true),
    new Promise((done) => { timeout = setTimeout(() => done(false), 25_000); }),
  ]);
  clearTimeout(timeout);
  if (!graceful) {
    app.child.kill('SIGKILL');
    await exited;
  }
}

async function waitUntil(description, action, predicate, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  let latest;
  while (Date.now() < deadline) {
    latest = await action();
    if (predicate(latest)) return latest;
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error(`Timed out waiting for ${description}; last value: ${JSON.stringify(latest)}`);
}

async function postJson(port, path, body) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, payload: await response.json() };
}

async function createWallet(port) {
  const response = await postJson(port, '/wallets', {
    playerId: `messaging-test-${randomUUID()}`,
    initialBalance: { amount: '100.00', currency: 'BRL' },
  });
  assert.equal(response.status, 201, JSON.stringify(response.payload));
  return response.payload;
}

async function sendWagerMessage(url, envelope, deduplicationId) {
  await sqs.send(new SendMessageCommand({
    QueueUrl: url,
    MessageBody: JSON.stringify(envelope),
    MessageGroupId: envelope.data.walletId,
    MessageDeduplicationId: deduplicationId,
  }));
}

let app;
let publisherApp;
try {
  const port = await unusedPort();
  app = launch(port, { consumer: true, publisher: false, pauseBeforeAckMs: 30_000 });
  await waitForReady(app);
  const wallet = await createWallet(port);
  await expectSqlFailure(
    'UPDATE wallets SET balance = -1 WHERE id = $1',
    [wallet.id],
    '23514',
  );
  const messageId = `message-${randomUUID()}`;
  const externalTransactionId = `external-${randomUUID()}`;
  const idempotencyKey = `idem-${randomUUID()}`;
  const envelope = {
    messageId,
    type: 'WagerTransactionRequested',
    occurredAt: new Date().toISOString(),
    data: {
      providerId: 'messaging-test-provider',
      externalTransactionId,
      idempotencyKey,
      playerId: wallet.playerId,
      walletId: wallet.id,
      roundId: 'messaging-test-round',
      gameId: 'messaging-test-game',
      kind: 'BET',
      money: { amount: '30.00', currency: 'BRL' },
    },
  };
  const transactionsUrl = await queueUrl('wager-transactions.fifo');
  const eventsUrl = await queueUrl('wager-events.fifo');
  const deadLetterUrl = await queueUrl('wager-transactions-dlq.fifo');
  await sendWagerMessage(transactionsUrl, envelope, `initial-${randomUUID()}`);

  const transaction = await waitUntil('SQS wager commit', async () => {
    const result = await database.query(
      `SELECT id, status FROM wager_transactions
       WHERE provider_id = $1 AND external_transaction_id = $2`,
      [envelope.data.providerId, externalTransactionId],
    );
    return result.rows[0];
  }, (row) => row?.status === 'PROCESSED');

  const atomicRows = await database.query(
    `SELECT
       (SELECT COUNT(*)::int FROM inbox_messages WHERE consumer_name = 'wager-transaction-consumer' AND message_id = $1) AS inbox_count,
       (SELECT processed_at IS NOT NULL FROM inbox_messages WHERE consumer_name = 'wager-transaction-consumer' AND message_id = $1) AS inbox_processed,
       (SELECT COUNT(*)::int FROM wallet_ledger_entries WHERE transaction_id = $2) AS ledger_count,
       (SELECT COUNT(*)::int FROM outbox_messages WHERE aggregate_id = $3 AND payload->'data'->>'transactionId' = $4) AS outbox_count`,
    [messageId, transaction.id, wallet.id, transaction.id],
  );
  assert.deepEqual(atomicRows.rows[0], {
    inbox_count: 1,
    inbox_processed: true,
    ledger_count: 1,
    outbox_count: 2,
  });
  const ledgerEntry = await database.query(
    'SELECT id FROM wallet_ledger_entries WHERE transaction_id = $1',
    [transaction.id],
  );
  await expectSqlFailure(
    'UPDATE wallet_ledger_entries SET amount = amount WHERE id = $1',
    [ledgerEntry.rows[0].id],
    'P0001',
    /ledger entries are immutable/,
  );
  await waitUntil('worker to pause after commit and before ack', async () => app.output,
    (lines) => lines.some((line) => line.includes('wager_test_commit_waiting_before_ack')));
  const crashedWorker = app;
  const crashed = once(crashedWorker.child, 'exit');
  crashedWorker.child.kill('SIGKILL');
  await crashed;
  app = undefined;
  console.log('Killed a worker after database commit and before SQS ack.');

  const raceProbes = [];
  const probeEventType = `${queuePrefix}-PublisherRaceProbe`;
  for (let group = 0; group < 20; group += 1) {
    const aggregateId = randomUUID();
    for (const sequence of [1, 2]) {
      const eventId = randomUUID();
      raceProbes.push({
        id: eventId,
        aggregateId,
        eventType: probeEventType,
        occurredAt: new Date(Date.now() + sequence * 10),
        payload: {
          eventId,
          eventType: probeEventType,
          aggregateId,
          correlationId: eventId,
          occurredAt: new Date().toISOString(),
          version: 1,
          data: { probeId: eventId, sequence },
        },
      });
    }
  }
  for (const probe of raceProbes) {
    await database.query(
      `INSERT INTO outbox_messages (id, aggregate_id, event_type, payload, occurred_at)
       VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [probe.id, probe.aggregateId, probe.eventType, JSON.stringify(probe.payload), probe.occurredAt],
    );
  }

  const publisherPort = await unusedPort();
  publisherApp = launch(publisherPort, { consumer: false, publisher: true });
  app = launch(port, { consumer: true, publisher: true });
  await Promise.all([waitForReady(app), waitForReady(publisherApp)]);
  await waitUntil('redelivered SQS message to be acknowledged', async () => {
    const result = await sqs.send(new GetQueueAttributesCommand({
      QueueUrl: transactionsUrl,
      AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
    }));
    return result.Attributes;
  }, (attributes) => attributes?.ApproximateNumberOfMessages === '0' &&
    attributes?.ApproximateNumberOfMessagesNotVisible === '0');
  const redeliveredInbox = await database.query(
    `SELECT processed_at FROM inbox_messages
     WHERE consumer_name = 'wager-transaction-consumer' AND message_id = $1`,
    [messageId],
  );

  const durableState = await waitUntil('outbox recovery publication', async () => {
    const result = await database.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE published_at IS NOT NULL)::int AS published
       FROM outbox_messages WHERE aggregate_id = $1 OR event_type = $2`,
      [wallet.id, probeEventType],
    );
    return result.rows[0];
  }, (row) => row.total >= 44 && row.published === row.total);
  assert.ok(redeliveredInbox.rows[0]?.processed_at);
  assert.equal(durableState.published, durableState.total);
  assert.ok(app.output.some((line) => line.includes('outbox_event_published')),
    'the recovery process should publish outbox messages');
  assert.ok(publisherApp.output.some((line) => line.includes('outbox_event_published')),
    'the competing publisher should publish outbox messages too');
  const publishedProbeOrders = await database.query(
    `SELECT aggregate_id,
            ARRAY_AGG((payload->'data'->>'sequence')::integer ORDER BY published_at, id) AS sequences
     FROM outbox_messages
     WHERE event_type = $1
     GROUP BY aggregate_id`,
    [probeEventType],
  );
  assert.equal(publishedProbeOrders.rows.length, 20);
  assert.ok(publishedProbeOrders.rows.every(({ sequences }) => sequences[0] === 1 && sequences[1] === 2),
    JSON.stringify(publishedProbeOrders.rows));

  const duplicateEffects = await database.query(
    `SELECT
       (SELECT COUNT(*)::int FROM wager_transactions WHERE provider_id = $1 AND external_transaction_id = $2) AS transaction_count,
       (SELECT COUNT(*)::int FROM wallet_ledger_entries WHERE wallet_id = $3 AND direction = 'DEBIT') AS debit_count`,
    [envelope.data.providerId, externalTransactionId, wallet.id],
  );
  assert.deepEqual(duplicateEffects.rows[0], { transaction_count: 1, debit_count: 1 });
  console.log('SQS redelivery recovered after the crash with a single debit and inbox row.');

  const publishedTypes = new Set();
  await waitUntil('transaction events on the SQS events queue', async () => {
    const eventMessages = await sqs.send(new ReceiveMessageCommand({
      QueueUrl: eventsUrl,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: 2,
      VisibilityTimeout: 0,
    }));
    for (const message of eventMessages.Messages ?? []) {
      const event = JSON.parse(message.Body ?? '{}');
      if (event.data?.transactionId === transaction.id) publishedTypes.add(event.eventType);
      if (message.ReceiptHandle) {
        await sqs.send(new DeleteMessageCommand({ QueueUrl: eventsUrl, ReceiptHandle: message.ReceiptHandle }));
      }
    }
    return [...publishedTypes];
  }, (types) => types.includes('WagerTransactionProcessed') && types.includes('WalletBalanceChanged'));

  const poisonId = `poison-${randomUUID()}`;
  await sqs.send(new SendMessageCommand({
    QueueUrl: transactionsUrl,
    MessageBody: JSON.stringify({ messageId: poisonId, type: 'UnsupportedWagerMessage' }),
    MessageGroupId: `invalid-${wallet.id}`,
    MessageDeduplicationId: poisonId,
  }));
  const deadLetteredBodies = new Set();
  await waitUntil('invalid message to reach the dead-letter queue', async () => {
    const result = await sqs.send(new ReceiveMessageCommand({
      QueueUrl: deadLetterUrl,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: 2,
      VisibilityTimeout: 0,
    }));
    for (const message of result.Messages ?? []) deadLetteredBodies.add(message.Body ?? '');
    return [...deadLetteredBodies];
  }, (bodies) => bodies.some((body) => body.includes(poisonId)), 90_000);

  const reconciliation = await fetch(`http://127.0.0.1:${port}/wallets/${wallet.id}/reconciliation`, { method: 'POST' });
  const reconciliationBody = await reconciliation.json();
  assert.equal(reconciliation.status, 200);
  assert.equal(reconciliationBody.consistent, true, JSON.stringify(reconciliationBody));
  assert.equal(reconciliationBody.storedBalance.amount, '70.00');
  console.log('A restarted publisher sent the durable outbox events.');
  console.log('Two publishers drained the same outbox concurrently; invalid input reached the DLQ after retries.');
} finally {
  await stop(app);
  await stop(publisherApp);
  sqs.destroy();
  await database.end();
}
