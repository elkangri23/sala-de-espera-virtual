#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { dirname, extname, resolve } from 'node:path';

const options = await parseArgs(process.argv.slice(2));
const MAX_FAILURE_DETAILS = 25;
const samples = [];
const runStartedAt = performance.now();
const runStartedIso = new Date().toISOString();
const interruptionController = new AbortController();
let interrupted = false;
let interruptedBy = null;
let currentPhase = 'inicialización';

function handleInterruption(signal) {
  if (interrupted) return;
  interrupted = true;
  interruptedBy = signal;
  interruptionController.abort();
}

process.once('SIGINT', () => handleInterruption('SIGINT'));
process.once('SIGTERM', () => handleInterruption('SIGTERM'));

const virtualUsers = Array.from({ length: options.users }, (_, index) => ({
  clientId: randomUUID(),
  label: `visitor-${index + 1}`,
  ticketId: null,
}));

async function request(path, { method = 'GET', body, visitor, phase } = {}) {
  const startedAt = performance.now();
  let response;
  let payload;
  let transportError = null;
  let timedOut = false;
  const controller = new AbortController();
  const abortOnInterrupt = () => controller.abort();
  interruptionController.signal.addEventListener('abort', abortOnInterrupt, { once: true });
  if (interruptionController.signal.aborted) abortOnInterrupt();
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.requestTimeoutMs);
  try {
    const url = new URL(path, options.url);
    if (options.eventId) url.searchParams.set('event', options.eventId);
    response = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    payload = await response.json();
  } catch (error) {
    timedOut ||= error.name === 'TimeoutError';
    transportError = timedOut
      ? `Timeout de petición tras ${options.requestTimeoutMs} ms`
      : interrupted ? 'Petición cancelada por interrupción del usuario' : error.message;
  } finally {
    clearTimeout(timeoutId);
    interruptionController.signal.removeEventListener('abort', abortOnInterrupt);
  }
  const responseError = typeof payload?.error === 'string' ? payload.error.trim().slice(0, 300) : null;
  const responseCode = typeof payload?.code === 'string' ? payload.code : null;
  const sample = {
    operation: `${method} ${path.split('?')[0].replace(/\/api\/tickets\/[^/]+(\/enter)?$/, (_, suffix = '') => `/api/tickets/:id${suffix}`)}`,
    ...(visitor ? { visitor: visitor.label } : {}),
    ...(phase ? { phase } : {}),
    status: response?.status ?? null,
    durationMs: round(performance.now() - startedAt),
    ok: Boolean(response?.ok && !transportError),
    timedOut,
    ...(transportError ? { error: transportError } : {}),
    ...(responseError ? { responseError } : {}),
    ...(responseCode ? { responseCode } : {}),
  };
  samples.push(sample);
  return { payload, sample };
}

async function pool(items, task, label) {
  let cursor = 0;
  let completed = 0;
  const progressInterval = Math.max(1, Math.ceil(items.length / 10));
  const workers = Array.from({ length: Math.min(options.concurrency, items.length) }, async () => {
    while (cursor < items.length && !interrupted) {
      const index = cursor++;
      await task(items[index], index);
      completed += 1;
      if (options.progress && (completed === items.length || completed % progressInterval === 0)) {
        process.stderr.write(`\r${label}: ${completed}/${items.length}`);
        if (completed === items.length) process.stderr.write('\n');
      }
    }
  });
  await Promise.all(workers);
}

async function safelyGetState(phase) {
  const { payload, sample } = await request('/api/state', { phase });
  return sample.ok ? payload : null;
}

currentPhase = 'state-before';
const before = await safelyGetState('state-before');
const joined = new Map();
const retryResults = [];

if (!interrupted) {
  currentPhase = 'join';
  await pool(virtualUsers, async (visitor) => {
    const result = await request('/api/join', { method: 'POST', body: { clientId: visitor.clientId }, visitor, phase: 'join' });
    if (result.sample.ok && result.payload?.id) {
      visitor.ticketId = result.payload.id;
      joined.set(visitor.clientId, result.payload.id);
    }
  }, 'Alta inicial');
}

