const METRIC_DEFINITIONS = [
  ['queue_waiting_tickets', 'gauge', 'Tickets que esperan su admisión.', ({ metrics }) => metrics.waiting],
  ['queue_oldest_wait_seconds', 'gauge', 'Tiempo que lleva esperando el ticket más antiguo de la cola.', ({ metrics }) => metrics.oldestWaitingSeconds],
  ['queue_max_waiting_tickets', 'gauge', 'Límite configurado de tickets en espera.', ({ config }) => config.maxWaitingTickets],
  ['queue_join_rejected_full_total', 'counter', 'Solicitudes de turno rechazadas porque la cola alcanzó su máximo.', ({ metrics }) => metrics.rejectedFull],
  ['queue_join_rejected_closed_total', 'counter', 'Solicitudes nuevas de turno rechazadas porque la cola está cerrada.', ({ metrics }) => metrics.rejectedClosed],
  ['queue_waiting_timeout_seconds', 'gauge', 'Tiempo máximo sin actividad para un ticket en espera.', ({ config }) => config.waitingTimeoutSeconds],
  ['queue_admitted_tickets', 'gauge', 'Tickets con un permiso de admisión vigente.', ({ metrics }) => metrics.admitted],
  ['queue_entered_tickets_total', 'counter', 'Tickets que han consumido su permiso.', ({ metrics }) => metrics.entered],
  ['queue_expired_tickets_total', 'counter', 'Permisos caducados o turnos de espera cerrados por inactividad.', ({ metrics }) => metrics.expired],
  ['queue_cancelled_tickets_total', 'counter', 'Tickets cancelados antes de la admisión.', ({ metrics }) => metrics.cancelled],
  ['queue_tickets_created_total', 'counter', 'Tickets creados desde el último reinicio.', ({ metrics }) => metrics.total],
  ['queue_occupied_places', 'gauge', 'Plazas ocupadas por permisos vigentes o entradas consumidas.', ({ metrics }) => metrics.occupied],
  ['queue_capacity', 'gauge', 'Aforo configurado para la actividad.', ({ config }) => config.capacity],
  ['queue_admissions_per_second', 'gauge', 'Límite de admisiones configurado por segundo.', ({ config }) => config.admissionsPerSecond],
  ['queue_permit_ttl_seconds', 'gauge', 'Vigencia configurada para los permisos de admisión.', ({ config }) => config.permitTtlSeconds],
  ['queue_paused', 'gauge', 'Indica si las admisiones están pausadas (1) o activas (0).', ({ config }) => Number(config.paused)],
  ['queue_accepting_new_tickets', 'gauge', 'Indica si se aceptan nuevos tickets (1) o no (0).', ({ config }) => Number(config.accepting)],
  ['queue_api_requests_total', 'counter', 'Solicitudes API recibidas desde el último reinicio.', ({ metrics }) => metrics.requests],
  ['queue_api_errors_total', 'counter', 'Respuestas API con error desde el último reinicio.', ({ metrics }) => metrics.errors],
  ['queue_api_average_latency_milliseconds', 'gauge', 'Latencia media de las solicitudes API en milisegundos.', ({ metrics }) => metrics.averageLatencyMs],
];

export function formatPrometheusMetrics(state, eventId) {
  const labels = `{event="${escapeLabel(eventId)}"}`;

  return METRIC_DEFINITIONS.flatMap(([name, type, help, valueFor]) => [
    `# HELP ${name} ${help}`,
    `# TYPE ${name} ${type}`,
    `${name}${labels} ${valueFor(state)}`,
  ]).join('\n') + '\n';
}

function escapeLabel(value) {
  return String(value).replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('"', '\\"');
}
