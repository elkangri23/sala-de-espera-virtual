#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { dirname, extname, resolve } from 'node:path';

const options = await parseArgs(process.argv.slice(2));
const comparisonStartedAt = new Date();
const comparisonStartedClock = performance.now();
const eventPrefix = options.eventId ?? `compare-${randomUUID().slice(0, 8)}`;
const runner = {
  nodeVersion: process.version,
  platform: process.platform,
  architecture: process.arch,
  availableParallelismEstimate: availableParallelism(),
};
const scenario = {
  traditionalUrl: options.traditionalUrl,
  edgeUrl: options.edgeUrl,
  virtualUsers: options.users,
  concurrency: options.concurrency,
  statusPollsPerUser: options.polls,
  pauseBetweenPollsMs: options.pauseMs,
  requestTimeoutMs: options.requestTimeoutMs,
  progress: options.progress,
  allowFull: options.allowFull,
  allowClosed: options.allowClosed,
  enterAdmitted: options.enterAdmitted,
  retryEnter: options.retryEnter,
  maxWaitSeconds: options.maxWaitSeconds,
  repetitions: options.repeats,
  eventPrefix,
  order: 'alternado; cada repetición usa un evento aislado',
};
const runs = [];
let activeLoadProcess = null;
let interrupted = false;
let interruptedBy = null;

function handleInterruption(signal) {
  if (interrupted) return;
  interrupted = true;
  interruptedBy = signal;
  activeLoadProcess?.kill('SIGTERM');
}

process.once('SIGINT', () => handleInterruption('SIGINT'));
process.once('SIGTERM', () => handleInterruption('SIGTERM'));

for (let index = 0; index < options.repeats; index += 1) {
  const repetition = index + 1;
  const eventId = `${eventPrefix}-r${repetition}`;
  const order = repetition % 2 === 1 ? ['traditional', 'edge'] : ['edge', 'traditional'];
  const results = {};
  let failedArchitecture = null;
  try {
    if (interrupted) throw new Error(`Comparación interrumpida por ${interruptedBy}.`);
    for (const architecture of order) {
      if (interrupted) throw new Error(`Comparación interrumpida por ${interruptedBy}.`);
      failedArchitecture = architecture;
      console.error(`Repetición ${repetition}/${options.repeats}: ejecutando ${architecture} en ${eventId}…`);
      const url = architecture === 'traditional' ? options.traditionalUrl : options.edgeUrl;
      results[architecture] = await runLoad(url, eventId);
      if (interrupted) {
        if (results[architecture].status !== 'partial') failedArchitecture = null;
        throw new Error(`Comparación interrumpida por ${interruptedBy}.`);
      }
      failedArchitecture = null;
    }
  } catch (error) {
    const partial = {
      schemaVersion: 1,
      status: 'partial',
      ...(interrupted ? { interruption: { signal: interruptedBy } } : {}),
      startedAt: comparisonStartedAt.toISOString(),
      generatedAt: new Date().toISOString(),
      durationSeconds: Math.round((performance.now() - comparisonStartedClock) / 10) / 100,
      runner,
      scenario,
      completedRuns: runs,
      incompleteRun: {
        repetition,
        eventId,
        order,
        completedArchitectures: Object.keys(results).filter((architecture) => results[architecture].status !== 'partial'),
        partialArchitectures: Object.keys(results).filter((architecture) => results[architecture].status === 'partial'),
        failedArchitecture,
        results,
        error: interrupted ? `Comparación interrumpida por ${interruptedBy}.` : error instanceof Error ? error.message : String(error),
      },
    };
    let checkpointMessage = '';
    if (options.output) {
      const outputPath = resolve(options.output);
      const extension = extname(outputPath);
      const partialPath = `${extension ? outputPath.slice(0, -extension.length) : outputPath}.partial-${randomUUID().slice(0, 8)}.json`;
      const partialMarkdownPath = `${partialPath.slice(0, -extname(partialPath).length)}.md`;
      try {
        await writeArtifact(partialPath, `${JSON.stringify(partial, null, 2)}\n`);
        await writeArtifact(partialMarkdownPath, renderPartialMarkdown(partial));
        checkpointMessage = ` Informes parciales guardados en ${partialPath} y ${partialMarkdownPath}.`;
      } catch (checkpointError) {
        checkpointMessage = ` No se pudo guardar el informe parcial: ${checkpointError.message}`;
      }
    }
    if (interrupted) {
      console.error(`Comparación interrumpida por ${interruptedBy}.${checkpointMessage}`);
      process.exit(interruptedBy === 'SIGTERM' ? 143 : 130);
    }
    throw new Error(`Falló la repetición ${repetition} en ${failedArchitecture}: ${error instanceof Error ? error.message : String(error)}.${checkpointMessage}`, { cause: error });
  }
  runs.push({ repetition, eventId, order, ...results });
}

const traditional = aggregateLoads(runs.map((run) => run.traditional));
const edge = aggregateLoads(runs.map((run) => run.edge));

