const fallbackStorage = { local: new Map(), session: new Map() };
const storageUnavailable = { local: false, session: false };
let persistentStorageAvailable = true;
let storageNoticeReady = false;
let lastAnnouncedQueuePosition = null;

function readStoredValue(kind, key) {
  try {
    const storage = kind === 'local' ? window.localStorage : window.sessionStorage;
    const value = storage.getItem(key);
    if (value !== null) {
      fallbackStorage[kind].set(key, value);
      return value;
    }
    if (storageUnavailable[kind]) return fallbackStorage[kind].get(key) ?? null;
    fallbackStorage[kind].delete(key);
    return null;
  } catch {
    storageUnavailable[kind] = true;
    if (kind === 'local') persistentStorageAvailable = false;
    if (storageNoticeReady) renderStorageNotice();
    return fallbackStorage[kind].get(key) ?? null;
  }
}

function writeStoredValue(kind, key, value) {
  fallbackStorage[kind].set(key, value);
  try {
    const storage = kind === 'local' ? window.localStorage : window.sessionStorage;
    storage.setItem(key, value);
  } catch {
    storageUnavailable[kind] = true;
    if (kind === 'local') persistentStorageAvailable = false;
    if (storageNoticeReady) renderStorageNotice();
  }
}

function removeStoredValue(kind, key) {
  fallbackStorage[kind].delete(key);
  try {
    const storage = kind === 'local' ? window.localStorage : window.sessionStorage;
    storage.removeItem(key);
  } catch {
    storageUnavailable[kind] = true;
    if (kind === 'local') persistentStorageAvailable = false;
    if (storageNoticeReady) renderStorageNotice();
  }
}

const eventId = new URLSearchParams(window.location.search).get('event') ?? '';
const activityTitleSuffix = eventId
  ? ` · ${/^[a-zA-Z0-9._-]{1,64}$/.test(eventId) ? eventId : 'actividad no válida'}`
  : '';
const storageScope = eventId ? `:${encodeURIComponent(eventId)}` : '';
const UUID_PATTERN = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const CLIENT_ID_PATTERN = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const SECURE_ID_UNAVAILABLE_MESSAGE = 'No se pudo generar un identificador seguro en este navegador; revisa sus permisos o actualízalo para solicitar un turno.';
function setDocumentTitle(title) {
  document.title = `${title}${activityTitleSuffix}`;
}

const CLIENT_KEY = 'sala-espera-client-id';
const TICKET_KEY = `sala-espera-ticket-id${storageScope}`;
const HISTORY_KEY = `sala-espera-queue-history${storageScope}`;
const clientId = getOrCreateClientId();
let ticketId = readStoredValue('local', TICKET_KEY);
let currentTicket = null;
let currentState = null;
let ticketMutationVersion = 0;
let ticketRefreshSequence = 0;
let stateRefreshSequence = 0;
const NORMAL_POLL_INTERVAL_MS = 3000;
let pollDelayMs = NORMAL_POLL_INTERVAL_MS;
let pollTimer = null;
let pollInFlight = false;
let pollRequested = false;
let joinInFlight = false;
let permitCountdownTimer = null;
const MAX_HISTORY_POINTS = 60;
const queueHistory = loadQueueHistory();

const $ = (selector) => document.querySelector(selector);
const joinButton = $('#join-button');
if (!clientId) joinButton.disabled = true;
const enterButton = $('#enter-button');
const leaveButton = $('#leave-button');
const ticketState = $('#ticket-state');
const appNotice = $('#app-notice');
const activityIdInput = $('#activity-id');
const activityHint = $('#activity-hint');
const defaultActivityHint = activityHint.textContent;
const adminTokenInput = $('[name="adminToken"]');
if (ticketId && !UUID_PATTERN.test(ticketId)) {
  removeStoredValue('local', TICKET_KEY);
  ticketId = null;
  showNotice('El turno guardado no es válido. Puedes solicitar uno nuevo.', 'ticket-missing');
}
adminTokenInput.value = readStoredValue('session', 'sala-espera-admin-token') ?? '';
function renderStorageNotice() {
  const notices = [];
  if (!clientId) {
    notices.push('No se puede solicitar un turno sin generar un identificador seguro; revisa los permisos o actualiza el navegador.');
  }
  if (!persistentStorageAvailable) {
    notices.push('Este navegador bloquea el almacenamiento local; el turno puede perderse al recargar.');
  }
  if (storageUnavailable.session) {
    notices.push('El historial y el token guardados en esta sesión pueden perderse al recargar.');
  }
  $('#privacy-note').textContent = notices.length
    ? notices.join(' ')
    : 'Tu turno se conserva si recargas esta página.';
}
storageNoticeReady = true;
renderStorageNotice();
$('#event-indicator').textContent = `ACTIVIDAD: ${eventId || 'PREDETERMINADA'}`;
setDocumentTitle('Sala de espera virtual');
activityIdInput.value = eventId;

activityIdInput.addEventListener('input', () => {
  activityIdInput.removeAttribute('aria-invalid');
  activityHint.textContent = defaultActivityHint;
});

$('#activity-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const activityId = $('#activity-id').value.trim();
  const destination = new URL(window.location.href);
  if (activityId) destination.searchParams.set('event', activityId);
  else destination.searchParams.delete('event');
  window.location.assign(`${destination.pathname}${destination.search}${destination.hash}`);
});

$('#copy-activity-link').addEventListener('click', async () => {
  const shareUrl = new URL(window.location.pathname, window.location.origin);
  if (eventId) shareUrl.searchParams.set('event', eventId);
  const feedback = $('#activity-share-feedback');
  const fallback = $('#activity-copy-fallback');
  const fallbackInput = $('#activity-copy-url');
  try {
    if (!navigator.clipboard?.writeText) throw new Error('El navegador no permite copiar automáticamente.');
    await navigator.clipboard.writeText(shareUrl.toString());
    fallback.hidden = true;
    feedback.textContent = 'Enlace copiado. Ya puedes compartir esta actividad.';
  } catch {
    fallbackInput.value = shareUrl.toString();
    fallback.hidden = false;
    feedback.textContent = 'No se pudo copiar automáticamente. Seleccionamos el enlace para que lo copies.';
    fallbackInput.focus();
    fallbackInput.select();
  }
  feedback.hidden = false;
});

function showNotice(message, kind) {
  const changed = appNotice.hidden || appNotice.textContent !== message || appNotice.dataset.kind !== kind;
  appNotice.dataset.kind = kind;
  appNotice.hidden = false;
  if (changed) appNotice.textContent = message;
}

function connectionNoticeMessage() {
  return ticketId
    ? 'No se puede conectar con la sala. Tu turno guardado se conservará mientras recuperamos la conexión.'
    : 'No se puede conectar con la sala. Volveremos a intentarlo al recuperar la conexión.';
}

