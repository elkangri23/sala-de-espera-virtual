const METRIC_DEFINITIONS = [
  ['queue_waiting_tickets', 'gauge', 'Tickets que esperan su admisión.'],
  ['queue_oldest_wait_seconds', 'gauge', 'Tiempo que lleva esperando el ticket más antiguo de la cola.'],
  ['queue_max_waiting_tickets', 'gauge', 'Límite configurado de tickets en espera.'],
  ['queue_join_rejected_full_total', 'counter', 'Solicitudes de turno rechazadas porque la cola alcanzó su máximo.'],
  ['queue_join_rejected_closed_total', 'counter', 'Solicitudes nuevas de turno rechazadas porque la cola está cerrada.'],
  ['queue_waiting_timeout_seconds', 'gauge', 'Tiempo máximo sin actividad para un ticket en espera.'],
  ['queue_admitted_tickets', 'gauge', 'Tickets con un permiso de admisión vigente.'],
  ['queue_entered_tickets_total', 'counter', 'Tickets que han consumido su permiso.'],
  ['queue_expired_tickets_total', 'counter', 'Permisos caducados o turnos de espera cerrados por inactividad.'],
  ['queue_cancelled_tickets_total', 'counter', 'Tickets cancelados antes de la admisión.'],
  ['queue_tickets_created_total', 'counter', 'Tickets creados desde el último reinicio.'],
  ['queue_occupied_places', 'gauge', 'Plazas ocupadas por permisos vigentes o entradas consumidas.'],
  ['queue_capacity', 'gauge', 'Aforo configurado para la actividad.'],
  ['queue_admissions_per_second', 'gauge', 'Límite de admisiones configurado por segundo.'],
  ['queue_permit_ttl_seconds', 'gauge', 'Vigencia configurada para los permisos de admisión.'],
  ['queue_paused', 'gauge', 'Indica si las admisiones están pausadas (1) o activas (0).'],
  ['queue_accepting_new_tickets', 'gauge', 'Indica si se aceptan nuevos tickets (1) o no (0).'],
  ['queue_api_requests_total', 'counter', 'Solicitudes API recibidas desde el último reinicio.'],
  ['queue_api_errors_total', 'counter', 'Respuestas API con error desde el último reinicio.'],
  ['queue_api_average_latency_milliseconds', 'gauge', 'Latencia media de las solicitudes API en milisegundos.'],
];

export function formatPrometheusMetrics(state, eventId) {
  const { config, metrics } = state;
  const values = [
    metrics.waiting,
    metrics.oldestWaitingSeconds,
    config.maxWaitingTickets,
    metrics.rejectedFull,
    metrics.rejectedClosed,
    config.waitingTimeoutSeconds,
    metrics.admitted,
    metrics.entered,
    metrics.expired,
    metrics.cancelled,
    metrics.total,
    metrics.occupied,
    config.capacity,
    config.admissionsPerSecond,
    config.permitTtlSeconds,
    Number(config.paused),
    Number(config.accepting),
    metrics.requests,
    metrics.errors,
    metrics.averageLatencyMs,
  ];
  const labels = `{event="${escapeLabel(eventId)}"}`;

  return METRIC_DEFINITIONS.flatMap(([name, type, help], index) => [
    `# HELP ${name} ${help}`,
    `# TYPE ${name} ${type}`,
    `${name}${labels} ${values[index]}`,
  ]).join('\n') + '\n';
}

function escapeLabel(value) {
  return String(value).replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('"', '\\"');
}