const report = {
  schemaVersion: 1,
  status: 'complete',
  startedAt: comparisonStartedAt.toISOString(),
  generatedAt: new Date().toISOString(),
  durationSeconds: Math.round((performance.now() - comparisonStartedClock) / 10) / 100,
  runner,
  scenario,
  comparison: {
    requestsPerSecond: difference(traditional.requests.requestsPerSecond, edge.requests.requestsPerSecond),
    averageLatencyMs: difference(traditional.requests.latencyMs.average, edge.requests.latencyMs.average),
    p95LatencyMs: difference(traditional.requests.latencyMs.p95, edge.requests.latencyMs.p95),
    averageAdmissionWaitMs: difference(traditional.admissionWaitMs.average, edge.admissionWaitMs.average),
    p50AdmissionWaitMs: difference(traditional.admissionWaitMs.p50, edge.admissionWaitMs.p50),
    p95AdmissionWaitMs: difference(traditional.admissionWaitMs.p95, edge.admissionWaitMs.p95),
    admissionWaitSamples: { traditional: traditional.admissionWaitMs.sampled, edge: edge.admissionWaitMs.sampled },
    admissionWaitLimitPassed: { traditional: traditional.checks.admissionWaitLimitPassed, edge: edge.checks.admissionWaitLimitPassed },
    failedRequests: { traditional: traditional.requests.failed, edge: edge.requests.failed },
    non2xxResponses: { traditional: traditional.requests.non2xx, edge: edge.requests.non2xx },
    timedOutRequests: { traditional: traditional.requests.timedOut, edge: edge.requests.timedOut },
    queueLimitRejections: { traditional: traditional.requests.rejectedAtQueueLimit, edge: edge.requests.rejectedAtQueueLimit },
    memoryEventLimitResponses: { traditional: traditional.requests.memoryEventLimitResponses, edge: edge.requests.memoryEventLimitResponses },
    closedQueueRejections: { traditional: traditional.requests.rejectedAtQueueClosed, edge: edge.requests.rejectedAtQueueClosed },
    idempotencyPassed: { traditional: traditional.checks.idempotencyPassed, edge: edge.checks.idempotencyPassed },
    capacityInvariantPassed: { traditional: traditional.checks.capacityInvariantPassed, edge: edge.checks.capacityInvariantPassed },
    waitingLimitInvariantPassed: { traditional: traditional.checks.waitingLimitInvariantPassed, edge: edge.checks.waitingLimitInvariantPassed },
    observedAdmissionRateSampled: { traditional: traditional.checks.observedAdmissionRateSampled, edge: edge.checks.observedAdmissionRateSampled },
    observedAdmissionRatePassed: { traditional: traditional.checks.observedAdmissionRatePassed, edge: edge.checks.observedAdmissionRatePassed },
    queueOrderPassed: { traditional: traditional.checks.queueOrderPassed, edge: edge.checks.queueOrderPassed },
    admittedTicketEntriesAttempted: { traditional: traditional.checks.admittedTicketEntriesAttempted, edge: edge.checks.admittedTicketEntriesAttempted },
    admittedTicketEntriesPassed: { traditional: traditional.checks.admittedTicketEntriesPassed, edge: edge.checks.admittedTicketEntriesPassed },
    admittedTicketEntryCheckPassed: { traditional: traditional.checks.admittedTicketEntryCheckPassed, edge: edge.checks.admittedTicketEntryCheckPassed },
    admittedTicketEntryRetriesAttempted: { traditional: traditional.checks.admittedTicketEntryRetriesAttempted, edge: edge.checks.admittedTicketEntryRetriesAttempted },
    admittedTicketEntryRetriesPassed: { traditional: traditional.checks.admittedTicketEntryRetriesPassed, edge: edge.checks.admittedTicketEntryRetriesPassed },
    admittedTicketEntryRetryCheckPassed: { traditional: traditional.checks.admittedTicketEntryRetryCheckPassed, edge: edge.checks.admittedTicketEntryRetryCheckPassed },
  },
  pairedComparison: {
    requestsPerSecond: pairedDifference(runs,
      (run) => run.traditional.requests.requestsPerSecond,
      (run) => run.edge.requests.requestsPerSecond),
    averageLatencyMs: pairedDifference(runs,
      (run) => run.traditional.requests.latencyMs.average,
      (run) => run.edge.requests.latencyMs.average),
    p95LatencyMs: pairedDifference(runs,
      (run) => run.traditional.requests.latencyMs.p95,
      (run) => run.edge.requests.latencyMs.p95),
    averageAdmissionWaitMs: pairedDifference(runs,
      (run) => run.traditional.admissionWaitMs.average,
      (run) => run.edge.admissionWaitMs.average),
    p50AdmissionWaitMs: pairedDifference(runs,
      (run) => run.traditional.admissionWaitMs.p50,
      (run) => run.edge.admissionWaitMs.p50),
    p95AdmissionWaitMs: pairedDifference(runs,
      (run) => run.traditional.admissionWaitMs.p95,
      (run) => run.edge.admissionWaitMs.p95),
  },
  runs,
  traditional,
  edge,
};

const serialized = JSON.stringify(report, null, 2);
if (options.output) {
  const outputPath = resolve(options.output);
  const extension = extname(outputPath);
  const markdownPath = extension ? `${outputPath.slice(0, -extension.length)}.md` : `${outputPath}.md`;
  await writeArtifact(outputPath, `${serialized}\n`);
  await writeArtifact(markdownPath, renderMarkdown(report));
  console.error(`Informes guardados en ${outputPath} y ${markdownPath}`);
}
console.log(serialized);
if (traditional.requests.failed || edge.requests.failed || !checksPassed(traditional) || !checksPassed(edge)) {
  process.exitCode = 1;
}

