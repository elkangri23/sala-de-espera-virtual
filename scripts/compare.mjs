#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, extname, resolve } from 'node:path';

const options = parseArgs(process.argv.slice(2));
const loadArgs = [
  '--users', String(options.users),
  '--concurrency', String(options.concurrency),
  '--polls', String(options.polls),
  '--pause-ms', String(options.pauseMs),
];

console.error('Ejecutando escenario tradicional…');
const traditional = await runLoad(options.traditionalUrl);
console.error('Ejecutando el mismo escenario en edge…');
const edge = await runLoad(options.edgeUrl);

const report = {
  generatedAt: new Date().toISOString(),
  scenario: {
    virtualUsers: options.users,
    concurrency: options.concurrency,
    statusPollsPerUser: options.polls,
    pauseBetweenPollsMs: options.pauseMs,
    order: ['traditional', 'edge'],
  },
  comparison: {
    requestsPerSecond: difference(traditional.requests.requestsPerSecond, edge.requests.requestsPerSecond),
    averageLatencyMs: difference(traditional.requests.latencyMs.average, edge.requests.latencyMs.average),
    p95LatencyMs: difference(traditional.requests.latencyMs.p95, edge.requests.latencyMs.p95),
    failedRequests: { traditional: traditional.requests.failed, edge: edge.requests.failed },
      idempotencyPassed: { traditional: traditional.checks.idempotencyPassed, edge: edge.checks.idempotencyPassed },
      capacityInvariantPassed: { traditional: traditional.checks.capacityInvariantPassed, edge: edge.checks.capacityInvariantPassed },
      observedAdmissionRateSampled: { traditional: traditional.checks.observedAdmissionRateSampled, edge: edge.checks.observedAdmissionRateSampled },
      observedAdmissionRatePassed: { traditional: traditional.checks.observedAdmissionRatePassed, edge: edge.checks.observedAdmissionRatePassed },
      queueOrderPassed: { traditional: traditional.checks.queueOrderPassed, edge: edge.checks.queueOrderPassed },
  },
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

async function runLoad(url) {
  const args = ['scripts/load.mjs', '--url', url, ...loadArgs];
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

function parseArgs(args) {
  const config = { traditionalUrl: null, edgeUrl: null, users: 50, concurrency: 10, polls: 3, pauseMs: 1000, output: null };
  const mapping = {
    '--traditional': 'traditionalUrl',
    '--edge': 'edgeUrl',
    '--users': 'users',
    '--concurrency': 'concurrency',
    '--polls': 'polls',
    '--pause-ms': 'pauseMs',
    '--out': 'output',
  };
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--help' || args[index] === '-h') {
      console.log('Uso: npm run compare -- --traditional URL --edge URL [--users N] [--concurrency N] [--polls N] [--pause-ms N] [--out archivo.json]');
      process.exit(0);
    }
    const key = mapping[args[index]];
    if (!key || args[index + 1] === undefined) throw new Error(`Opción desconocida o sin valor: ${args[index]}`);
    const value = args[++index];
    config[key] = ['users', 'concurrency', 'polls', 'pauseMs'].includes(key) ? Number(value) : value;
  }
  if (!config.traditionalUrl || !config.edgeUrl) throw new Error('Indica las dos URL con --traditional y --edge.');
  config.traditionalUrl = validateUrl(config.traditionalUrl);
  config.edgeUrl = validateUrl(config.edgeUrl);
  if (config.traditionalUrl === config.edgeUrl) throw new Error('Las URL tradicional y edge deben ser distintas.');
  if (!Number.isInteger(config.users) || config.users < 1 || config.users > 10_000) throw new Error('--users debe estar entre 1 y 10000.');
  if (!Number.isInteger(config.concurrency) || config.concurrency < 1 || config.concurrency > 500) throw new Error('--concurrency debe estar entre 1 y 500.');
  if (!Number.isInteger(config.polls) || config.polls < 1 || config.polls > 100) throw new Error('--polls debe estar entre 1 y 100.');
  if (!Number.isInteger(config.pauseMs) || config.pauseMs < 0 || config.pauseMs > 60_000) throw new Error('--pause-ms debe estar entre 0 y 60000.');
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
    report.checks.observedAdmissionRateSampled && report.checks.observedAdmissionRatePassed &&
    report.checks.queueOrderPassed;
}

function renderMarkdown(report) {
  const row = (label, metric) => `| ${label} | ${metric.traditional} | ${metric.edge} | ${metric.changePercent === null ? '—' : `${metric.changePercent}%`} |`;
  const check = (value) => value ? 'Correcto' : 'Revisar';
  return `# Comparación de arquitecturas\n\n` +
    `Generado: ${report.generatedAt}\n\n` +
    `Escenario: ${report.scenario.virtualUsers} visitantes, concurrencia ${report.scenario.concurrency}, ` +
    `${report.scenario.statusPollsPerUser} consultas de estado por visitante. Se ejecutó primero tradicional y después edge.\n\n` +
    `| Métrica | Tradicional | Edge | Cambio edge vs. tradicional |\n|---|---:|---:|---:|\n` +
    `${row('Solicitudes por segundo', report.comparison.requestsPerSecond)}\n` +
    `${row('Latencia media (ms)', report.comparison.averageLatencyMs)}\n` +
    `${row('Latencia p95 (ms)', report.comparison.p95LatencyMs)}\n` +
    `| Solicitudes fallidas | ${report.comparison.failedRequests.traditional} | ${report.comparison.failedRequests.edge} | — |\n` +
    `| Visitantes observados admitidos | ${report.traditional.checks.visitorsObservedAsAdmitted} | ${report.edge.checks.visitorsObservedAsAdmitted} | — |\n\n` +
    `## Comprobaciones\n\n` +
    `| Invariante | Tradicional | Edge |\n|---|---|---|\n` +
    `| Reintento idempotente | ${check(report.traditional.checks.idempotencyPassed)} | ${check(report.edge.checks.idempotencyPassed)} |\n` +
    `| Aforo | ${check(report.traditional.checks.capacityInvariantPassed)} | ${check(report.edge.checks.capacityInvariantPassed)} |\n` +
    `| Ritmo de admisión observado | ${check(report.traditional.checks.observedAdmissionRatePassed)} | ${check(report.edge.checks.observedAdmissionRatePassed)} |\n` +
    `| Orden de la fila | ${check(report.traditional.checks.queueOrderPassed)} | ${check(report.edge.checks.queueOrderPassed)} |\n\n` +
    `Usa colas vacías o actividades aisladas para comparar admisiones. Los contadores de estado pueden incluir visitantes de ejecuciones anteriores. El ritmo se comprueba con los turnos observados durante los sondeos; una muestra sin admisiones no cuenta como válida.\n`;
}