function markConnectionOffline() {
  const message = connectionNoticeMessage();
  setTextIfChanged('#admission-status', 'SIN CONEXIÓN');
  $('.live').dataset.offline = 'true';
  delete $('.live').dataset.connecting;
  showNotice(message, 'connection');
  if (currentTicket) renderWaitEstimate(currentTicket);
  return message;
}

function setTextIfChanged(selector, text) {
  const element = $(selector);
  if (element.textContent !== text) element.textContent = text;
}

function announceTicket(message) {
  const announcement = $('#ticket-announcement');
  announcement.textContent = '';
  requestAnimationFrame(() => { announcement.textContent = message; });
}

function hideNotice(kind) {
  if (kind && appNotice.dataset.kind !== kind) return;
  appNotice.hidden = true;
  appNotice.textContent = '';
  delete appNotice.dataset.kind;
}

function updateJoinControl() {
  const hasActiveTicket = currentTicket && !['expired', 'cancelled'].includes(currentTicket.status);
  const queueClosed = currentState?.config.accepting === false;
  const queueFull = Boolean(currentState && currentState.metrics.waiting >= currentState.config.maxWaitingTickets);
  const activityLimitReached = appNotice.dataset.kind === 'activity-limit';
  joinButton.disabled = joinInFlight || !clientId || (!hasActiveTicket && (queueClosed || queueFull || activityLimitReached));
  if (hasActiveTicket) {
    hideNotice('queue-closed');
    hideNotice('queue-full');
  } else if (queueClosed) {
    showNotice('Esta actividad no acepta turnos nuevos en este momento.', 'queue-closed');
    hideNotice('queue-full');
  } else if (queueFull) {
    hideNotice('queue-closed');
    showNotice('La cola ha alcanzado el máximo de turnos en espera.', 'queue-full');
  } else {
    hideNotice('queue-closed');
    hideNotice('queue-full');
  }
}

function getOrCreateClientId() {
  let id = readStoredValue('local', CLIENT_KEY);
  if (!id || !CLIENT_ID_PATTERN.test(id)) {
    id = createClientId();
    if (!CLIENT_ID_PATTERN.test(id ?? '')) id = null;
    if (id) writeStoredValue('local', CLIENT_KEY, id);
  }
  return id;
}

function createClientId() {
  const browserCrypto = globalThis.crypto;
  try {
    if (typeof browserCrypto?.randomUUID === 'function') return browserCrypto.randomUUID();
    if (typeof browserCrypto?.getRandomValues !== 'function') return null;

    const bytes = new Uint8Array(16);
    browserCrypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  } catch {
    return null;
  }
}

function recordQueueHistory(state) {
  queueHistory.push({
    timestamp: new Date().toISOString(),
    waiting: state.metrics.waiting,
    occupied: state.metrics.occupied,
    capacity: state.config.capacity,
    admitted: state.metrics.admitted,
    entered: state.metrics.entered,
    expired: state.metrics.expired,
    cancelled: state.metrics.cancelled,
    rejectedFull: state.metrics.rejectedFull,
    rejectedClosed: state.metrics.rejectedClosed,
    errors: state.metrics.errors,
    oldestWaitingSeconds: state.metrics.oldestWaitingSeconds,
  });
  if (queueHistory.length > MAX_HISTORY_POINTS) queueHistory.shift();
  writeStoredValue('session', HISTORY_KEY, JSON.stringify(queueHistory));
  renderQueueHistory(state.config.capacity);
}

function loadQueueHistory() {
  const stored = readStoredValue('session', HISTORY_KEY);
  if (!stored) return [];
  try {
    const history = JSON.parse(stored);
    if (!Array.isArray(history)) throw new Error('El historial guardado no es una lista.');
    return history.filter((point) => point &&
      typeof point.timestamp === 'string' && Number.isFinite(Date.parse(point.timestamp)) &&
      Number.isInteger(point.waiting) && point.waiting >= 0 &&
      Number.isInteger(point.occupied) && point.occupied >= 0 &&
      Number.isInteger(point.capacity) && point.capacity > 0)
      .map((point) => {
        const optionalCount = (value) => Number.isInteger(value) && value >= 0 ? value : null;
        return {
          ...point,
          admitted: optionalCount(point.admitted),
          entered: optionalCount(point.entered),
          expired: optionalCount(point.expired),
          cancelled: optionalCount(point.cancelled),
          rejectedFull: optionalCount(point.rejectedFull),
          rejectedClosed: optionalCount(point.rejectedClosed),
          errors: optionalCount(point.errors),
          oldestWaitingSeconds: optionalCount(point.oldestWaitingSeconds),
        };
      })
      .slice(-MAX_HISTORY_POINTS);
  } catch {
    removeStoredValue('session', HISTORY_KEY);
    return [];
  }
}

