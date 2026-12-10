#!/usr/bin/env node
import { randomUUID } from 'node:crypto';

const options = parseArgs(process.argv.slice(2));
const samples = [];
const runStartedAt = performance.now();
const runStartedIso = new Date().toISOString();
const virtualUsers = Array.from({ length: options.users }, (_, index) => ({
  clientId: randomUUID(),
  label: `visitor-${index + 1}`,
  ticketId: null,
}));

async function request(path, { method = 'GET', body } = {}) {
  const startedAt = performance.now();
  let response;
  let payload;
  let transportError = null;
  try {
    const url = new URL(path, options.url);
    if (options.eventId) url.searchParams.set('event', options.eventId);
    response = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    payload = await response.json();
  } catch (error) {
    transportError = error.message;
  }
  const sample = {
    operation: `${method} ${path.split('?')[0].replace(/\/api\/tickets\/[^/]+$/, '/api/tickets/:id')}`,
    status: response?.status ?? null,
    durationMs: round(performance.now() - startedAt),
    ok: Boolean(response?.ok),
    ...(transportError ? { error: transportError } : {}),
  };
  samples.push(sample);
  return { payload, sample };
}

async function pool(items, task) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(options.concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await task(items[index], index);
    }
  });
  await Promise.all(workers);
}

async function safelyGetState() {
  const { payload, sample } = await request('/api/state');
  return sample.ok ? payload : null;
}

const before = await safelyGetState();
const joined = new Map();
const retryResults = [];

await pool(virtualUsers, async (visitor) => {
  const result = await request('/api/join', { method: 'POST', body: { clientId: visitor.clientId } });
  if (result.sample.ok && result.payload?.id) {
    visitor.ticketId = result.payload.id;
    joined.set(visitor.clientId, result.payload.id);
  }
});

await pool(virtualUsers.filter((visitor) => visitor.ticketId), async (visitor) => {
  const result = await request('/api/join', { method: 'POST', body: { clientId: visitor.clientId } });
  const passed = result.sample.ok && result.payload?.id === visitor.ticketId;
  retryResults.push({ visitor: visitor.label, passed });
});

const observedAdmissions = new Map();
for (let round = 0; round < options.polls; round += 1) {
  await pool(virtualUsers.filter((visitor) => visitor.ticketId), async (visitor) => {
    const result = await request(`/api/tickets/${encodeURIComponent(visitor.ticketId)}`);
    if (result.sample.ok && result.payload?.admittedAt) observedAdmissions.set(visitor.ticketId, result.payload.admittedAt);
  });
  if (round + 1 < options.polls && options.pauseMs > 0) await delay(options.pauseMs);
}

const after = await safelyGetState();
const successfulSamples = samples.filter((sample) => sample.ok);
const queueLimitRejections = samples.filter((sample) =>
  sample.operation === 'POST /api/join' && sample.status === 429,
);
const failedSamples = samples.filter((sample) => !sample.ok &&
  !(options.allowFull && sample.operation === 'POST /api/join' && sample.status === 429),
);
const durations = samples.map((sample) => sample.durationMs);
const retryPassed = retryResults.filter((result) => result.passed).length;
const admissionsPerSecond = new Map();
for (const admittedAt of observedAdmissions.values()) {
  const second = Math.floor(admittedAt / 1000);
  admissionsPerSecond.set(second, (admissionsPerSecond.get(second) ?? 0) + 1);
}
const observedAdmissionRateSampled = observedAdmissions.size > 0;
const admissionRateCheckApplicable = joined.size > 0 || !options.allowFull;
const observedAdmissionRatePassed = Boolean(after && (!admissionRateCheckApplicable ||
  (observedAdmissionRateSampled && [...admissionsPerSecond.values()]
    .every((count) => count <= after.config.admissionsPerSecond))));
const byOperation = samples.reduce((groups, sample) => {
  (groups[sample.operation] ??= []).push(sample);
  return groups;
}, {});
const elapsedSeconds = Math.max((performance.now() - runStartedAt) / 1000, 0.001);

