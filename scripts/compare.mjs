#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, extname, resolve } from 'node:path';

const options = parseArgs(process.argv.slice(2));
const eventPrefix = options.eventId ?? `compare-${randomUUID().slice(0, 8)}`;
const runs = [];

for (let index = 0; index < options.repeats; index += 1) {
  const repetition = index + 1;
  const eventId = `${eventPrefix}-r${repetition}`;
  const order = repetition % 2 === 1 ? ['traditional', 'edge'] : ['edge', 'traditional'];
  const results = {};
  for (const architecture of order) {
    console.error(`Repetición ${repetition}/${options.repeats}: ejecutando ${architecture} en ${eventId}…`);
    const url = architecture === 'traditional' ? options.traditionalUrl : options.edgeUrl;
    results[architecture] = await runLoad(url, eventId);
  }
  runs.push({ repetition, eventId, order, ...results });
}

const traditional = aggregateLoads(runs.map((run) => run.traditional));
const edge = aggregateLoads(runs.map((run) => run.edge));

const report = {
  generatedAt: new Date().toISOString(),
  scenario: {
    virtualUsers: options.users,
    concurrency: options.concurrency,
    statusPollsPerUser: options.polls,
    pauseBetweenPollsMs: options.pauseMs,
    allowFull: options.allowFull,
    repetitions: options.repeats,
    eventPrefix,
    order: 'alternado; cada repetición usa un evento aislado',
  },
  comparison: {
    requestsPerSecond: difference(traditional.requests.requestsPerSecond, edge.requests.requestsPerSecond),
    averageLatencyMs: difference(traditional.requests.latencyMs.average, edge.requests.latencyMs.average),
    p95LatencyMs: difference(traditional.requests.latencyMs.p95, edge.requests.latencyMs.p95),
    failedRequests: { traditional: traditional.requests.failed, edge: edge.requests.failed },
    queueLimitRejections: { traditional: traditional.requests.rejectedAtQueueLimit, edge: edge.requests.rejectedAtQueueLimit },
      idempotencyPassed: { traditional: traditional.checks.idempotencyPassed, edge: edge.checks.idempotencyPassed },
      capacityInvariantPassed: { traditional: traditional.checks.capacityInvariantPassed, edge: edge.checks.capacityInvariantPassed },
      waitingLimitInvariantPassed: { traditional: traditional.checks.waitingLimitInvariantPassed, edge: edge.checks.waitingLimitInvariantPassed },
      observedAdmissionRateSampled: { traditional: traditional.checks.observedAdmissionRateSampled, edge: edge.checks.observedAdmissionRateSampled },
      observedAdmissionRatePassed: { traditional: traditional.checks.observedAdmissionRatePassed, edge: edge.checks.observedAdmissionRatePassed },
      queueOrderPassed: { traditional: traditional.checks.queueOrderPassed, edge: edge.checks.queueOrderPassed },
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
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${serialized}\n`, 'utf8');
  await writeFile(markdownPath, renderMarkdown(report), 'utf8');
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
    ...(options.allowFull ? ['--allow-full'] : []),
  ];
  const result = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', rejectPromise);
    child.once('close', (code) => resolvePromise({ code, stdout, stderr }));
  });
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`No se pudo leer el informe para ${url}. ${result.stderr}`);
  }
}

function aggregateLoads(reports) {
  const sum = (values) => values.reduce((total, value) => total + value, 0);
  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2 * 100) / 100;
  };
  const operationNames = new Set(reports.flatMap((report) => Object.keys(report.requests.byOperation)));
  const byOperation = Object.fromEntries([...operationNames].map((operation) => {
    const samples = reports.map((report) => report.requests.byOperation[operation]).filter(Boolean);
    return [operation, {
      total: sum(samples.map((sample) => sample.total)),
      successful: sum(samples.map((sample) => sample.successful)),
      averageLatencyMs: median(samples.map((sample) => sample.averageLatencyMs)),
      p95LatencyMs: median(samples.map((sample) => sample.p95LatencyMs)),
    }];
  }));
  const everyCheck = (name) => reports.every((report) => report.checks[name]);
  const rateCheckReports = reports.filter((report) => report.checks.admissionRateCheckApplicable);
  return {
    scenario: { repetitions: reports.length, eventIds: reports.map((report) => report.scenario.eventId) },
    requests: {
      total: sum(reports.map((report) => report.requests.total)),
      successful: sum(reports.map((report) => report.requests.successful)),
      failed: sum(reports.map((report) => report.requests.failed)),
      rejectedAtQueueLimit: sum(reports.map((report) => report.requests.rejectedAtQueueLimit)),
      requestsPerSecond: median(reports.map((report) => report.requests.requestsPerSecond)),
      latencyMs: {
        average: median(reports.map((report) => report.requests.latencyMs.average)),
        p50: median(reports.map((report) => report.requests.latencyMs.p50)),
        p95: median(reports.map((report) => report.requests.latencyMs.p95)),
        max: Math.max(...reports.map((report) => report.requests.latencyMs.max)),
      },
      byOperation,
    },
    checks: {
      joinsCreated: sum(reports.map((report) => report.checks.joinsCreated)),
      idempotentRetriesPassed: sum(reports.map((report) => report.checks.idempotentRetriesPassed)),
      idempotencyPassed: everyCheck('idempotencyPassed'),
      capacityInvariantPassed: everyCheck('capacityInvariantPassed'),
      waitingLimitInvariantPassed: everyCheck('waitingLimitInvariantPassed'),
      admissionRateCheckApplicable: rateCheckReports.length > 0,
      observedAdmissionRateSampled: rateCheckReports.length > 0 && rateCheckReports.every((report) => report.checks.observedAdmissionRateSampled),
      observedAdmissionRatePassed: reports.every((report) =>
        !report.checks.admissionRateCheckApplicable || report.checks.observedAdmissionRatePassed),
      queueOrderPassed: everyCheck('queueOrderPassed'),
      visitorsObservedAsAdmitted: sum(reports.map((report) => report.checks.visitorsObservedAsAdmitted)),
    },
    serverByRun: reports.map((report) => report.server),
    failures: reports.flatMap((report) => report.failures),
  };
}

function parseArgs(args) {
  const config = { traditionalUrl: null, edgeUrl: null, eventId: null, users: 50, concurrency: 10, polls: 3, pauseMs: 1000, repeats: 3, output: null, allowFull: false };
  const mapping = {
    '--traditional': 'traditionalUrl',
    '--edge': 'edgeUrl',
    '--event': 'eventId',
    '--users': 'users',
    '--concurrency': 'concurrency',
    '--polls': 'polls',
    '--pause-ms': 'pauseMs',
    '--repeats': 'repeats',
    '--out': 'output',
  };
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--allow-full') {
      config.allowFull = true;
      continue;
    }
    if (args[index] === '--help' || args[index] === '-h') {
      console.log('Uso: npm run compare -- --traditional URL --edge URL [--event PREFIJO] [--repeats N] [--users N] [--concurrency N] [--polls N] [--pause-ms N] [--allow-full] [--out archivo.json]');
      process.exit(0);
    }
    const key = mapping[args[index]];
    if (!key || args[index + 1] === undefined) throw new Error(`Opción desconocida o sin valor: ${args[index]}`);
    const value = args[++index];
    config[key] = ['users', 'concurrency', 'polls', 'pauseMs', 'repeats'].includes(key) ? Number(value) : value;
  }
  if (!config.traditionalUrl || !config.edgeUrl) throw new Error('Indica las dos URL con --traditional y --edge.');
  config.traditionalUrl = validateUrl(config.traditionalUrl);
  config.edgeUrl = validateUrl(config.edgeUrl);
  if (config.traditionalUrl === config.edgeUrl) throw new Error('Las URL tradicional y edge deben ser distintas.');
  if (!Number.isInteger(config.users) || config.users < 1 || config.users > 10_000) throw new Error('--users debe estar entre 1 y 10000.');
  if (!Number.isInteger(config.concurrency) || config.concurrency < 1 || config.concurrency > 500) throw new Error('--concurrency debe estar entre 1 y 500.');
  if (!Number.isInteger(config.polls) || config.polls < 1 || config.polls > 100) throw new Error('--polls debe estar entre 1 y 100.');
  if (!Number.isInteger(config.pauseMs) || config.pauseMs < 0 || config.pauseMs > 60_000) throw new Error('--pause-ms debe estar entre 0 y 60000.');
  if (!Number.isInteger(config.repeats) || config.repeats < 1 || config.repeats > 20) throw new Error('--repeats debe estar entre 1 y 20.');
  if (config.eventId !== null && !/^[a-zA-Z0-9._-]{1,64}$/.test(config.eventId)) {
    throw new Error('--event solo puede contener letras, números, punto, guion y guion bajo (máximo 64 caracteres).');
  }
  if (config.eventId && `${config.eventId}-r${config.repeats}`.length > 64) throw new Error('--event es demasiado largo para los sufijos de las repeticiones.');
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
    changePercent: traditionalValue ? Math.round(((edgeValue - traditionalValue) / traditionalValue) * 1000) / 10 : null,
  };
}

function checksPassed(report) {
  return report.checks.idempotencyPassed && report.checks.capacityInvariantPassed &&
    report.checks.waitingLimitInvariantPassed &&
    (!report.checks.admissionRateCheckApplicable ||
      (report.checks.observedAdmissionRateSampled && report.checks.observedAdmissionRatePassed)) &&
    report.checks.queueOrderPassed;
}

function renderMarkdown(report) {
  const row = (label, metric) => `| ${label} | ${metric.traditional} | ${metric.edge} | ${metric.changePercent === null ? '—' : `${metric.changePercent}%`} |`;
  const check = (value) => value ? 'Correcto' : 'Revisar';
  const rateCheck = (checks) => checks.admissionRateCheckApplicable
    ? check(checks.observedAdmissionRatePassed && checks.observedAdmissionRateSampled)
    : 'No aplica';
  const runRows = report.runs.map((run) => {
    const first = run.order[0] === 'traditional' ? 'Node + Redis' : 'Worker + DO';
    return `| ${run.repetition} | ${run.eventId} | ${first} | ${run.traditional.requests.requestsPerSecond} | ${run.edge.requests.requestsPerSecond} | ${run.traditional.requests.latencyMs.p95} | ${run.edge.requests.latencyMs.p95} | ${run.traditional.requests.failed + run.edge.requests.failed} |`;
  }).join('\n');
  return `# Comparación de arquitecturas\n\n` +
    `Generado: ${report.generatedAt}\n\n` +
    `Prefijo de actividades: ${report.scenario.eventPrefix}\n\n` +
    `Escenario: ${report.scenario.virtualUsers} visitantes, concurrencia ${report.scenario.concurrency}, ` +
    `${report.scenario.statusPollsPerUser} consultas de estado por visitante; ${report.scenario.repetitions} repeticiones con orden alternado. Las cifras resumen son medianas entre repeticiones.\n\n` +
    `| Métrica | Tradicional | Edge | Cambio edge vs. tradicional |\n|---|---:|---:|---:|\n` +
    `${row('Solicitudes por segundo', report.comparison.requestsPerSecond)}\n` +
    `${row('Latencia media (ms)', report.comparison.averageLatencyMs)}\n` +
    `${row('Latencia p95 (ms)', report.comparison.p95LatencyMs)}\n` +
    `| Solicitudes fallidas | ${report.comparison.failedRequests.traditional} | ${report.comparison.failedRequests.edge} | — |\n` +
    `| Rechazos esperados por límite | ${report.comparison.queueLimitRejections.traditional} | ${report.comparison.queueLimitRejections.edge} | — |\n` +
    `| Visitantes admitidos observados (total) | ${report.traditional.checks.visitorsObservedAsAdmitted} | ${report.edge.checks.visitorsObservedAsAdmitted} | — |\n\n` +
    `## Repeticiones\n\n` +
    `| # | Actividad | Quién empezó | Node + Redis req/s | Worker + DO req/s | Node p95 (ms) | Edge p95 (ms) | Fallos |\n|---:|---|---|---:|---:|---:|---:|---:|\n` +
    `${runRows}\n\n` +
    `## Comprobaciones\n\n` +
    `| Invariante | Tradicional | Edge |\n|---|---|---|\n` +
    `| Reintento idempotente | ${check(report.traditional.checks.idempotencyPassed)} | ${check(report.edge.checks.idempotencyPassed)} |\n` +
    `| Aforo | ${check(report.traditional.checks.capacityInvariantPassed)} | ${check(report.edge.checks.capacityInvariantPassed)} |\n` +
    `| Límite de espera | ${check(report.traditional.checks.waitingLimitInvariantPassed)} | ${check(report.edge.checks.waitingLimitInvariantPassed)} |\n` +
    `| Ritmo de admisión observado | ${rateCheck(report.traditional.checks)} | ${rateCheck(report.edge.checks)} |\n` +
    `| Orden de la fila | ${check(report.traditional.checks.queueOrderPassed)} | ${check(report.edge.checks.queueOrderPassed)} |\n\n` +
    `Usa colas vacías o actividades aisladas para comparar admisiones. Los contadores de estado pueden incluir visitantes de ejecuciones anteriores. El ritmo se comprueba con los turnos observados durante los sondeos; una muestra sin admisiones no cuenta como válida.\n`;
}