if (!interrupted) {
  currentPhase = 'idempotent-retry';
  await pool(virtualUsers.filter((visitor) => visitor.ticketId), async (visitor) => {
    const result = await request('/api/join', { method: 'POST', body: { clientId: visitor.clientId }, visitor, phase: 'idempotent-retry' });
    const passed = result.sample.ok && result.payload?.id === visitor.ticketId;
    retryResults.push({ visitor: visitor.label, passed });
  }, 'Reintentos idempotentes');
}

const observedAdmissions = new Map();
for (let round = 0; round < options.polls; round += 1) {
  if (interrupted) break;
  currentPhase = `status-poll-${round + 1}`;
  await pool(virtualUsers.filter((visitor) => visitor.ticketId), async (visitor) => {
    const result = await request(`/api/tickets/${encodeURIComponent(visitor.ticketId)}`, {
      visitor,
      phase: `status-poll-${round + 1}`,
    });
    if (result.sample.ok && Number.isFinite(result.payload?.admittedAt) && Number.isFinite(result.payload?.joinedAt)) {
      observedAdmissions.set(visitor.ticketId, {
        status: result.payload.status,
        admittedAt: result.payload.admittedAt,
        waitMs: Math.max(0, result.payload.admittedAt - result.payload.joinedAt),
      });
    }
  }, `Sondeo ${round + 1}/${options.polls}`);
  if (round + 1 < options.polls && options.pauseMs > 0) await delay(options.pauseMs);
}

const admissionEntryResults = [];
if (options.enterAdmitted && !interrupted) {
  const entryCandidates = virtualUsers.filter((visitor) =>
    visitor.ticketId && observedAdmissions.get(visitor.ticketId)?.status === 'admitted');
  currentPhase = 'enter-admitted';
  await pool(entryCandidates, async (visitor) => {
    const result = await request(`/api/tickets/${encodeURIComponent(visitor.ticketId)}/enter`, {
      method: 'POST',
      body: {},
      visitor,
      phase: 'enter-admitted',
    });
    const passed = result.sample.ok && result.payload?.status === 'entered';
    let retryPassed = null;
    if (options.retryEnter && passed) {
      const retry = await request(`/api/tickets/${encodeURIComponent(visitor.ticketId)}/enter`, {
        method: 'POST',
        body: {},
        visitor,
        phase: 'enter-idempotent-retry',
      });
      retryPassed = retry.sample.ok && retry.payload?.status === 'entered';
    }
    admissionEntryResults.push({ visitor: visitor.label, passed, retryPassed });
  }, 'Consumo de permisos');
}

currentPhase = 'state-after';
const after = interrupted ? null : await safelyGetState('state-after');
const successfulSamples = samples.filter((sample) => sample.ok);
const non2xxSamples = samples.filter((sample) =>
  sample.status !== null && (sample.status < 200 || sample.status >= 300),
);
const queueLimitRejections = samples.filter((sample) =>
  sample.operation === 'POST /api/join' && sample.status === 429 && sample.responseCode !== 'MEMORY_EVENT_LIMIT',
);
const memoryEventLimitResponses = samples.filter((sample) => sample.responseCode === 'MEMORY_EVENT_LIMIT');
const queueClosedRejections = samples.filter((sample) =>
  sample.operation === 'POST /api/join' && sample.status === 409,
);
const failedSamples = samples.filter((sample) => !sample.ok &&
  !(options.allowFull && sample.operation === 'POST /api/join' && sample.status === 429 && sample.responseCode !== 'MEMORY_EVENT_LIMIT') &&
  !(options.allowClosed && sample.operation === 'POST /api/join' && sample.status === 409),
);
const durations = samples.map((sample) => sample.durationMs);
const retryPassed = retryResults.filter((result) => result.passed).length;
const admissionsPerSecond = new Map();
for (const admission of observedAdmissions.values()) {
  const second = Math.floor(admission.admittedAt / 1000);
  admissionsPerSecond.set(second, (admissionsPerSecond.get(second) ?? 0) + 1);
}
const observedAdmissionRateSampled = observedAdmissions.size > 0;
const admissionWaitDurationsMs = [...observedAdmissions.values()].map(({ waitMs }) => waitMs);
const admissionWaitLimitApplicable = options.maxWaitSeconds !== null && admissionWaitDurationsMs.length > 0;
const admissionWaitLimitPassed = !admissionWaitLimitApplicable ||
  percentile(admissionWaitDurationsMs, 0.95) <= options.maxWaitSeconds * 1000;