async function runLoad(url, eventId) {
  const args = [
    'scripts/load.mjs', '--url', url,
    '--event', eventId,
    '--users', String(options.users),
    '--concurrency', String(options.concurrency),
    '--polls', String(options.polls),
    '--pause-ms', String(options.pauseMs),
    '--request-timeout-ms', String(options.requestTimeoutMs),
    ...(options.allowFull ? ['--allow-full'] : []),
    ...(options.allowClosed ? ['--allow-closed'] : []),
    ...(options.enterAdmitted ? ['--enter-admitted'] : []),
    ...(options.retryEnter ? ['--retry-enter'] : []),
    ...(options.progress ? ['--progress'] : []),
    ...(options.maxWaitSeconds === null ? [] : ['--max-wait-seconds', String(options.maxWaitSeconds)]),
  ];
  const result = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    activeLoadProcess = child;
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
      if (options.progress) process.stderr.write(chunk);
    });
    child.once('error', rejectPromise);
    child.once('close', (code) => {
      if (activeLoadProcess === child) activeLoadProcess = null;
      resolvePromise({ code, stdout, stderr });
    });
  });
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    const stdout = result.stdout.trim().slice(0, 1000);
    const stderr = result.stderr.trim().slice(0, 1000);
    const details = [
      stdout ? `stdout: ${stdout}` : '',
      stderr ? `stderr: ${stderr}` : '',
    ].filter(Boolean).join('\n');
    throw new Error(`No se pudo leer el informe para ${url} (código de salida ${result.code ?? 'desconocido'}).${details ? `\n${details}` : ''}`);
  }
  const reportSurvivesInterruption = interrupted && ['complete', 'partial'].includes(report?.status);
  if (result.code !== 0 && report?.validation?.passed !== false && !reportSurvivesInterruption) {
    const stderr = result.stderr.trim().slice(0, 1000);
    throw new Error(`El generador para ${url} terminó con código ${result.code ?? 'desconocido'} aunque el informe no registra una validación fallida.${stderr ? `\nstderr: ${stderr}` : ''}`);
  }
  return report;
}

function aggregateLoads(reports) {
  const sum = (values) => values.reduce((total, value) => total + value, 0);
  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2 * 100) / 100;
  };
  const range = (values) => values.length
    ? { min: Math.min(...values), max: Math.max(...values) }
    : { min: null, max: null };
  const operationNames = new Set(reports.flatMap((report) => Object.keys(report.requests.byOperation)));
  const phaseNames = new Set(reports.flatMap((report) => Object.keys(report.requests.byPhase)));
  const byOperation = Object.fromEntries([...operationNames].map((operation) => {
    const samples = reports.map((report) => report.requests.byOperation[operation]).filter(Boolean);
    return [operation, {
      total: sum(samples.map((sample) => sample.total)),
      successful: sum(samples.map((sample) => sample.successful)),
      timedOut: sum(samples.map((sample) => sample.timedOut)),
      averageLatencyMs: median(samples.map((sample) => sample.averageLatencyMs)),
      p95LatencyMs: median(samples.map((sample) => sample.p95LatencyMs)),
    }];
  }));
  const byPhase = Object.fromEntries([...phaseNames].map((phase) => {
    const samples = reports.map((report) => report.requests.byPhase[phase]).filter(Boolean);
    return [phase, {
      total: sum(samples.map((sample) => sample.total)),
      successful: sum(samples.map((sample) => sample.successful)),
      unsuccessful: sum(samples.map((sample) => sample.unsuccessful)),
      non2xx: sum(samples.map((sample) => sample.non2xx)),
      timedOut: sum(samples.map((sample) => sample.timedOut)),
      averageLatencyMs: median(samples.map((sample) => sample.averageLatencyMs)),
      p95LatencyMs: median(samples.map((sample) => sample.p95LatencyMs)),
    }];
  }));
  const everyCheck = (name) => reports.every((report) => report.checks[name]);
  const rateCheckReports = reports.filter((report) => report.checks.admissionRateCheckApplicable);
  const waitTimeReports = reports.filter((report) => report.admissionWaitMs.sampled > 0);
  return {
    scenario: { repetitions: reports.length, eventIds: reports.map((report) => report.scenario.eventId) },
    requests: {
      total: sum(reports.map((report) => report.requests.total)),
      successful: sum(reports.map((report) => report.requests.successful)),
      failed: sum(reports.map((report) => report.requests.failed)),
      non2xx: sum(reports.map((report) => report.requests.non2xx)),
      timedOut: sum(reports.map((report) => report.requests.timedOut)),
      rejectedAtQueueLimit: sum(reports.map((report) => report.requests.rejectedAtQueueLimit)),
      memoryEventLimitResponses: sum(reports.map((report) => report.requests.memoryEventLimitResponses ?? 0)),
      rejectedAtQueueClosed: sum(reports.map((report) => report.requests.rejectedAtQueueClosed)),
      requestsPerSecond: median(reports.map((report) => report.requests.requestsPerSecond)),
      requestsPerSecondRange: range(reports.map((report) => report.requests.requestsPerSecond)),
      latencyMs: {
        average: median(reports.map((report) => report.requests.latencyMs.average)),
        averageRange: range(reports.map((report) => report.requests.latencyMs.average)),
        p50: median(reports.map((report) => report.requests.latencyMs.p50)),
        p50Range: range(reports.map((report) => report.requests.latencyMs.p50)),
        p95: median(reports.map((report) => report.requests.latencyMs.p95)),
        p95Range: range(reports.map((report) => report.requests.latencyMs.p95)),
        max: Math.max(...reports.map((report) => report.requests.latencyMs.max)),
      },
      byOperation,
      byPhase,
    },
    admissionWaitMs: {
      sampled: sum(reports.map((report) => report.admissionWaitMs.sampled)),
      average: waitTimeReports.length ? median(waitTimeReports.map((report) => report.admissionWaitMs.average)) : null,
      averageRange: range(waitTimeReports.map((report) => report.admissionWaitMs.average)),
      p50: waitTimeReports.length ? median(waitTimeReports.map((report) => report.admissionWaitMs.p50)) : null,
      p50Range: range(waitTimeReports.map((report) => report.admissionWaitMs.p50)),
      p95: waitTimeReports.length ? median(waitTimeReports.map((report) => report.admissionWaitMs.p95)) : null,
      p95Range: range(waitTimeReports.map((report) => report.admissionWaitMs.p95)),
      max: waitTimeReports.length ? Math.max(...waitTimeReports.map((report) => report.admissionWaitMs.max)) : null,
    },
    checks: {
      joinsCreated: sum(reports.map((report) => report.checks.joinsCreated)),
      idempotentRetriesPassed: sum(reports.map((report) => report.checks.idempotentRetriesPassed)),
      joinsRejectedAtQueueClosed: sum(reports.map((report) => report.checks.joinsRejectedAtQueueClosed)),
      idempotencyPassed: everyCheck('idempotencyPassed'),
      capacityInvariantPassed: everyCheck('capacityInvariantPassed'),
      waitingLimitInvariantPassed: everyCheck('waitingLimitInvariantPassed'),
      admissionRateCheckApplicable: rateCheckReports.length > 0,
      observedAdmissionRateSampled: rateCheckReports.length > 0 && rateCheckReports.every((report) => report.checks.observedAdmissionRateSampled),
      observedAdmissionRatePassed: reports.every((report) =>
        !report.checks.admissionRateCheckApplicable || report.checks.observedAdmissionRatePassed),
      admissionWaitLimitApplicable: reports.some((report) => report.checks.admissionWaitLimitApplicable),
      admissionWaitLimitPassed: reports.every((report) =>
        !report.checks.admissionWaitLimitApplicable || report.checks.admissionWaitLimitPassed),
      queueOrderSampled: sum(reports.map((report) => report.checks.queueOrderSampled)),
      queueOrderPassed: everyCheck('queueOrderPassed'),
      visitorsObservedAsAdmitted: sum(reports.map((report) => report.checks.visitorsObservedAsAdmitted)),
      admittedTicketEntriesAttempted: sum(reports.map((report) => report.checks.admittedTicketEntriesAttempted)),
      admittedTicketEntriesPassed: sum(reports.map((report) => report.checks.admittedTicketEntriesPassed)),
      admittedTicketEntryCheckApplicable: reports.some((report) => report.checks.admittedTicketEntryCheckApplicable),
      admittedTicketEntryCheckPassed: reports.every((report) =>
        !report.checks.admittedTicketEntryCheckApplicable || report.checks.admittedTicketEntryCheckPassed),
      admittedTicketEntryRetriesAttempted: sum(reports.map((report) => report.checks.admittedTicketEntryRetriesAttempted)),
      admittedTicketEntryRetriesPassed: sum(reports.map((report) => report.checks.admittedTicketEntryRetriesPassed)),
      admittedTicketEntryRetryCheckApplicable: reports.some((report) => report.checks.admittedTicketEntryRetryCheckApplicable),
      admittedTicketEntryRetryCheckPassed: reports.every((report) =>
        !report.checks.admittedTicketEntryRetryCheckApplicable || report.checks.admittedTicketEntryRetryCheckPassed),
    },
    validation: {
      passed: reports.every((report) => report.validation.passed),
      failedChecks: reports.flatMap((report, index) => report.validation.failedChecks.map((check) => ({
        repetition: index + 1,
        check,
      }))),
    },
    failuresTruncated: reports.some((report) => report.failuresTruncated),
    truncatedFailureRuns: reports.flatMap((report, index) => report.failuresTruncated ? [{
      repetition: index + 1,
      eventId: report.scenario.eventId,
      omitted: report.requests.failed - report.failures.length,
    }] : []),
    serverByRun: reports.map((report) => report.server),
    failures: reports.flatMap((report, index) => report.failures.map((failure) => ({
      repetition: index + 1,
      eventId: report.scenario.eventId,
      ...failure,
    }))),
  };
}