function renderQueueHistory(capacity = queueHistory.at(-1)?.capacity ?? 0) {
  if (queueHistory.length === 0) {
    $('#download-history').disabled = true;
    $('#clear-history').disabled = true;
    $('#history-count').textContent = '0 muestras';
    $('#history-max-label').textContent = '0';
    $('#history-start-time').textContent = 'Sin datos';
    $('#history-start-time').removeAttribute('datetime');
    $('#history-end-time').textContent = 'Sin datos';
    $('#history-end-time').removeAttribute('datetime');
    $('#history-time-range').setAttribute('aria-label', 'Aún no hay lecturas para mostrar.');
    $('#waiting-history-line').setAttribute('d', '');
    $('#occupied-history-line').setAttribute('d', '');
    $('#entered-history-line').setAttribute('d', '');
    $('#capacity-history-line').setAttribute('d', '');
    $('#waiting-history-point').setAttribute('visibility', 'hidden');
    $('#occupied-history-point').setAttribute('visibility', 'hidden');
    $('#entered-history-point').setAttribute('visibility', 'hidden');
    $('#history-description').textContent = 'Aún no hay lecturas de la cola.';
    $('#history-summary').textContent = 'El gráfico mostrará hasta 60 lecturas durante esta sesión de pestaña.';
    return;
  }
  $('#download-history').disabled = false;
  $('#clear-history').disabled = false;

  const maximum = Math.max(1, ...queueHistory.flatMap((point) => [point.waiting, point.occupied, point.capacity]));
  $('#history-max-label').textContent = String(maximum);
  const sampleTimes = queueHistory.map((point) => Date.parse(point.timestamp));
  const orderedTimes = sampleTimes.every((timestamp, index) => index === 0 || timestamp >= sampleTimes[index - 1]);
  const firstSampleAt = sampleTimes[0];
  const lastSampleAt = sampleTimes.at(-1);
  const timeSpan = lastSampleAt - firstSampleAt;
  const x = (index) => {
    if (queueHistory.length === 1) return 354;
    if (!orderedTimes || timeSpan <= 0) return 6 + (index / (queueHistory.length - 1)) * 348;
    return 6 + ((sampleTimes[index] - firstSampleAt) / timeSpan) * 348;
  };
  const y = (value) => 108 - (Math.max(0, value) / maximum) * 96;
  const historyPath = (field) => {
    let drawing = false;
    return queueHistory.map((point, index) => {
      const value = point[field];
      if (!Number.isInteger(value) || value < 0) {
        drawing = false;
        return '';
      }
      const timeGap = orderedTimes && index > 0 && sampleTimes[index] - sampleTimes[index - 1] > NORMAL_POLL_INTERVAL_MS * 2;
      const move = !drawing || timeGap;
      drawing = true;
      return `${move ? 'M' : 'L'}${x(index)},${y(value)}`;
    }).filter(Boolean).join(' ');
  };
  $('#waiting-history-line').setAttribute('d', historyPath('waiting'));
  $('#occupied-history-line').setAttribute('d', historyPath('occupied'));
  $('#entered-history-line').setAttribute('d', historyPath('entered'));
  $('#capacity-history-line').setAttribute('d', historyPath('capacity'));

  const latest = queueHistory.at(-1);
  const formatSampleTime = (timestamp) => new Date(timestamp).toLocaleString('es-ES', {
    day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const firstSampleTime = formatSampleTime(queueHistory[0].timestamp);
  const lastSampleTime = formatSampleTime(latest.timestamp);
  $('#history-start-time').dateTime = queueHistory[0].timestamp;
  $('#history-start-time').textContent = firstSampleTime;
  $('#history-end-time').dateTime = latest.timestamp;
  $('#history-end-time').textContent = lastSampleTime;
  $('#history-time-range').setAttribute('aria-label', `Lecturas desde ${firstSampleTime} hasta ${lastSampleTime}`);
  for (const [selector, value] of [
    ['#waiting-history-point', latest.waiting],
    ['#occupied-history-point', latest.occupied],
    ['#entered-history-point', latest.entered],
  ]) {
    const point = $(selector);
    if (!Number.isInteger(value) || value < 0) {
      point.setAttribute('visibility', 'hidden');
      continue;
    }
    point.setAttribute('cx', String(x(queueHistory.length - 1)));
    point.setAttribute('cy', String(y(value)));
    point.setAttribute('visibility', 'visible');
  }

  const countLabel = queueHistory.length === 1 ? '1 muestra' : `${queueHistory.length} muestras`;
  $('#history-count').textContent = countLabel;
  const waitingLabel = latest.waiting === 1 ? '1 persona esperando' : `${latest.waiting} personas esperando`;
  const occupiedLabel = latest.occupied === 1 ? '1 plaza ocupada' : `${latest.occupied} plazas ocupadas`;
  const enteredNow = Number.isInteger(latest.entered)
    ? latest.entered === 1 ? '1 entrada consumida' : `${latest.entered} entradas consumidas`
    : 'entradas consumidas sin datos';
  const peakWaiting = Math.max(...queueHistory.map((point) => point.waiting));
  const peakOccupied = Math.max(...queueHistory.map((point) => point.occupied));
  const enteredSamples = queueHistory.map((point) => point.entered).filter(Number.isInteger);
  const peakEntered = enteredSamples.length ? Math.max(...enteredSamples) : null;
  const peakWaitingLabel = peakWaiting === 1 ? '1 persona esperando' : `${peakWaiting} personas esperando`;
  const peakOccupiedLabel = peakOccupied === 1 ? '1 plaza ocupada' : `${peakOccupied} plazas ocupadas`;
  const peakEnteredLabel = peakEntered === null
    ? 'sin datos de entradas consumidas'
    : peakEntered === 1 ? '1 entrada consumida' : `${peakEntered} entradas consumidas`;
  const waitAgeSamples = queueHistory.map((point) => point.oldestWaitingSeconds).filter(Number.isInteger);
  const oldestWaitPeak = waitAgeSamples.length ? formatWaitAge(Math.max(...waitAgeSamples)) : 'sin datos';
  const summary = `Historial de ${countLabel}. Ahora hay ${waitingLabel}, ${occupiedLabel} y ${enteredNow}, con un aforo de ${capacity}. ` +
    `En esta sesión hubo un máximo de ${peakWaitingLabel}, ${peakOccupiedLabel} y ${peakEnteredLabel}; ` +
    `la espera más antigua llegó a ${oldestWaitPeak}.`;
  $('#history-description').textContent = `${summary} La línea verde representa las personas esperando; ` +
    `la amarilla, las plazas ocupadas; la morada, las entradas consumidas; y la línea azul discontinua, el aforo. ` +
    'La distancia horizontal representa el tiempo transcurrido entre lecturas.';
  $('#history-summary').textContent = `${summary} La distancia horizontal representa el tiempo transcurrido entre lecturas.`;
}

function clearQueueHistory() {
  queueHistory.length = 0;
  removeStoredValue('session', HISTORY_KEY);
  renderQueueHistory();
}

renderQueueHistory();

$('#clear-history').addEventListener('click', clearQueueHistory);

function csvCell(value) {
  let text = String(value);
  if (/^[\u0000-\u0020]*[=+@-]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

$('#download-history').addEventListener('click', () => {
  if (queueHistory.length === 0) return;
  const rows = [
    ['fecha_utc', 'actividad', 'esperando', 'plazas_ocupadas', 'aforo', 'admitidos_con_permiso', 'entradas_consumidas', 'caducados', 'cancelados', 'rechazos_cola_llena', 'rechazos_cola_cerrada', 'errores', 'espera_mas_antigua_segundos'],
    ...queueHistory.map(({ timestamp, waiting, occupied, capacity, admitted, entered, expired, cancelled, rejectedFull, rejectedClosed, errors, oldestWaitingSeconds }) => [
      timestamp,
      eventId || 'predeterminada',
      waiting,
      occupied,
      capacity,
      admitted ?? '',
      entered ?? '',
      expired ?? '',
      cancelled ?? '',
      rejectedFull ?? '',
      rejectedClosed ?? '',
      errors ?? '',
      oldestWaitingSeconds ?? '',
    ]),
  ];
  const csv = `\uFEFF${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
  const blobUrl = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  const activitySlug = (eventId || 'predeterminada').replace(/[^A-Za-z0-9._-]/g, '_');
  link.href = blobUrl;
  link.download = `sala-espera-${activitySlug}-historial.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
});

async function request(path, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const url = new URL(path, window.location.origin);
    if (eventId) url.searchParams.set('event', eventId);
    const { headers: extraHeaders, ...fetchOptions } = options;
    const headers = new Headers(extraHeaders);
    if (fetchOptions.body !== undefined && !headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
    const response = await fetch(`${url.pathname}${url.search}`, {
      ...fetchOptions,
      headers,
      signal: controller.signal,
    });
    const responseText = await response.text();
    let body = null;
    try {
      body = JSON.parse(responseText);
    } catch {
      // Algunos proxies devuelven HTML o texto cuando el servicio falla.
    }
    if (!response.ok) {
      const message = typeof body?.error === 'string' && body.error.trim()
        ? body.error.trim()
        : `El servicio respondió con el código HTTP ${response.status}.`;
      const error = new Error(message);
      error.status = response.status;
      if (typeof body?.code === 'string') error.code = body.code;
      throw error;
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      const error = new Error('El servicio devolvió una respuesta JSON no válida.');
      error.status = response.status;
      throw error;
    }
    return body;
  } catch (error) {
    if (error.name === 'AbortError') {
      const timeoutError = new Error('La solicitud tardó demasiado. No se pudo confirmar su resultado; comprueba el estado antes de repetir una acción.');
      timeoutError.code = 'REQUEST_TIMEOUT';
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function clearCurrentTicket({ announce = true } = {}) {
  const shouldRestoreFocus = ticketState.contains(document.activeElement);
  const hadTicket = Boolean(currentTicket || ticketId);
  ticketMutationVersion += 1;
  ticketRefreshSequence += 1;
  removeStoredValue('local', TICKET_KEY);
  ticketId = null;
  currentTicket = null;
  lastAnnouncedQueuePosition = null;
  setDocumentTitle('Sala de espera virtual');
  ticketState.hidden = true;
  $('#empty-state').hidden = false;
  $('#status-pill').textContent = 'SIN TURNO';
  joinButton.hidden = false;
  enterButton.hidden = true;
  leaveButton.hidden = true;
  $('#wait-estimate').hidden = true;
  renderPermitCountdown(null);
  updateJoinControl();
  if (announce && hadTicket && !shouldRestoreFocus) announceTicket('Tu turno ya no está disponible. Puedes pedir otro.');
  if (shouldRestoreFocus) joinButton.focus();
}

function validateTicket(ticket, expectedId = null) {
  const timestampOrNull = (value) => value === null || Number.isSafeInteger(value) && value >= 0;
  const timestampPresent = (value) => Number.isSafeInteger(value) && value >= 0;
  const valid = ticket && typeof ticket === 'object' && !Array.isArray(ticket) &&
    typeof ticket.id === 'string' && UUID_PATTERN.test(ticket.id) &&
    (expectedId === null || ticket.id === expectedId) &&
    ['waiting', 'admitted', 'entered', 'expired', 'cancelled'].includes(ticket.status) &&
    (ticket.position === null || Number.isSafeInteger(ticket.position) && ticket.position > 0) &&
    (ticket.status === 'waiting' || ticket.position === null) &&
    Number.isSafeInteger(ticket.joinedAt) && ticket.joinedAt >= 0 &&
    timestampOrNull(ticket.admittedAt) && timestampOrNull(ticket.enteredAt) && timestampOrNull(ticket.permitExpiresAt) &&
    (ticket.status !== 'waiting' || ticket.admittedAt === null && ticket.enteredAt === null && ticket.permitExpiresAt === null) &&
    (ticket.status !== 'admitted' || timestampPresent(ticket.admittedAt) && timestampPresent(ticket.permitExpiresAt) && ticket.enteredAt === null) &&
    (ticket.status !== 'entered' || timestampPresent(ticket.admittedAt) && timestampPresent(ticket.enteredAt));
  if (valid) return;
  const error = new Error('El servicio devolvió datos de turno incompletos o no válidos.');
  error.status = 502;
  throw error;
}

function validateState(state) {
  const nonNegativeInteger = (value) => Number.isSafeInteger(value) && value >= 0;
  const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
  const configFields = ['capacity', 'maxWaitingTickets', 'waitingTimeoutSeconds', 'admissionsPerSecond', 'permitTtlSeconds'];
  const metricFields = ['waiting', 'oldestWaitingSeconds', 'rejectedFull', 'rejectedClosed', 'admitted', 'entered',
    'expired', 'cancelled', 'total', 'occupied', 'requests', 'errors', 'averageLatencyMs'];
  const valid = state && typeof state === 'object' && !Array.isArray(state) &&
    ['memory', 'redis', 'cloudflare-durable-objects'].includes(state.storage) &&
    state.config && typeof state.config === 'object' &&
    configFields.every((field) => positiveInteger(state.config[field])) &&
    typeof state.config.paused === 'boolean' && typeof state.config.accepting === 'boolean' &&
    state.metrics && typeof state.metrics === 'object' && metricFields.every((field) => nonNegativeInteger(state.metrics[field])) &&
    Array.isArray(state.queue) && state.queue.length <= 20 &&
    state.queue.every((ticket, index) => ticket && ticket.position === index + 1 && nonNegativeInteger(ticket.joinedAt));
  if (valid) return;
  const error = new Error('El servicio devolvió datos de sala incompletos o no válidos.');
  error.invalidResponse = true;
  throw error;
}

async function joinQueue() {
  if (!clientId) {
    showNotice(SECURE_ID_UNAVAILABLE_MESSAGE, 'secure-random-unavailable');
    return;
  }
  const join = () => request('/api/join', { method: 'POST', body: JSON.stringify({ clientId }) });
  try {
    setTicket(await join());
  } catch (error) {
    // clientId hace idempotente el alta, así que repetirla no duplica el turno.
    if (Number.isInteger(error.status) && error.status < 500) throw error;
    setTicket(await join());
  }
}

function setTicket(ticket, { clearConnectionNotice = true, fromRefresh = false, expectedId = null } = {}) {
  validateTicket(ticket, expectedId);
  const focusedTicketAction = [enterButton, leaveButton].includes(document.activeElement) ? document.activeElement : null;
  const focusedJoinAction = document.activeElement === joinButton;
  const previousStatus = currentTicket?.status ?? null;
  if (!fromRefresh) ticketMutationVersion += 1;
  if (clearConnectionNotice) hideNotice('connection');
  hideNotice('ticket-missing');
  hideNotice('ticket-response');
  currentTicket = ticket;
  ticketId = ticket.id;
  setDocumentTitle({
    waiting: Number.isInteger(ticket.position) && ticket.position > 0
      ? `Turno #${ticket.position} | Sala de espera virtual`
      : 'Turno en espera | Sala de espera virtual',
    admitted: '¡Tu turno está listo! | Sala de espera virtual',
    entered: 'Turno utilizado | Sala de espera virtual',
    expired: 'Turno caducado | Sala de espera virtual',
    cancelled: 'Turno cancelado | Sala de espera virtual',
  }[ticket.status] ?? 'Sala de espera virtual');
  renderWaitingTimeoutNote();
  writeStoredValue('local', TICKET_KEY, ticket.id);
  $('#empty-state').hidden = true;
  ticketState.hidden = false;
  ticketState.dataset.status = ticket.status;
  $('#status-pill').textContent = ticket.status.toUpperCase();
  const hasPosition = Number.isInteger(ticket.position) && ticket.position > 0;
  $('#position').textContent = hasPosition ? `#${ticket.position}` : ticket.status === 'waiting' ? '—' : '✓';
  const peopleAhead = hasPosition ? ticket.position - 1 : null;
  const messages = {
    waiting: peopleAhead === null
      ? 'Estamos calculando tu posición. La página se actualizará automáticamente.'
      : peopleAhead === 0
        ? 'Eres la siguiente persona. La página se actualizará automáticamente.'
        : peopleAhead === 1
          ? 'Hay 1 persona delante de ti. La página se actualizará automáticamente.'
        : `Hay ${peopleAhead} personas delante de ti. La página se actualizará automáticamente.`,
    admitted: `¡Ya puedes entrar! Tu permiso caduca a las ${new Date(ticket.permitExpiresAt).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}.`,
    entered: 'Has entrado en la actividad. ¡Que la disfrutes!',
    expired: ticket.permitExpiresAt
      ? 'El permiso de admisión ha caducado. Puedes volver a solicitar un turno.'
      : 'Tu turno ha caducado por inactividad. Puedes solicitar uno nuevo.',
    cancelled: 'Has salido de la fila. Puedes pedir otro turno cuando quieras.',
  };
  setTextIfChanged('#status-message', messages[ticket.status]);
  let announcement = null;
  const canAnnounce = !focusedTicketAction && !focusedJoinAction;
  if (previousStatus !== ticket.status) {
    lastAnnouncedQueuePosition = ticket.status === 'waiting' && hasPosition ? ticket.position : null;
    if (canAnnounce) announcement = messages[ticket.status];
  } else if (ticket.status === 'waiting' && hasPosition) {
    if (lastAnnouncedQueuePosition === null) {
      announcement = messages.waiting;
      lastAnnouncedQueuePosition = ticket.position;
    }
    const positionAdvanced = lastAnnouncedQueuePosition !== null && lastAnnouncedQueuePosition - ticket.position >= 5;
    const reachedFront = ticket.position === 1 && lastAnnouncedQueuePosition !== null && lastAnnouncedQueuePosition > 1;
    if (positionAdvanced || reachedFront) {
      announcement = ticket.position === 1
        ? 'Eres la siguiente persona en la fila.'
        : `Tu turno avanza. Hay ${ticket.position - 1} ${ticket.position === 2 ? 'persona' : 'personas'} delante de ti.`;
      lastAnnouncedQueuePosition = ticket.position;
    } else if (lastAnnouncedQueuePosition === null) {
      lastAnnouncedQueuePosition = ticket.position;
    }
  } else {
    lastAnnouncedQueuePosition = null;
  }
  if (announcement) announceTicket(announcement);
  renderWaitEstimate(ticket);
  renderPermitCountdown(ticket);
  $('#progress-track').hidden = ticket.status !== 'waiting';
  renderQueueProgress(ticket);
  joinButton.hidden = !['expired', 'cancelled'].includes(ticket.status);
  updateJoinControl();
  enterButton.hidden = ticket.status !== 'admitted';
  leaveButton.hidden = ticket.status !== 'waiting';
  if (['expired', 'cancelled'].includes(ticket.status)) {
    removeStoredValue('local', TICKET_KEY);
    ticketId = null;
  }
  if (focusedTicketAction && focusedTicketAction.hidden) {
    if (ticket.status === 'admitted') {
      enterButton.focus();
      announceTicket(messages.admitted);
    } else if (['expired', 'cancelled'].includes(ticket.status)) {
      joinButton.focus();
      announceTicket(messages[ticket.status]);
    } else $('#status-message').focus();
  }
}

function renderWaitingTimeoutNote() {
  const note = $('#waiting-timeout-note');
  const timeoutSeconds = currentState?.config.waitingTimeoutSeconds;
  if (!Number.isInteger(timeoutSeconds) || (currentTicket && currentTicket.status !== 'waiting')) {
    note.hidden = true;
    return;
  }
  const duration = formatDuration(timeoutSeconds);
  note.textContent = currentTicket
    ? `Tu turno caduca tras ${duration} sin actividad. Mantén esta pestaña visible para renovarlo.`
    : `Los turnos en espera caducan tras ${duration} sin actividad. Mantén esta pestaña abierta y visible si solicitas uno.`;
  note.hidden = false;
}

async function refreshTicket({ clearConnectionNotice = true } = {}) {
  if (!ticketId) return true;
  const mutationVersion = ticketMutationVersion;
  const refreshSequence = ++ticketRefreshSequence;
  try {
    const requestedTicketId = ticketId;
    const ticket = await request(`/api/tickets/${encodeURIComponent(requestedTicketId)}`);
    if (mutationVersion !== ticketMutationVersion || refreshSequence !== ticketRefreshSequence) return null;
    validateTicket(ticket, requestedTicketId);
    setTicket(ticket, { clearConnectionNotice, fromRefresh: true });
    return true;
  } catch (error) {
    if (mutationVersion !== ticketMutationVersion || refreshSequence !== ticketRefreshSequence) return null;
    if (error.status === 404) {
      if (clearConnectionNotice) hideNotice('connection');
      clearCurrentTicket({ announce: false });
      showNotice('No encontramos tu turno guardado. Puedes solicitar uno nuevo.', 'ticket-missing');
      return true;
    }
    if (error.status === 400 || error.status === 403) {
      setTextIfChanged('#status-message', error.message);
      showNotice(error.message, 'activity');
      return false;
    }
    if (error.status === 502) {
      setTextIfChanged('#status-message', error.message);
      showNotice(error.message, 'ticket-response');
      return false;
    }
    const message = markConnectionOffline();
    setTextIfChanged('#status-message', message);
    return false;
  }
}

async function refreshState({ clearConnectionNotice = true, knownState = null } = {}) {
  const refreshSequence = ++stateRefreshSequence;
  try {
    const state = knownState ?? await request('/api/state');
    if (refreshSequence !== stateRefreshSequence) return null;
    validateState(state);
    delete $('.live').dataset.connecting;
    currentState = state;
    const updatedAt = new Date();
    $('#last-updated').dateTime = updatedAt.toISOString();
    $('#last-updated').textContent = updatedAt.toLocaleTimeString('es-ES', {
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    renderQueueProgress(currentTicket);
    recordQueueHistory(state);
    if (clearConnectionNotice) {
      hideNotice('connection');
      delete $('.live').dataset.offline;
    }
    hideNotice('activity');
    hideNotice('activity-limit');
    activityIdInput.removeAttribute('aria-invalid');
    activityHint.textContent = defaultActivityHint;
    hideNotice('state-response');
    delete $('.live').dataset.rejected;
    $('#waiting-count').textContent = state.metrics.waiting;
    $('#oldest-wait-count').textContent = state.metrics.waiting === 0 || !Number.isInteger(state.metrics.oldestWaitingSeconds)
      ? '—'
      : formatWaitAge(state.metrics.oldestWaitingSeconds);
    $('#full-rejections-count').textContent = state.metrics.rejectedFull;
    $('#closed-rejections-count').textContent = state.metrics.rejectedClosed;
    $('#admitted-count').textContent = state.metrics.admitted;
    $('#entered-count').textContent = state.metrics.entered;
    $('#expired-count').textContent = state.metrics.expired;
    $('#cancelled-count').textContent = state.metrics.cancelled;
    $('#places-count').textContent = `${state.metrics.occupied}/${state.config.capacity}`;
    $('#errors-count').textContent = state.metrics.errors;
    $('#latency-value').textContent = `${state.metrics.averageLatencyMs} ms`;
    renderWaitingTimeoutNote();
    const architectureNames = {
      memory: 'MEMORIA',
      redis: 'REDIS',
      'cloudflare-durable-objects': 'CLOUDFLARE DO',
    };
    $('#storage-mode').textContent = `ARQUITECTURA: ${architectureNames[state.storage] ?? state.storage.toUpperCase()}`;
    const queueFull = state.metrics.waiting >= state.config.maxWaitingTickets;
    const admissionStatus = !state.config.accepting
      ? 'COLA CERRADA'
      : state.config.paused ? 'ADMISIONES PAUSADAS' : queueFull ? 'COLA LLENA' : 'ADMISIONES ACTIVAS';
    const admissionStatusElement = $('#admission-status');
    if (admissionStatusElement.textContent !== admissionStatus) admissionStatusElement.textContent = admissionStatus;
    $('.live').dataset.paused = String(state.config.paused);
    $('.live').dataset.accepting = String(state.config.accepting);
    $('.live').dataset.full = String(queueFull);
    updateJoinControl();
    if (currentTicket) renderWaitEstimate(currentTicket);
    for (const [name, value] of Object.entries(state.config)) {
      const input = $(`[name="${name}"]`);
      if (input?.type === 'number') {
        const apiMaximum = Number(input.dataset.apiMaximum ?? input.max);
        input.dataset.apiMaximum = String(apiMaximum);
        input.max = String(Math.max(apiMaximum, value));
      }
      if (input && document.activeElement !== input) {
        if (input.type === 'checkbox') input.checked = Boolean(value);
        else input.value = value;
      }
    }
    return true;
  } catch (error) {
    if (refreshSequence !== stateRefreshSequence) return null;
    $('#waiting-count').textContent = '…';
    if (error.invalidResponse) {
      setTextIfChanged('#admission-status', 'RESPUESTA NO VÁLIDA');
      $('.live').dataset.rejected = 'true';
      delete $('.live').dataset.offline;
      delete $('.live').dataset.connecting;
      showNotice(error.message, 'state-response');
    } else if (error.code === 'MEMORY_EVENT_LIMIT') {
      setTextIfChanged('#admission-status', 'LÍMITE DE ACTIVIDADES');
      $('.live').dataset.rejected = 'true';
      delete $('.live').dataset.offline;
      delete $('.live').dataset.connecting;
      showNotice(error.message, 'activity-limit');
    } else if (error.status === 400 || error.status === 403) {
      setTextIfChanged('#admission-status', error.status === 403 ? 'ACTIVIDAD NO PERMITIDA' : 'ID DE ACTIVIDAD NO VÁLIDO');
      $('.live').dataset.rejected = 'true';
      delete $('.live').dataset.offline;
      delete $('.live').dataset.connecting;
      activityIdInput.setAttribute('aria-invalid', 'true');
      activityHint.textContent = error.message;
      showNotice(error.message, 'activity');
    } else {
      markConnectionOffline();
    }
    return false;
  }
}

async function poll() {
  if (pollInFlight || document.hidden) return;
  pollInFlight = true;
  try {
    const [stateAvailable, ticketAvailable] = await Promise.all([
      refreshState({ clearConnectionNotice: false }),
      refreshTicket({ clearConnectionNotice: false }),
    ]);
    if (stateAvailable === true && ticketAvailable === true) {
      hideNotice('connection');
      delete $('.live').dataset.offline;
      pollDelayMs = NORMAL_POLL_INTERVAL_MS;
      if (currentTicket) renderWaitEstimate(currentTicket);
    } else if (stateAvailable === false || ticketAvailable === false) {
      pollDelayMs = Math.min(pollDelayMs * 2, 15_000);
    }
  } catch (error) {
    console.error('No se pudo completar el sondeo de la sala:', error);
    markConnectionOffline();
    pollDelayMs = Math.min(pollDelayMs * 2, 15_000);
  } finally {
    pollInFlight = false;
    if (document.hidden) {
      pollRequested = false;
    } else if (pollRequested) {
      pollRequested = false;
      pollTimer = setTimeout(poll, 0);
    } else {
      pollTimer = setTimeout(poll, jitterPollDelay());
    }
  }
}

function jitterPollDelay() {
  return Math.round(pollDelayMs * (0.9 + Math.random() * 0.2));
}

function requestImmediatePoll() {
  pollDelayMs = NORMAL_POLL_INTERVAL_MS;
  if (document.hidden) return;
  if (pollInFlight) {
    pollRequested = true;
    return;
  }
  clearTimeout(pollTimer);
  pollTimer = null;
  poll();
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    hideAdminToken();
    clearTimeout(pollTimer);
    pollTimer = null;
    return;
  }
  requestImmediatePoll();
});

window.addEventListener('offline', () => {
  markConnectionOffline();
});

window.addEventListener('online', () => {
  requestImmediatePoll();
});

function renderWaitEstimate(ticket) {
  const estimate = $('#wait-estimate');
  if (ticket.status !== 'waiting') {
    estimate.hidden = true;
    return;
  }
  estimate.hidden = false;
  if ($('.live').dataset.offline === 'true') {
    estimate.textContent = 'Sin conexión con la sala; la estimación se actualizará al recuperar la conexión.';
    return;
  }
  if (!currentState) {
    estimate.textContent = 'Calculando una orientación de espera…';
    return;
  }
  const config = currentState.config;
  const metrics = currentState.metrics;
  if (!config || !metrics) {
    estimate.textContent = 'Esperando datos suficientes para estimar la espera…';
    return;
  }
  if (config.paused) {
    estimate.textContent = 'La estimación está en pausa junto con las admisiones.';
    return;
  }
  if (!Number.isInteger(ticket.position) || ticket.position < 1) {
    estimate.textContent = 'Calculando tu posición para estimar la espera…';
    return;
  }
  if (!Number.isInteger(config.capacity) || config.capacity < 1 ||
    !Number.isInteger(metrics.occupied) || metrics.occupied < 0 ||
    !Number.isInteger(config.admissionsPerSecond) || config.admissionsPerSecond < 1) {
    estimate.textContent = 'Esperando datos suficientes para estimar la espera…';
    return;
  }
  const available = Math.max(0, config.capacity - metrics.occupied);
  if (ticket.position > available) {
    estimate.textContent = available > 0
      ? `Quedan ${available} plazas disponibles; tu turno dependerá de que se liberen plazas o aumente el aforo.`
      : 'El aforo está completo; no hay una espera estimable con las plazas actuales.';
    return;
  }
  const seconds = Math.max(1, Math.ceil(ticket.position / config.admissionsPerSecond));
  estimate.textContent = `Estimación orientativa: ${formatDuration(seconds)}. Puede variar con el ritmo de admisión.`;
}

function renderQueueProgress(ticket) {
  const progressBar = $('#progress-bar');
  const waiting = currentState?.metrics.waiting;
  if (ticket?.status !== 'waiting' || !Number.isInteger(ticket.position) || ticket.position < 1 ||
    !Number.isInteger(waiting) || waiting < ticket.position || waiting < 1) {
    progressBar.removeAttribute('value');
    progressBar.removeAttribute('aria-valuetext');
    return;
  }
  progressBar.value = ((waiting - ticket.position + 1) / waiting) * 100;
  progressBar.setAttribute('aria-valuetext', `Posición ${ticket.position} de ${waiting} en la fila.`);
}

function renderPermitCountdown(ticket) {
  const countdown = $('#permit-countdown');
  if (ticket?.status !== 'admitted' || !Number.isFinite(ticket.permitExpiresAt)) {
    countdown.textContent = '';
    countdown.hidden = true;
    delete countdown.dataset.urgent;
    clearInterval(permitCountdownTimer);
    permitCountdownTimer = null;
    return;
  }
  const secondsRemaining = Math.max(0, Math.ceil((ticket.permitExpiresAt - Date.now()) / 1000));
  countdown.dataset.urgent = String(secondsRemaining <= 10);
  countdown.textContent = secondsRemaining > 0
    ? `Caduca en aproximadamente ${secondsRemaining} ${secondsRemaining === 1 ? 'segundo' : 'segundos'}.`
    : 'Vencimiento inminente; el estado se actualizará automáticamente.';
  countdown.hidden = false;
  if (secondsRemaining === 0) {
    clearInterval(permitCountdownTimer);
    permitCountdownTimer = null;
  } else if (permitCountdownTimer === null) {
    permitCountdownTimer = setInterval(() => renderPermitCountdown(currentTicket), 1000);
  }
}

function formatDuration(seconds) {
  if (seconds < 60) return `unos ${seconds} s`;
  if (seconds >= 3600) {
    const hours = Math.floor(seconds / 3600);
    const remainingMinutes = Math.floor((seconds % 3600) / 60);
    return remainingMinutes ? `unos ${hours} h y ${remainingMinutes} min` : `unos ${hours} h`;
  }
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return remainingSeconds ? `unos ${minutes} min y ${remainingSeconds} s` : `unos ${minutes} min`;
}

function formatWaitAge(seconds) {
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (seconds < 3600) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes ? `${hours} h ${remainingMinutes} min` : `${hours} h`;
}

joinButton.addEventListener('click', async () => {
  if (joinInFlight) return;
  const shouldRestoreFocus = document.activeElement === joinButton;
  joinInFlight = true;
  joinButton.disabled = true;
  try {
    await joinQueue();
    if (shouldRestoreFocus) $('#status-message').focus();
    hideNotice();
    requestImmediatePoll();
  } catch (error) {
    if (error.code === 'MEMORY_EVENT_LIMIT') {
      showNotice(error.message, 'activity-limit');
    } else if (error.code === 'REQUEST_TIMEOUT') {
      showNotice('No pudimos confirmar si se creó el turno. Solicítalo de nuevo en esta pestaña para recuperarlo sin duplicarlo.', 'entry');
    } else if (error.status === 409 || error.status === 429) {
      showNotice(error.message, error.status === 429 ? 'queue-full' : 'queue-closed');
      await refreshState();
    } else {
      showNotice(error.message, 'entry');
    }
  } finally {
    joinInFlight = false;
    updateJoinControl();
  }
});

enterButton.addEventListener('click', async () => {
  const shouldRestoreFocus = document.activeElement === enterButton;
  const expectedTicketId = ticketId;
  enterButton.disabled = true;
  try {
    const ticket = await request(`/api/tickets/${encodeURIComponent(expectedTicketId)}/enter`, { method: 'POST', body: '{}' });
    setTicket(ticket, { expectedId: expectedTicketId });
    if (shouldRestoreFocus) $('#status-message').focus();
    requestImmediatePoll();
  } catch (error) {
    setTextIfChanged('#status-message', error.message);
    announceTicket(error.message);
    if (await refreshTicket() === true) requestImmediatePoll();
  } finally {
    enterButton.disabled = false;
  }
});

leaveButton.addEventListener('click', async () => {
  const shouldRestoreFocus = document.activeElement === leaveButton;
  const expectedTicketId = ticketId;
  leaveButton.disabled = true;
  try {
    const ticket = await request(`/api/tickets/${encodeURIComponent(expectedTicketId)}`, { method: 'DELETE' });
    setTicket(ticket, { expectedId: expectedTicketId });
    if (shouldRestoreFocus) joinButton.focus();
    requestImmediatePoll();
  } catch (error) {
    setTextIfChanged('#status-message', error.message);
    announceTicket(error.message);
    if (await refreshTicket() === true) requestImmediatePoll();
  } finally {
    leaveButton.disabled = false;
  }
});

const settingsForm = $('#settings-form');
const settingsFeedback = $('#settings-feedback');
const settingsDisclosure = $('.settings');
const settingsSubmitButton = settingsForm.querySelector('button[type="submit"]');
const resetActivityButton = $('#reset-activity');
const toggleAdminTokenButton = $('#toggle-admin-token');
const clearAdminTokenButton = $('#clear-admin-token');
const settingsControls = [...settingsForm.querySelectorAll('input, button')];

function setSettingsBusy(busy) {
  settingsForm.setAttribute('aria-busy', String(busy));
  for (const control of settingsControls) control.disabled = busy;
}

function showSettingsFeedback(message, kind) {
  settingsFeedback.textContent = message;
  settingsFeedback.dataset.kind = kind;
  settingsFeedback.hidden = false;
}

function rejectAdminToken() {
  removeStoredValue('session', 'sala-espera-admin-token');
  adminTokenInput.value = '';
  adminTokenInput.setAttribute('aria-invalid', 'true');
  adminTokenInput.setAttribute('aria-describedby', 'settings-feedback');
}

function clearAdminTokenError() {
  adminTokenInput.removeAttribute('aria-invalid');
  adminTokenInput.removeAttribute('aria-describedby');
}

function focusAdminToken() {
  settingsDisclosure.open = true;
  adminTokenInput.focus();
}

clearAdminTokenButton.addEventListener('click', () => {
  if (settingsSubmitButton.disabled || resetActivityButton.disabled) return;
  adminTokenInput.value = '';
  clearAdminTokenError();
  removeStoredValue('session', 'sala-espera-admin-token');
  showSettingsFeedback('Se olvidó el token guardado en esta pestaña.', 'success');
});

toggleAdminTokenButton.addEventListener('click', () => {
  const showToken = adminTokenInput.type === 'password';
  adminTokenInput.type = showToken ? 'text' : 'password';
  toggleAdminTokenButton.textContent = showToken ? 'Ocultar token' : 'Mostrar token';
});

function hideAdminToken() {
  if (adminTokenInput.type !== 'text') return;
  adminTokenInput.type = 'password';
  toggleAdminTokenButton.textContent = 'Mostrar token';
}

window.addEventListener('pagehide', hideAdminToken);

settingsDisclosure.addEventListener('toggle', () => {
  if (!settingsDisclosure.open) hideAdminToken();
});

settingsForm.addEventListener('input', (event) => {
  settingsFeedback.hidden = true;
  settingsFeedback.textContent = '';
  delete settingsFeedback.dataset.kind;
  if (event.target === adminTokenInput) clearAdminTokenError();
});

resetActivityButton.addEventListener('click', async () => {
  if (resetActivityButton.disabled || settingsSubmitButton.disabled) return;
  const activityName = eventId ? `la actividad «${eventId}»` : 'la actividad predeterminada';
  if (!window.confirm(`Se eliminarán los turnos y las métricas de ${activityName}. La configuración se conservará. Esta acción no se puede deshacer. ¿Continuar?`)) return;

  const adminToken = adminTokenInput.value.trim();
  if (adminToken) writeStoredValue('session', 'sala-espera-admin-token', adminToken);
  else removeStoredValue('session', 'sala-espera-admin-token');
  setSettingsBusy(true);
  resetActivityButton.textContent = 'Reiniciando…';
  showSettingsFeedback('Reiniciando la actividad…', 'success');
  let focusTokenAfterFailure = false;
  try {
    const resetState = await request('/api/reset', {
      method: 'POST',
      headers: adminToken ? { authorization: `Bearer ${adminToken}` } : {},
    });
    clearQueueHistory();
    clearCurrentTicket();
    const stateAvailable = await refreshState({ knownState: resetState });
    showSettingsFeedback(
      stateAvailable
        ? 'Actividad reiniciada. Se conservó su configuración.'
        : 'Actividad reiniciada, pero la vista no pudo sincronizarse por completo. Se volverá a actualizar automáticamente.',
      stateAvailable ? 'success' : 'error',
    );
  } catch (error) {
    showSettingsFeedback(`No se pudo reiniciar: ${error.message}`, 'error');
    focusTokenAfterFailure = error.status === 401;
    if (focusTokenAfterFailure) rejectAdminToken();
  } finally {
    setSettingsBusy(false);
    resetActivityButton.textContent = 'Reiniciar esta actividad';
    hideAdminToken();
    if (focusTokenAfterFailure) focusAdminToken();
  }
});

settingsForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (settingsSubmitButton.disabled || resetActivityButton.disabled) return;
  const formData = new FormData(event.currentTarget);
  const values = {
    capacity: Number(formData.get('capacity')),
    maxWaitingTickets: Number(formData.get('maxWaitingTickets')),
    waitingTimeoutSeconds: Number(formData.get('waitingTimeoutSeconds')),
    admissionsPerSecond: Number(formData.get('admissionsPerSecond')),
    permitTtlSeconds: Number(formData.get('permitTtlSeconds')),
    accepting: formData.get('accepting') === 'on',
    paused: formData.get('paused') === 'on',
  };
  const changedValues = currentState
    ? Object.fromEntries(Object.entries(values).filter(([key, value]) => value !== currentState.config[key]))
    : values;
  if (Object.keys(changedValues).length === 0) {
    showSettingsFeedback('No hay cambios en la configuración.', 'success');
    return;
  }
  const adminToken = String(formData.get('adminToken') ?? '').trim();
  if (adminToken) writeStoredValue('session', 'sala-espera-admin-token', adminToken);
  else removeStoredValue('session', 'sala-espera-admin-token');
  setSettingsBusy(true);
  settingsSubmitButton.textContent = 'Guardando…';
  showSettingsFeedback('Guardando la configuración…', 'success');
  let focusTokenAfterFailure = false;
  try {
    const updatedState = await request('/api/settings', {
      method: 'PATCH',
      headers: adminToken ? { authorization: `Bearer ${adminToken}` } : {},
      body: JSON.stringify(changedValues),
    });
    const stateAvailable = await refreshState({ knownState: updatedState });
    showSettingsFeedback(
      stateAvailable
        ? 'Configuración guardada.'
        : 'Configuración guardada, pero el panel no se pudo sincronizar. Se volverá a actualizar automáticamente.',
      stateAvailable ? 'success' : 'error',
    );
  } catch (error) {
    const stateAvailable = error.status === 409 ? await refreshState() : null;
    const syncNote = error.status === 409
      ? stateAvailable === true
        ? ' Se muestran los límites vigentes.'
        : ' No se pudo volver a cargar la configuración vigente.'
      : '';
    showSettingsFeedback(`No se pudo guardar: ${error.message}${syncNote}`, 'error');
    focusTokenAfterFailure = error.status === 401;
    if (focusTokenAfterFailure) rejectAdminToken();
  } finally {
    setSettingsBusy(false);
    settingsSubmitButton.textContent = 'Guardar límites';
    hideAdminToken();
    if (focusTokenAfterFailure) focusAdminToken();
  }
});

if (ticketId) {
  $('#status-pill').textContent = 'RECUPERANDO';
  $('#empty-state').hidden = true;
  ticketState.hidden = false;
}
poll();