const admittedTicketEntryCheckApplicable = options.enterAdmitted && admissionEntryResults.length > 0;
const admittedTicketEntryCheckPassed = !admittedTicketEntryCheckApplicable ||
  admissionEntryResults.every((result) => result.passed);
const admittedTicketEntryRetryCount = admissionEntryResults.filter((result) => result.retryPassed !== null).length;
const admittedTicketEntryRetryCheckApplicable = options.retryEnter && admittedTicketEntryRetryCount > 0;
const admittedTicketEntryRetryCheckPassed = !admittedTicketEntryRetryCheckApplicable ||
  admissionEntryResults.every((result) => result.retryPassed !== false);
const admissionRateCheckApplicable = joined.size > 0 || !(options.allowFull || options.allowClosed);
const observedAdmissionRatePassed = Boolean(after && (!admissionRateCheckApplicable ||
  (observedAdmissionRateSampled && [...admissionsPerSecond.values()]
    .every((count) => count <= after.config.admissionsPerSecond))));
const byOperation = samples.reduce((groups, sample) => {
  (groups[sample.operation] ??= []).push(sample);
  return groups;
}, {});
const byPhase = samples.reduce((groups, sample) => {
  (groups[sample.phase] ??= []).push(sample);
  return groups;
}, {});
const elapsedSeconds = Math.max((performance.now() - runStartedAt) / 1000, 0.001);