async function parseArgs(args) {
  const config = { traditionalUrl: null, edgeUrl: null, eventId: null, users: 50, concurrency: 10, polls: 3, pauseMs: 1000, requestTimeoutMs: 10_000, repeats: 3, output: null, allowFull: false, allowClosed: false, enterAdmitted: false, retryEnter: false, maxWaitSeconds: null, progress: false };
  const mapping = {
    '--traditional': 'traditionalUrl',
    '--edge': 'edgeUrl',
    '--event': 'eventId',
    '--users': 'users',
    '--concurrency': 'concurrency',
    '--polls': 'polls',
    '--pause-ms': 'pauseMs',
    '--request-timeout-ms': 'requestTimeoutMs',
    '--max-wait-seconds': 'maxWaitSeconds',
    '--repeats': 'repeats',
    '--out': 'output',
  };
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
        'Uso: npm run compare -- --traditional URL --edge URL [opciones]',
        '',
        'Obligatorias:',
        '  --traditional URL          API Node.js + Redis',
        '  --edge URL                 API Worker + Durable Objects',
        '',
        'Opciones:',
        '  --event PREFIJO            Prefijo para actividades aisladas de cada repetición',
        '  --repeats N                Repeticiones, 1–20 (por defecto 3)',
        '  --users N                  Visitantes por repetición, 1–10000 (por defecto 50)',
        '  --concurrency N            Solicitudes simultáneas, 1–500 (por defecto 10)',
        '  --polls N                  Consultas por visitante, 1–100 (por defecto 3)',
        '  --pause-ms N               Pausa entre consultas, 0–60000 ms (por defecto 1000)',
        '  --request-timeout-ms N     Timeout por petición, 100–120000 ms (por defecto 10000)',
        '  --max-wait-seconds N       Falla si p95 de admisión supera 1–86400 s',
        '  --allow-full               Acepta rechazos HTTP 429 por cola llena',
        '  --allow-closed             Acepta rechazos HTTP 409 por cola cerrada',
        '  --enter-admitted           Consume los permisos observados como admitidos',
        '  --retry-enter              Repite cada consumo exitoso y comprueba su idempotencia',
        '  --progress                 Muestra el avance de las ejecuciones en stderr',
        '  --out ARCHIVO.json         Guarda JSON y Markdown con el mismo nombre base',
        '  -h, --help                 Muestra esta ayuda',
      ].join('\n')}\n`, resolve));
      process.exit(0);
    }
    const key = mapping[args[index]];
    if (!key || args[index + 1] === undefined) throw new Error(`Opción desconocida o sin valor: ${args[index]}`);
    const value = args[++index];
    config[key] = ['users', 'concurrency', 'polls', 'pauseMs', 'requestTimeoutMs', 'repeats', 'maxWaitSeconds'].includes(key) ? Number(value) : value;
  }
  if (!config.traditionalUrl || !config.edgeUrl) throw new Error('Indica las dos URL con --traditional y --edge.');
  config.traditionalUrl = validateUrl(config.traditionalUrl);
  config.edgeUrl = validateUrl(config.edgeUrl);
  if (config.traditionalUrl === config.edgeUrl) throw new Error('Las URL tradicional y edge deben ser distintas.');
  if (!Number.isInteger(config.users) || config.users < 1 || config.users > 10_000) throw new Error('--users debe estar entre 1 y 10000.');
  if (!Number.isInteger(config.concurrency) || config.concurrency < 1 || config.concurrency > 500) throw new Error('--concurrency debe estar entre 1 y 500.');
  if (!Number.isInteger(config.polls) || config.polls < 1 || config.polls > 100) throw new Error('--polls debe estar entre 1 y 100.');
  if (!Number.isInteger(config.pauseMs) || config.pauseMs < 0 || config.pauseMs > 60_000) throw new Error('--pause-ms debe estar entre 0 y 60000.');
  if (!Number.isInteger(config.requestTimeoutMs) || config.requestTimeoutMs < 100 || config.requestTimeoutMs > 120_000) throw new Error('--request-timeout-ms debe estar entre 100 y 120000.');
  if (config.maxWaitSeconds !== null && (!Number.isInteger(config.maxWaitSeconds) || config.maxWaitSeconds < 1 || config.maxWaitSeconds > 86_400)) {
    throw new Error('--max-wait-seconds debe estar entre 1 y 86400.');
  }
  if (!Number.isInteger(config.repeats) || config.repeats < 1 || config.repeats > 20) throw new Error('--repeats debe estar entre 1 y 20.');
  if (config.eventId !== null && !/^[a-zA-Z0-9._-]{1,64}$/.test(config.eventId)) {
    throw new Error('--event solo puede contener letras, números, punto, guion y guion bajo (máximo 64 caracteres).');
  }
  if (config.eventId && `${config.eventId}-r${config.repeats}`.length > 64) throw new Error('--event es demasiado largo para los sufijos de las repeticiones.');
  if (config.output && extname(config.output).toLowerCase() === '.md') {
    throw new Error('--out debe apuntar al archivo JSON (por ejemplo, comparison.json); el Markdown se guarda junto a él.');
  }
  return config;
}

function validateUrl(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
    return url.origin;
  } catch {
    throw new Error(`URL no válida: ${value}`);
  }
}

function difference(traditionalValue, edgeValue) {
  return {
    traditional: traditionalValue,
    edge: edgeValue,
    changePercent: traditionalValue !== null && edgeValue !== null && traditionalValue
      ? Math.round(((edgeValue - traditionalValue) / traditionalValue) * 1000) / 10
      : null,
  };
}

function pairedDifference(runs, readTraditional, readEdge) {
  const deltas = runs.flatMap((run) => {
    const traditionalValue = readTraditional(run);
    const edgeValue = readEdge(run);
    return Number.isFinite(traditionalValue) && Number.isFinite(edgeValue)
      ? [Math.round((edgeValue - traditionalValue) * 100) / 100]
      : [];
  }).sort((a, b) => a - b);
  const middle = Math.floor(deltas.length / 2);
  const medianDelta = deltas.length === 0
    ? null
    : deltas.length % 2
      ? deltas[middle]
      : Math.round((deltas[middle - 1] + deltas[middle]) / 2 * 100) / 100;
  return {
    samples: deltas.length,
    medianDelta,
    range: deltas.length ? { min: deltas[0], max: deltas.at(-1) } : { min: null, max: null },
  };
}

function checksPassed(report) {
  return report.validation.passed;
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

function renderPartialMarkdown(report) {
  const cell = (value) => String(value ?? '—').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
  const architectures = ['traditional', 'edge'];
  const architectureName = { traditional: 'Node + Redis', edge: 'Worker + DO' };
  const rows = report.completedRuns.flatMap((run) => architectures
    .filter((architecture) => run[architecture])
    .map((architecture) => ({ repetition: run.repetition, eventId: run.eventId, architecture, result: run[architecture] })));
  rows.push(...architectures
    .filter((architecture) => report.incompleteRun.results[architecture])
    .map((architecture) => ({
      repetition: report.incompleteRun.repetition,
      eventId: report.incompleteRun.eventId,
      architecture,
      result: report.incompleteRun.results[architecture],
    })));
  const resultRows = rows.map(({ repetition, eventId, architecture, result }) =>
    `| ${repetition} | ${cell(eventId)} | ${architectureName[architecture]} | ${result.status === 'partial' ? 'Parcial' : 'Completo'} | ${result.requests.requestsPerSecond} | ${result.requests.latencyMs.p95} | ${result.requests.failed} | ${result.scenario.durationSeconds} |`).join('\n');
  const failedArchitecture = architectureName[report.incompleteRun.failedArchitecture] ?? report.incompleteRun.failedArchitecture ?? '—';
  return `# Comparación parcial de arquitecturas\n\n` +
    `Estado: ${report.status}\n\n` +
    `${report.interruption ? `Señal recibida: ${cell(report.interruption.signal)}\n\n` : ''}` +
    `Inicio: ${report.startedAt}\n\n` +
    `Generado: ${report.generatedAt}\n\n` +
    `Duración total: ${report.durationSeconds} s\n\n` +
    `Prefijo de actividades: ${cell(report.scenario.eventPrefix)}\n\n` +
    `Endpoints: Node + Redis <${cell(report.scenario.traditionalUrl)}>; Worker + DO <${cell(report.scenario.edgeUrl)}>。\n\n` +
    `Escenario: ${report.scenario.virtualUsers} visitantes, concurrencia ${report.scenario.concurrency}, ` +
    `${report.scenario.statusPollsPerUser} sondeos por visitante, ${report.scenario.repetitions} repeticiones; ` +
    `timeout ${report.scenario.requestTimeoutMs} ms, permisos admitidos ${report.scenario.enterAdmitted ? 'sí' : 'no'}, ` +
    `reintento de /enter ${report.scenario.retryEnter ? 'sí' : 'no'}.\n\n` +
    `Generador: Node ${report.runner.nodeVersion}, ${report.runner.platform}/${report.runner.architecture}, ` +
    `paralelismo estimado ${report.runner.availableParallelismEstimate}.\n\n` +
    `Repeticiones completas: ${report.completedRuns.length}\n\n` +
    `Punto de interrupción: repetición ${report.incompleteRun.repetition}, ${cell(failedArchitecture)}.\n\n` +
    `Detalle: ${cell(report.incompleteRun.error)}\n\n` +
    `## Resultados disponibles\n\n` +
    `| Repetición | Actividad | Arquitectura | Estado | Solicitudes/s | p95 (ms) | Fallos | Duración (s) |\n|---:|---|---|---|---:|---:|---:|---:|\n` +
    `${resultRows || '| — | — | — | — | — | — | — | — |'}\n`;
}

