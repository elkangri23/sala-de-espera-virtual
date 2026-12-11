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
    maxWaitSeconds: options.maxWaitSeconds,
    repetitions: options.repeats,
    eventPrefix,
    order: 'alternado; cada repetición usa un evento aislado',
  },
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
    closedQueueRejections: { traditional: traditional.requests.rejectedAtQueueClosed, edge: edge.requests.rejectedAtQueueClosed },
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
    '--request-timeout-ms', String(options.requestTimeoutMs),
    ...(options.allowFull ? ['--allow-full'] : []),
    ...(options.allowClosed ? ['--allow-closed'] : []),
    ...(options.progress ? ['--progress'] : []),
    ...(options.maxWaitSeconds === null ? [] : ['--max-wait-seconds', String(options.maxWaitSeconds)]),
  ];
  const result = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
      if (options.progress) process.stderr.write(chunk);
    });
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
      rejectedAtQueueClosed: sum(reports.map((report) => report.requests.rejectedAtQueueClosed)),
      requestsPerSecond: median(reports.map((report) => report.requests.requestsPerSecond)),
      latencyMs: {
        average: median(reports.map((report) => report.requests.latencyMs.average)),
        p50: median(reports.map((report) => report.requests.latencyMs.p50)),
        p95: median(reports.map((report) => report.requests.latencyMs.p95)),
        max: Math.max(...reports.map((report) => report.requests.latencyMs.max)),
      },
      byOperation,
      byPhase,
    },
    admissionWaitMs: {
      sampled: sum(reports.map((report) => report.admissionWaitMs.sampled)),
      average: waitTimeReports.length ? median(waitTimeReports.map((report) => report.admissionWaitMs.average)) : null,
      p50: waitTimeReports.length ? median(waitTimeReports.map((report) => report.admissionWaitMs.p50)) : null,
      p95: waitTimeReports.length ? median(waitTimeReports.map((report) => report.admissionWaitMs.p95)) : null,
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

function parseArgs(args) {
  const config = { traditionalUrl: null, edgeUrl: null, eventId: null, users: 50, concurrency: 10, polls: 3, pauseMs: 1000, requestTimeoutMs: 10_000, repeats: 3, output: null, allowFull: false, allowClosed: false, maxWaitSeconds: null, progress: false };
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
    if (args[index] === '--progress') {
      config.progress = true;
      continue;
    }
    if (args[index] === '--help' || args[index] === '-h') {
      console.log('Uso: npm run compare -- --traditional URL --edge URL [--event PREFIJO] [--repeats N] [--users N] [--concurrency N] [--polls N] [--pause-ms N] [--request-timeout-ms N] [--max-wait-seconds N] [--allow-full] [--allow-closed] [--progress] [--out archivo.json]');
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

function checksPassed(report) {
  return report.validation.passed;
}

function renderMarkdown(report) {
  const row = (label, metric) => `| ${label} | ${metric.traditional ?? '—'} | ${metric.edge ?? '—'} | ${metric.changePercent === null ? '—' : `${metric.changePercent}%`} |`;
  const check = (value) => value ? 'Correcto' : 'Revisar';
  const markdownCell = (value) => String(value ?? '—').replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
  const rateCheck = (checks) => checks.admissionRateCheckApplicable
    ? check(checks.observedAdmissionRatePassed && checks.observedAdmissionRateSampled)
    : 'No aplica';
  const waitLimitCheck = (checks) => checks.admissionWaitLimitApplicable
    ? check(checks.admissionWaitLimitPassed)
    : 'No aplica';
  const runRows = report.runs.map((run) => {
    const first = run.order[0] === 'traditional' ? 'Node + Redis' : 'Worker + DO';
    return `| ${run.repetition} | ${run.eventId} | ${first} | ${run.traditional.requests.requestsPerSecond} | ${run.edge.requests.requestsPerSecond} | ${run.traditional.requests.latencyMs.p95} | ${run.edge.requests.latencyMs.p95} | ${run.traditional.requests.failed + run.edge.requests.failed} | ${run.traditional.requests.timedOut + run.edge.requests.timedOut} |`;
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
    `Generado: ${report.generatedAt}\n\n` +
    `Prefijo de actividades: ${report.scenario.eventPrefix}\n\n` +
    `Endpoints: Node + Redis <${report.scenario.traditionalUrl}>; Worker + DO <${report.scenario.edgeUrl}>.\n\n` +
    `Escenario: ${report.scenario.virtualUsers} visitantes, concurrencia ${report.scenario.concurrency}, ` +
    `${report.scenario.statusPollsPerUser} consultas de estado por visitante, pausa de ${report.scenario.pauseBetweenPollsMs} ms ` +
    `y timeout de ${report.scenario.requestTimeoutMs} ms por petición; ${report.scenario.repetitions} repeticiones con orden alternado. ` +
    `Límite p95 de espera: ${report.scenario.maxWaitSeconds === null ? 'desactivado' : `${report.scenario.maxWaitSeconds} s`}; ` +
    `rechazos de cola llena: ${report.scenario.allowFull ? 'permitidos' : 'no permitidos'}; ` +
    `rechazos de cola cerrada: ${report.scenario.allowClosed ? 'permitidos' : 'no permitidos'}. ` +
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
    `| Rechazos HTTP 409 (${report.scenario.allowClosed ? 'permitidos' : 'no permitidos'}) | ${report.comparison.closedQueueRejections.traditional} | ${report.comparison.closedQueueRejections.edge} | — |\n` +
    `| Visitantes admitidos observados (total) | ${report.traditional.checks.visitorsObservedAsAdmitted} | ${report.edge.checks.visitorsObservedAsAdmitted} | — |\n\n` +
    `${truncatedFailureSummary.length ? `Nota: la lista de detalles de fallo se limitó; detalles omitidos — ${truncatedFailureSummary.join('; ')}.\n\n` : ''}` +
    `## Solicitudes por fase\n\n` +
    `| Fase | Node req. | Edge req. | Node no 2xx | Edge no 2xx | Node p95 (ms) | Edge p95 (ms) | Node timeouts | Edge timeouts |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|\n` +
    `${phaseRows}\n\n` +
    `## Repeticiones\n\n` +
    `| # | Actividad | Quién empezó | Node + Redis req/s | Worker + DO req/s | Node p95 (ms) | Edge p95 (ms) | Fallos | Timeouts |\n|---:|---|---|---:|---:|---:|---:|---:|---:|\n` +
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
    `| Turnos comprobados en la muestra de orden | ${report.traditional.checks.queueOrderSampled} | ${report.edge.checks.queueOrderSampled} |\n` +
    `| Validación de todas las repeticiones | ${check(report.traditional.validation.passed)} | ${check(report.edge.validation.passed)} |\n\n` +
    `Usa colas vacías o actividades aisladas para comparar admisiones. Los contadores de estado pueden incluir visitantes de ejecuciones anteriores. El ritmo se comprueba con los turnos observados durante los sondeos; una muestra sin admisiones no cuenta como válida.\n`;
}