const report = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  status: interrupted ? 'partial' : 'complete',
  ...(interrupted ? { interruption: { signal: interruptedBy, phase: currentPhase, at: new Date().toISOString() } } : {}),
  runner: {
    nodeVersion: process.version,
    platform: process.platform,
    architecture: process.arch,
    availableParallelismEstimate: availableParallelism(),
  },
  scenario: {
    url: options.url,
    eventId: options.eventId,
    virtualUsers: options.users,
    concurrency: options.concurrency,
    statusPollsPerUser: options.polls,
    pauseBetweenPollsMs: options.pauseMs,
    allowFull: options.allowFull,
    allowClosed: options.allowClosed,
    maxWaitSeconds: options.maxWaitSeconds,
    enterAdmitted: options.enterAdmitted,
    retryEnter: options.retryEnter,
    startedAt: runStartedIso,
    durationSeconds: round(elapsedSeconds, 2),
    requestTimeoutMs: options.requestTimeoutMs,
  },
  requests: {
    total: samples.length,
    successful: successfulSamples.length,
    failed: failedSamples.length,
    non2xx: non2xxSamples.length,
    timedOut: samples.filter((sample) => sample.timedOut).length,
    rejectedAtQueueLimit: queueLimitRejections.length,
    memoryEventLimitResponses: memoryEventLimitResponses.length,
    rejectedAtQueueClosed: queueClosedRejections.length,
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
      timedOut: rows.filter((row) => row.timedOut).length,
      averageLatencyMs: round(mean(rows.map((row) => row.durationMs))),
      p95LatencyMs: percentile(rows.map((row) => row.durationMs), 0.95),
    }])),
    byPhase: Object.fromEntries(Object.entries(byPhase).map(([phase, rows]) => [phase, {
      total: rows.length,
      successful: rows.filter((row) => row.ok).length,
      unsuccessful: rows.filter((row) => !row.ok).length,
      non2xx: rows.filter((row) => row.status !== null && (row.status < 200 || row.status >= 300)).length,
      timedOut: rows.filter((row) => row.timedOut).length,
      averageLatencyMs: round(mean(rows.map((row) => row.durationMs))),
      p95LatencyMs: percentile(rows.map((row) => row.durationMs), 0.95),
    }])),
  },
  admissionWaitMs: {
    sampled: admissionWaitDurationsMs.length,
    average: admissionWaitDurationsMs.length ? round(mean(admissionWaitDurationsMs)) : null,
    p50: admissionWaitDurationsMs.length ? percentile(admissionWaitDurationsMs, 0.5) : null,
    p95: admissionWaitDurationsMs.length ? percentile(admissionWaitDurationsMs, 0.95) : null,
    max: admissionWaitDurationsMs.length ? Math.max(...admissionWaitDurationsMs) : null,
  },
  checks: {
    joinsCreated: joined.size,
    joinsRejectedAtQueueLimit: queueLimitRejections.length,
    joinsRejectedAtQueueClosed: queueClosedRejections.length,
    idempotentRetriesPassed: retryPassed,
    idempotencyPassed: joined.size +
      (options.allowFull ? queueLimitRejections.length : 0) +
      (options.allowClosed ? queueClosedRejections.length : 0) === options.users &&
      retryPassed === retryResults.length && retryResults.length === joined.size,
    capacityInvariantPassed: Boolean(after && after.metrics.occupied <= after.config.capacity),
    waitingLimitInvariantPassed: Boolean(after && after.metrics.waiting <= after.config.maxWaitingTickets),
    admissionRateCheckApplicable,
    observedAdmissionRateSampled,
    observedAdmissionRatePassed,
    admissionWaitLimitApplicable,
    admissionWaitLimitPassed,
    admittedTicketEntriesAttempted: admissionEntryResults.length,
    admittedTicketEntriesPassed: admissionEntryResults.filter((result) => result.passed).length,
    admittedTicketEntryCheckApplicable,
    admittedTicketEntryCheckPassed,
    admittedTicketEntryRetriesAttempted: admittedTicketEntryRetryCount,
    admittedTicketEntryRetriesPassed: admissionEntryResults.filter((result) => result.retryPassed === true).length,
    admittedTicketEntryRetryCheckApplicable,
    admittedTicketEntryRetryCheckPassed,
    queueOrderSampled: after?.queue.length ?? 0,
    queueOrderPassed: Boolean(after && after.queue.every((ticket, index, queue) =>
      ticket.position === index + 1 && (index === 0 || ticket.joinedAt >= queue[index - 1].joinedAt))),
    visitorsObservedAsAdmitted: observedAdmissions.size,
  },
  server: { before, after },
  failures: failedSamples.slice(0, MAX_FAILURE_DETAILS),
  failuresTruncated: failedSamples.length > MAX_FAILURE_DETAILS,
  failuresOmitted: Math.max(0, failedSamples.length - MAX_FAILURE_DETAILS),
};

const failedChecks = [
  ['requestsFailed', report.requests.failed === 0],
  ['idempotencyPassed', report.checks.idempotencyPassed],
  ['capacityInvariantPassed', report.checks.capacityInvariantPassed],
  ['waitingLimitInvariantPassed', report.checks.waitingLimitInvariantPassed],
  ['observedAdmissionRateSampled', !report.checks.admissionRateCheckApplicable || report.checks.observedAdmissionRateSampled],
  ['observedAdmissionRatePassed', report.checks.observedAdmissionRatePassed],
  ['admissionWaitLimitPassed', !report.checks.admissionWaitLimitApplicable || report.checks.admissionWaitLimitPassed],
  ['admittedTicketEntryCheckPassed', !report.checks.admittedTicketEntryCheckApplicable || report.checks.admittedTicketEntryCheckPassed],
  ['admittedTicketEntryRetryCheckPassed', !report.checks.admittedTicketEntryRetryCheckApplicable || report.checks.admittedTicketEntryRetryCheckPassed],
  ['queueOrderPassed', report.checks.queueOrderPassed],
].filter(([, passed]) => !passed).map(([name]) => name);
report.validation = {
  passed: report.requests.failed === 0 && failedChecks.length === 0,
  failedChecks,
};