function renderMarkdown(report) {
  const row = (label, metric) => `| ${label} | ${metric.traditional ?? '—'} | ${metric.edge ?? '—'} | ${metric.changePercent === null ? '—' : `${metric.changePercent}%`} |`;
  const pairedRow = (label, metric) => `| ${label} | ${metric.samples} | ${metric.medianDelta ?? '—'} | ${formatRange(metric.range)} |`;
  const formatRange = (value) => value?.min === null || !value ? '—' : `${value.min}–${value.max}`;
  const check = (value) => value ? 'Correcto' : 'Revisar';
  const markdownCell = (value) => String(value ?? '—').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
  const rateCheck = (checks) => checks.admissionRateCheckApplicable
    ? check(checks.observedAdmissionRatePassed && checks.observedAdmissionRateSampled)
    : 'No aplica';
  const waitLimitCheck = (checks) => checks.admissionWaitLimitApplicable
    ? check(checks.admissionWaitLimitPassed)
    : 'No aplica';
  const runRows = report.runs.map((run) => {
    const first = run.order[0] === 'traditional' ? 'Node + Redis' : 'Worker + DO';
    return `| ${run.repetition} | ${run.eventId} | ${first} | ${run.traditional.requests.requestsPerSecond} | ${run.edge.requests.requestsPerSecond} | ${run.traditional.requests.latencyMs.p95} | ${run.edge.requests.latencyMs.p95} | ${run.traditional.scenario.durationSeconds}/${run.edge.scenario.durationSeconds} | ${run.traditional.requests.failed + run.edge.requests.failed} | ${run.traditional.requests.timedOut + run.edge.requests.timedOut} |`;
  }).join('\n');
  const phaseNames = [...new Set([
    ...Object.keys(report.traditional.requests.byPhase),
    ...Object.keys(report.edge.requests.byPhase),
  ])].sort();
  const phaseRows = phaseNames.map((phase) => {
    const traditional = report.traditional.requests.byPhase[phase];
    const edge = report.edge.requests.byPhase[phase];
    return `| ${phase} | ${traditional?.total ?? 0} | ${edge?.total ?? 0} | ${traditional?.non2xx ?? 0} | ${edge?.non2xx ?? 0} | ${traditional?.p95LatencyMs ?? '—'} | ${edge?.p95LatencyMs ?? '—'} | ${traditional?.timedOut ?? 0} | ${edge?.timedOut ?? 0} |`;
  }).join('\n');
  const truncatedFailureSummary = [
    ...report.traditional.truncatedFailureRuns.map((run) => `Node + Redis repetición ${run.repetition}: ${run.omitted}`),
    ...report.edge.truncatedFailureRuns.map((run) => `Worker + DO repetición ${run.repetition}: ${run.omitted}`),
  ];
  const failuresByBackend = [
    report.traditional.failures.map((failure) => ({ backend: 'Node + Redis', ...failure })),
    report.edge.failures.map((failure) => ({ backend: 'Worker + DO', ...failure })),
  ];
  const allFailures = failuresByBackend.flat();
  const maxMarkdownFailures = 50;
  const selectedFailures = [];
  for (let index = 0; selectedFailures.length < maxMarkdownFailures; index += 1) {
    let added = false;
    for (const failures of failuresByBackend) {
      if (failures[index] && selectedFailures.length < maxMarkdownFailures) {
        selectedFailures.push(failures[index]);
        added = true;
      }
    }
    if (!added) break;
  }
  const failureRows = selectedFailures.map((failure) => {
    const message = failure.responseError ?? failure.error ?? 'La respuesta no fue satisfactoria.';
    return `| ${markdownCell(failure.backend)} | ${markdownCell(failure.repetition)} | ${markdownCell(failure.eventId)} | ${markdownCell(failure.phase)} | ${markdownCell(failure.visitor)} | ${markdownCell(failure.operation)} | ${markdownCell(failure.status)} | ${markdownCell(message.slice(0, 200))} |`;
  }).join('\n');
  const failureSection = failureRows
    ? `## Fallos observados\n\n` +
      `| Backend | Repetición | Actividad | Fase | Visitante | Operación | HTTP | Detalle |\n|---|---:|---|---|---|---|---:|---|\n` +
      `${failureRows}\n\n` +
      `${allFailures.length > maxMarkdownFailures ? `Se muestran ${maxMarkdownFailures} de ${allFailures.length} fallos; consulta el JSON para el resto.\n\n` : ''}`
    : '';
  return `# Comparación de arquitecturas\n\n` +
    `Estado: ${report.status === 'partial' ? 'parcial' : 'completo'}\n\n` +
    `Inicio: ${report.startedAt}\n\n` +
    `Generado: ${report.generatedAt}\n\n` +
    `Duración total: ${report.durationSeconds} s\n\n` +
    `Generador de carga: Node ${report.runner.nodeVersion}, ${report.runner.platform}/${report.runner.architecture}, ` +
    `estimación de paralelismo ${report.runner.availableParallelismEstimate}.\n\n` +
    `Prefijo de actividades: ${report.scenario.eventPrefix}\n\n` +
    `Endpoints: Node + Redis <${report.scenario.traditionalUrl}>; Worker + DO <${report.scenario.edgeUrl}>.\n\n` +
    `Escenario: ${report.scenario.virtualUsers} visitantes, concurrencia ${report.scenario.concurrency}, ` +
    `${report.scenario.statusPollsPerUser} consultas de estado por visitante, pausa de ${report.scenario.pauseBetweenPollsMs} ms ` +
    `y timeout de ${report.scenario.requestTimeoutMs} ms por petición; ${report.scenario.repetitions} repeticiones con orden alternado. ` +
    `Límite p95 de espera: ${report.scenario.maxWaitSeconds === null ? 'desactivado' : `${report.scenario.maxWaitSeconds} s`}; ` +
    `rechazos de cola llena: ${report.scenario.allowFull ? 'permitidos' : 'no permitidos'}; ` +
    `rechazos de cola cerrada: ${report.scenario.allowClosed ? 'permitidos' : 'no permitidos'}; ` +
    `consumo de permisos admitidos: ${report.scenario.enterAdmitted ? 'activado' : 'desactivado'}; ` +
    `reintento idempotente de /enter: ${report.scenario.retryEnter ? 'activado' : 'desactivado'}. ` +
    `Las cifras resumen son medianas entre repeticiones.\n\n` +
    `| Métrica | Tradicional | Edge | Cambio edge vs. tradicional |\n|---|---:|---:|---:|\n` +
    `${row('Solicitudes por segundo', report.comparison.requestsPerSecond)}\n` +
    `${row('Latencia media (ms)', report.comparison.averageLatencyMs)}\n` +
    `${row('Latencia p95 (ms)', report.comparison.p95LatencyMs)}\n` +
    `${row('Tiempo medio hasta admisión (ms)', report.comparison.averageAdmissionWaitMs)}\n` +
    `${row('Tiempo p50 hasta admisión (ms)', report.comparison.p50AdmissionWaitMs)}\n` +
    `${row('Tiempo p95 hasta admisión (ms)', report.comparison.p95AdmissionWaitMs)}\n` +
    `${report.scenario.maxWaitSeconds === null ? '' : `| p95 de espera dentro del máximo (${report.scenario.maxWaitSeconds} s) | ${waitLimitCheck(report.traditional.checks)} | ${waitLimitCheck(report.edge.checks)} | — |\n`}` +
    `| Turnos con tiempo de admisión medido | ${report.comparison.admissionWaitSamples.traditional} | ${report.comparison.admissionWaitSamples.edge} | — |\n` +
    `| Solicitudes fallidas | ${report.comparison.failedRequests.traditional} | ${report.comparison.failedRequests.edge} | — |\n` +
    `| Respuestas HTTP fuera de 2xx | ${report.comparison.non2xxResponses.traditional} | ${report.comparison.non2xxResponses.edge} | — |\n` +
    `| Solicitudes agotadas por timeout | ${report.comparison.timedOutRequests.traditional} | ${report.comparison.timedOutRequests.edge} | — |\n` +
    `| Rechazos HTTP 429 (${report.scenario.allowFull ? 'permitidos' : 'no permitidos'}) | ${report.comparison.queueLimitRejections.traditional} | ${report.comparison.queueLimitRejections.edge} | — |\n` +
    `| Límite de actividades memory | ${report.comparison.memoryEventLimitResponses.traditional} | ${report.comparison.memoryEventLimitResponses.edge} | — |\n` +
    `| Rechazos HTTP 409 (${report.scenario.allowClosed ? 'permitidos' : 'no permitidos'}) | ${report.comparison.closedQueueRejections.traditional} | ${report.comparison.closedQueueRejections.edge} | — |\n` +
    `| Visitantes admitidos observados (total) | ${report.traditional.checks.visitorsObservedAsAdmitted} | ${report.edge.checks.visitorsObservedAsAdmitted} | — |\n` +
    `${report.scenario.enterAdmitted ? `| Permisos consumidos correctamente | ${report.comparison.admittedTicketEntriesPassed.traditional}/${report.comparison.admittedTicketEntriesAttempted.traditional} | ${report.comparison.admittedTicketEntriesPassed.edge}/${report.comparison.admittedTicketEntriesAttempted.edge} | — |\n` : ''}` +
    `${report.scenario.retryEnter ? `| Reintentos idempotentes de /enter correctos | ${report.comparison.admittedTicketEntryRetriesPassed.traditional}/${report.comparison.admittedTicketEntryRetriesAttempted.traditional} | ${report.comparison.admittedTicketEntryRetriesPassed.edge}/${report.comparison.admittedTicketEntryRetriesAttempted.edge} | — |\n\n` : '\n'}` +
    `## Diferencias por repetición\n\n` +
    `Mediana y rango de las diferencias emparejadas (Edge menos Node + Redis). En solicitudes por segundo, un valor positivo indica más caudal en Edge. En latencias de respuesta y tiempos de espera de admisión, un valor positivo indica que Edge tardó más.\n\n` +
    `| Métrica | Parejas | Mediana de la diferencia | Rango de diferencias |\n|---|---:|---:|---:|\n` +
    `${pairedRow('Solicitudes por segundo', report.pairedComparison.requestsPerSecond)}\n` +
    `${pairedRow('Latencia media (ms)', report.pairedComparison.averageLatencyMs)}\n` +
    `${pairedRow('Latencia p95 (ms)', report.pairedComparison.p95LatencyMs)}\n` +
    `${pairedRow('Tiempo medio hasta admisión (ms)', report.pairedComparison.averageAdmissionWaitMs)}\n` +
    `${pairedRow('Tiempo p50 hasta admisión (ms)', report.pairedComparison.p50AdmissionWaitMs)}\n` +
    `${pairedRow('Tiempo p95 hasta admisión (ms)', report.pairedComparison.p95AdmissionWaitMs)}\n\n` +
    `## Variación entre repeticiones\n\n` +
    `Rangos mínimo–máximo observados entre las ${report.scenario.repetitions} repeticiones.\n\n` +
    `| Métrica | Node + Redis | Worker + DO |\n|---|---:|---:|\n` +
    `| Solicitudes por segundo | ${formatRange(report.traditional.requests.requestsPerSecondRange)} | ${formatRange(report.edge.requests.requestsPerSecondRange)} |\n` +
    `| Latencia media (ms) | ${formatRange(report.traditional.requests.latencyMs.averageRange)} | ${formatRange(report.edge.requests.latencyMs.averageRange)} |\n` +
    `| Latencia p50 (ms) | ${formatRange(report.traditional.requests.latencyMs.p50Range)} | ${formatRange(report.edge.requests.latencyMs.p50Range)} |\n` +
    `| Latencia p95 (ms) | ${formatRange(report.traditional.requests.latencyMs.p95Range)} | ${formatRange(report.edge.requests.latencyMs.p95Range)} |\n` +
    `| Tiempo p50 hasta admisión (ms) | ${formatRange(report.traditional.admissionWaitMs.p50Range)} | ${formatRange(report.edge.admissionWaitMs.p50Range)} |\n` +
    `| Tiempo p95 hasta admisión (ms) | ${formatRange(report.traditional.admissionWaitMs.p95Range)} | ${formatRange(report.edge.admissionWaitMs.p95Range)} |\n\n` +
    `${truncatedFailureSummary.length ? `Nota: la lista de detalles de fallo se limitó; detalles omitidos — ${truncatedFailureSummary.join('; ')}.\n\n` : ''}` +
    `## Solicitudes por fase\n\n` +
    `| Fase | Node req. | Edge req. | Node no 2xx | Edge no 2xx | Node p95 (ms) | Edge p95 (ms) | Node timeouts | Edge timeouts |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|\n` +
    `${phaseRows}\n\n` +
    `## Repeticiones\n\n` +
    `| # | Actividad | Quién empezó | Node + Redis req/s | Worker + DO req/s | Node p95 (ms) | Edge p95 (ms) | Duración Node/Edge (s) | Fallos | Timeouts |\n|---:|---|---|---:|---:|---:|---:|---:|---:|---:|\n` +
    `${runRows}\n\n` +
    failureSection +
    `## Comprobaciones\n\n` +
    `| Invariante | Tradicional | Edge |\n|---|---|---|\n` +
    `| Reintento idempotente | ${check(report.traditional.checks.idempotencyPassed)} | ${check(report.edge.checks.idempotencyPassed)} |\n` +
    `| Aforo | ${check(report.traditional.checks.capacityInvariantPassed)} | ${check(report.edge.checks.capacityInvariantPassed)} |\n` +
    `| Límite de espera | ${check(report.traditional.checks.waitingLimitInvariantPassed)} | ${check(report.edge.checks.waitingLimitInvariantPassed)} |\n` +
    `${report.scenario.maxWaitSeconds === null ? '' : `| p95 de admisión ≤ ${report.scenario.maxWaitSeconds} s | ${waitLimitCheck(report.traditional.checks)} | ${waitLimitCheck(report.edge.checks)} |\n`}` +
    `| Ritmo de admisión observado | ${rateCheck(report.traditional.checks)} | ${rateCheck(report.edge.checks)} |\n` +
    `| Orden de la fila (muestra) | ${check(report.traditional.checks.queueOrderPassed)} | ${check(report.edge.checks.queueOrderPassed)} |\n` +
    `${report.scenario.enterAdmitted ? `| Consumo del permiso de admisión | ${report.traditional.checks.admittedTicketEntryCheckApplicable ? check(report.traditional.checks.admittedTicketEntryCheckPassed) : 'No aplica'} | ${report.edge.checks.admittedTicketEntryCheckApplicable ? check(report.edge.checks.admittedTicketEntryCheckPassed) : 'No aplica'} |\n` : ''}` +
    `${report.scenario.retryEnter ? `| Reintento idempotente de /enter | ${report.traditional.checks.admittedTicketEntryRetryCheckApplicable ? check(report.traditional.checks.admittedTicketEntryRetryCheckPassed) : 'No aplica'} | ${report.edge.checks.admittedTicketEntryRetryCheckApplicable ? check(report.edge.checks.admittedTicketEntryRetryCheckPassed) : 'No aplica'} |\n` : ''}` +
    `| Turnos comprobados en la muestra de orden | ${report.traditional.checks.queueOrderSampled} | ${report.edge.checks.queueOrderSampled} |\n` +
    `| Validación de todas las repeticiones | ${check(report.traditional.validation.passed)} | ${check(report.edge.validation.passed)} |\n\n` +
    `Usa colas vacías o actividades aisladas para comparar admisiones. Los contadores de estado pueden incluir visitantes de ejecuciones anteriores. El ritmo se comprueba con los turnos observados durante los sondeos; una muestra sin admisiones no cuenta como válida.\n`;
}