const report = {
  scenario: {
    url: options.url,
    eventId: options.eventId,
    virtualUsers: options.users,
    concurrency: options.concurrency,
    statusPollsPerUser: options.polls,
    pauseBetweenPollsMs: options.pauseMs,
    allowFull: options.allowFull,
    startedAt: runStartedIso,
    durationSeconds: round(elapsedSeconds, 2),
  },
  requests: {
    total: samples.length,
    successful: successfulSamples.length,
    failed: failedSamples.length,
    rejectedAtQueueLimit: queueLimitRejections.length,
    requestsPerSecond: round(samples.length / elapsedSeconds, 2),
    latencyMs: {
      average: round(mean(durations)),
      p50: percentile(durations, 0.5),
      p95: percentile(durations, 0.95),
      max: durations.length ? Math.max(...durations) : 0,
    },
    byOperation: Object.fromEntries(Object.entries(byOperation).map(([operation, rows]) => [operation, {
      total: rows.length,
      successful: rows.filter((row) => row.ok).length,
      averageLatencyMs: round(mean(rows.map((row) => row.durationMs))),
      p95LatencyMs: percentile(rows.map((row) => row.durationMs), 0.95),
    }])),
  },
  checks: {
    joinsCreated: joined.size,
    joinsRejectedAtQueueLimit: queueLimitRejections.length,
    idempotentRetriesPassed: retryPassed,
    idempotencyPassed: joined.size + (options.allowFull ? queueLimitRejections.length : 0) === options.users &&
      retryPassed === retryResults.length && retryResults.length === joined.size,
    capacityInvariantPassed: Boolean(after && after.metrics.occupied <= after.config.capacity),
    waitingLimitInvariantPassed: Boolean(after && after.metrics.waiting <= after.config.maxWaitingTickets),
    admissionRateCheckApplicable,
    observedAdmissionRateSampled,
    observedAdmissionRatePassed,
    queueOrderPassed: Boolean(after && after.queue.every((ticket, index, queue) =>
      ticket.position === index + 1 && (index === 0 || ticket.joinedAt >= queue[index - 1].joinedAt))),
    visitorsObservedAsAdmitted: observedAdmissions.size,
  },
  server: { before, after },
  failures: failedSamples.slice(0, 25),
};

const failedChecks = [
  ['idempotencyPassed', report.checks.idempotencyPassed],
  ['capacityInvariantPassed', report.checks.capacityInvariantPassed],
  ['waitingLimitInvariantPassed', report.checks.waitingLimitInvariantPassed],
  ['observedAdmissionRateSampled', !report.checks.admissionRateCheckApplicable || report.checks.observedAdmissionRateSampled],
  ['observedAdmissionRatePassed', report.checks.observedAdmissionRatePassed],
  ['queueOrderPassed', report.checks.queueOrderPassed],
].filter(([, passed]) => !passed).map(([name]) => name);
report.validation = {
  passed: report.requests.failed === 0 && failedChecks.length === 0,
  failedChecks,
};

console.log(JSON.stringify(report, null, 2));
if (!report.validation.passed) process.exitCode = 1;

function parseArgs(args) {
  const config = {
    url: process.env.BASE_URL ?? 'http://localhost:3000',
    eventId: null,
    users: 50,
    concurrency: 10,
    polls: 2,
    pauseMs: 1000,
    allowFull: false,
  };
  const mapping = { '--url': 'url', '--event': 'eventId', '--users': 'users', '--concurrency': 'concurrency', '--polls': 'polls', '--pause-ms': 'pauseMs' };
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--allow-full') {
      config.allowFull = true;
      continue;
    }
    if (args[index] === '--help' || args[index] === '-h') {
      console.log('Uso: npm run load -- [--url URL] [--event ID] [--users N] [--concurrency N] [--polls N] [--pause-ms N] [--allow-full]');
      process.exit(0);
    }
    const key = mapping[args[index]];
    if (!key || args[index + 1] === undefined) throw new Error(`Opción desconocida o sin valor: ${args[index]}`);
    const value = args[++index];
    config[key] = ['url', 'eventId'].includes(key) ? value : Number(value);
  }
  if (!Number.isInteger(config.users) || config.users < 1 || config.users > 10_000) throw new Error('--users debe estar entre 1 y 10000.');
  if (!Number.isInteger(config.concurrency) || config.concurrency < 1 || config.concurrency > 500) throw new Error('--concurrency debe estar entre 1 y 500.');
  if (!Number.isInteger(config.polls) || config.polls < 1 || config.polls > 100) throw new Error('--polls debe estar entre 1 y 100.');
  if (!Number.isInteger(config.pauseMs) || config.pauseMs < 0 || config.pauseMs > 60_000) throw new Error('--pause-ms debe estar entre 0 y 60000.');
  if (config.eventId !== null && !/^[a-zA-Z0-9._-]{1,64}$/.test(config.eventId)) {
    throw new Error('--event solo puede contener letras, números, punto, guion y guion bajo (máximo 64 caracteres).');
  }
  try {
    const parsedUrl = new URL(config.url);
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw new Error();
    config.url = parsedUrl.origin;
  } catch {
    throw new Error('--url debe ser una URL HTTP o HTTPS válida.');
  }
  return config;
}

function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function percentile(values, fraction) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return round(sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)]);
}

function round(value, digits = 0) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