const serializedReport = `${JSON.stringify(report, null, 2)}\n`;
let outputWriteFailed = false;
if (options.output) {
  const outputPath = resolve(options.output);
  const extension = extname(outputPath);
  const markdownPath = `${extension ? outputPath.slice(0, -extension.length) : outputPath}.md`;
  try {
    await writeArtifact(outputPath, serializedReport);
    await writeArtifact(markdownPath, renderMarkdown(report));
    console.error(`Informes ${interrupted ? 'parciales' : 'guardados'} en ${outputPath} y ${markdownPath}`);
  } catch (error) {
    console.error(`No se pudieron guardar los informes en ${outputPath}: ${error.message}`);
    outputWriteFailed = true;
  }
}
process.stdout.write(serializedReport);
if (interrupted) process.exitCode = interruptedBy === 'SIGTERM' ? 143 : 130;
else if (outputWriteFailed || !report.validation.passed) process.exitCode = 1;

async function parseArgs(args) {
  const config = {
    url: process.env.BASE_URL ?? 'http://localhost:3000',
    eventId: null,
    users: 50,
    concurrency: 10,
    polls: 2,
    pauseMs: 1000,
    requestTimeoutMs: 10_000,
    progress: false,
    allowFull: false,
    allowClosed: false,
    maxWaitSeconds: null,
    enterAdmitted: false,
    retryEnter: false,
    output: null,
  };
  const mapping = { '--url': 'url', '--event': 'eventId', '--users': 'users', '--concurrency': 'concurrency', '--polls': 'polls', '--pause-ms': 'pauseMs', '--request-timeout-ms': 'requestTimeoutMs', '--max-wait-seconds': 'maxWaitSeconds', '--out': 'output' };
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--allow-full') {
      config.allowFull = true;
      continue;
    }
    if (args[index] === '--allow-closed') {
      config.allowClosed = true;
      continue;
    }
    if (args[index] === '--enter-admitted') {
      config.enterAdmitted = true;
      continue;
    }
    if (args[index] === '--retry-enter') {
      config.enterAdmitted = true;
      config.retryEnter = true;
      continue;
    }
    if (args[index] === '--progress') {
      config.progress = true;
      continue;
    }
    if (args[index] === '--help' || args[index] === '-h') {
      await new Promise((resolve) => process.stdout.write(`${[
        'Uso: npm run load -- [opciones]',
        '',
        'Opciones:',
        '  --url URL                  API a cargar (por defecto BASE_URL o http://localhost:3000)',
        '  --event ID                 Actividad aislada; letras, números, punto, guion y guion bajo',
        '  --users N                  Visitantes, 1–10000 (por defecto 50)',
        '  --concurrency N            Solicitudes simultáneas, 1–500 (por defecto 10)',
        '  --polls N                  Consultas de estado por visitante, 1–100 (por defecto 2)',
        '  --pause-ms N               Pausa entre consultas, 0–60000 ms (por defecto 1000)',
        '  --request-timeout-ms N     Timeout por petición, 100–120000 ms (por defecto 10000)',
        '  --max-wait-seconds N       Falla si p95 de admisión supera 1–86400 s',
        '  --allow-full               Acepta rechazos HTTP 429 por cola llena',
        '  --allow-closed             Acepta rechazos HTTP 409 por cola cerrada',
        '  --enter-admitted           Consume los permisos observados como admitidos',
        '  --retry-enter              Repite cada consumo exitoso y comprueba su idempotencia',
        '  --out ARCHIVO.json         Guarda JSON y Markdown con el mismo nombre base',
        '  --progress                 Muestra el avance en stderr',
        '  -h, --help                 Muestra esta ayuda',
      ].join('\n')}\n`, resolve));
      process.exit(0);
    }
    const key = mapping[args[index]];
    if (!key || args[index + 1] === undefined) throw new Error(`Opción desconocida o sin valor: ${args[index]}`);
    const value = args[++index];
    config[key] = ['url', 'eventId', 'output'].includes(key) ? value : Number(value);
  }
  if (!Number.isInteger(config.users) || config.users < 1 || config.users > 10_000) throw new Error('--users debe estar entre 1 y 10000.');
  if (!Number.isInteger(config.concurrency) || config.concurrency < 1 || config.concurrency > 500) throw new Error('--concurrency debe estar entre 1 y 500.');
  if (!Number.isInteger(config.polls) || config.polls < 1 || config.polls > 100) throw new Error('--polls debe estar entre 1 y 100.');
  if (!Number.isInteger(config.pauseMs) || config.pauseMs < 0 || config.pauseMs > 60_000) throw new Error('--pause-ms debe estar entre 0 y 60000.');
  if (!Number.isInteger(config.requestTimeoutMs) || config.requestTimeoutMs < 100 || config.requestTimeoutMs > 120_000) throw new Error('--request-timeout-ms debe estar entre 100 y 120000.');
  if (config.maxWaitSeconds !== null && (!Number.isInteger(config.maxWaitSeconds) || config.maxWaitSeconds < 1 || config.maxWaitSeconds > 86_400)) {
    throw new Error('--max-wait-seconds debe estar entre 1 y 86400.');
  }
  if (config.eventId !== null && !/^[a-zA-Z0-9._-]{1,64}$/.test(config.eventId)) {
    throw new Error('--event solo puede contener letras, números, punto, guion y guion bajo (máximo 64 caracteres).');
  }
  if (config.output && extname(config.output).toLowerCase() === '.md') {
    throw new Error('--out debe apuntar a un archivo JSON, no a un archivo .md.');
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
  if (interrupted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, milliseconds);
    function finish() {
      clearTimeout(timer);
      interruptionController.signal.removeEventListener('abort', finish);
      resolve();
    }
    interruptionController.signal.addEventListener('abort', finish, { once: true });
  });
}

async function writeArtifact(path, contents) {
  const temporaryPath = `${path}.tmp-${randomUUID()}`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(temporaryPath, contents, 'utf8');
    await rename(temporaryPath, path);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
}

function renderMarkdown(report) {
  const check = (applicable, passed) => !applicable ? 'No aplica' : passed ? 'Correcto' : 'Revisar';
  const cell = (value) => String(value ?? '—').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
  const stateMetric = (state, name) => state?.metrics?.[name] ?? '—';
  const stateRows = [
    ['En espera', (state) => stateMetric(state, 'waiting')],
    ['Ocupación / aforo', (state) => state?.metrics && state?.config ? `${state.metrics.occupied}/${state.config.capacity}` : '—'],
    ['Admitidos con permiso vigente', (state) => stateMetric(state, 'admitted')],
    ['Permisos consumidos', (state) => stateMetric(state, 'entered')],
    ['Caducados', (state) => stateMetric(state, 'expired')],
    ['Cancelados', (state) => stateMetric(state, 'cancelled')],
    ['Rechazos por cola llena', (state) => stateMetric(state, 'rejectedFull')],
    ['Rechazos por cola cerrada', (state) => stateMetric(state, 'rejectedClosed')],
  ].map(([label, value]) => `| ${label} | ${value(report.server.before)} | ${value(report.server.after)} |`).join('\n');
  const phaseRows = Object.entries(report.requests.byPhase).map(([phase, metrics]) =>
    `| ${cell(phase)} | ${metrics.total} | ${metrics.unsuccessful} | ${metrics.non2xx} | ${metrics.timedOut} | ${metrics.p95LatencyMs} |`).join('\n');
  const failureRows = report.failures.map((failure) =>
    `| ${cell(failure.phase)} | ${cell(failure.visitor)} | ${cell(failure.operation)} | ${cell(failure.status)} | ${cell((failure.responseError ?? failure.error ?? 'Sin detalle').slice(0, 200))} |`).join('\n');
  const entryRows = report.scenario.enterAdmitted
    ? `| Consumo del permiso | ${check(report.checks.admittedTicketEntryCheckApplicable, report.checks.admittedTicketEntryCheckPassed)} |\n`
    : '';
  const retryRows = report.scenario.retryEnter
    ? `| Reintento idempotente de /enter | ${check(report.checks.admittedTicketEntryRetryCheckApplicable, report.checks.admittedTicketEntryRetryCheckPassed)} |\n`
    : '';
  const waitRows = report.scenario.maxWaitSeconds === null
    ? ''
    : `| p95 de espera ≤ ${report.scenario.maxWaitSeconds} s | ${check(report.checks.admissionWaitLimitApplicable, report.checks.admissionWaitLimitPassed)} |\n`;
  return `# Informe de carga\n\n` +
    `Estado: ${report.status === 'partial' ? 'parcial' : 'completo'}\n\n` +
    `Generado: ${report.generatedAt}\n\n` +
    `${report.interruption ? `Interrumpido por ${cell(report.interruption.signal)} durante: ${cell(report.interruption.phase)}\n\n` : ''}` +
    `Actividad: ${cell(report.scenario.eventId ?? 'predeterminada')}\n\n` +
    `Endpoint: <${report.scenario.url}>\n\n` +
    `Escenario: ${report.scenario.virtualUsers} visitantes, concurrencia ${report.scenario.concurrency}, ` +
    `${report.scenario.statusPollsPerUser} sondeos por visitante; duración ${report.scenario.durationSeconds} s.\n\n` +
    `Generador: Node ${report.runner.nodeVersion}, ${report.runner.platform}/${report.runner.architecture}, ` +
    `paralelismo estimado ${report.runner.availableParallelismEstimate}.\n\n` +
    `## Solicitudes\n\n` +
    `| Total | Correctas | Fallidas | Fuera de 2xx | Timeouts | Solicitudes/s |\n|---:|---:|---:|---:|---:|---:|\n` +
    `| ${report.requests.total} | ${report.requests.successful} | ${report.requests.failed} | ${report.requests.non2xx} | ${report.requests.timedOut} | ${report.requests.requestsPerSecond} |\n\n` +
    `Respuestas por límite de actividades en modo memory: ${report.requests.memoryEventLimitResponses}.\n\n` +
    `Latencia (ms): media ${report.requests.latencyMs.average}, p50 ${report.requests.latencyMs.p50}, ` +
    `p95 ${report.requests.latencyMs.p95}, máxima ${report.requests.latencyMs.max}.\n\n` +
    `Admisión observada: ${report.checks.visitorsObservedAsAdmitted} turnos; espera media ${report.admissionWaitMs.average ?? '—'} ms, ` +
    `p50 ${report.admissionWaitMs.p50 ?? '—'} ms y p95 ${report.admissionWaitMs.p95 ?? '—'} ms.\n\n` +
    `## Estado de la actividad\n\n` +
    `| Métrica | Antes | Después |\n|---|---:|---:|\n` +
    `${stateRows}\n\n` +
    `## Solicitudes por fase\n\n` +
    `| Fase | Total | Fallidas | Fuera de 2xx | Timeouts | p95 (ms) |\n|---|---:|---:|---:|---:|---:|\n` +
    `${phaseRows || '| — | 0 | 0 | 0 | 0 | — |'}\n\n` +
    `## Comprobaciones\n\n` +
    `| Comprobación | Resultado |\n|---|---|\n` +
    `| Reintento idempotente de alta | ${check(true, report.checks.idempotencyPassed)} |\n` +
    `| Aforo | ${check(true, report.checks.capacityInvariantPassed)} |\n` +
    `| Límite de espera | ${check(true, report.checks.waitingLimitInvariantPassed)} |\n` +
    `| Ritmo de admisión | ${check(report.checks.admissionRateCheckApplicable, report.checks.observedAdmissionRatePassed && report.checks.observedAdmissionRateSampled)} |\n` +
    `${waitRows}${entryRows}${retryRows}` +
    `| Validación global | ${check(true, report.validation.passed)} |\n\n` +
    `## Fallos${report.failuresTruncated ? ` (se muestran ${report.failures.length} de ${report.requests.failed}; ${report.failuresOmitted} detalles omitidos)` : ''}\n\n` +
    `${failureRows ? `| Fase | Visitante | Operación | HTTP | Detalle |\n|---|---|---|---:|---|\n${failureRows}\n` : 'Sin fallos registrados en la muestra.'}\n`;
}
