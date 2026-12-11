const fallbackStorage = { local: new Map(), session: new Map() };
const storageUnavailable = { local: false, session: false };
let persistentStorageAvailable = true;
let storageNoticeReady = false;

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
const storageScope = eventId ? `:${encodeURIComponent(eventId)}` : '';
const CLIENT_KEY = 'sala-espera-client-id';
const TICKET_KEY = `sala-espera-ticket-id${storageScope}`;
const HISTORY_KEY = `sala-espera-queue-history${storageScope}`;
const clientId = getOrCreateClientId();
let ticketId = readStoredValue('local', TICKET_KEY);
let currentTicket = null;
let currentState = null;
const NORMAL_POLL_INTERVAL_MS = 3000;
let pollDelayMs = NORMAL_POLL_INTERVAL_MS;
let pollTimer = null;
let pollInFlight = false;
let pollRequested = false;
const MAX_HISTORY_POINTS = 60;
const queueHistory = loadQueueHistory();

const $ = (selector) => document.querySelector(selector);
const joinButton = $('#join-button');
const enterButton = $('#enter-button');
const leaveButton = $('#leave-button');
const ticketState = $('#ticket-state');
const appNotice = $('#app-notice');
const adminTokenInput = $('[name="adminToken"]');
adminTokenInput.value = readStoredValue('session', 'sala-espera-admin-token') ?? '';
function renderStorageNotice() {
  const notices = [];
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
$('#activity-id').value = eventId;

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
  try {
    if (!navigator.clipboard?.writeText) throw new Error('El navegador no permite copiar automáticamente.');
    await navigator.clipboard.writeText(shareUrl.toString());
    feedback.textContent = 'Enlace copiado. Ya puedes compartir esta actividad.';
  } catch {
    feedback.textContent = 'No se pudo copiar. Copia la dirección de esta página desde la barra del navegador.';
  }
  feedback.hidden = false;
});

function showNotice(message, kind) {
  const changed = appNotice.hidden || appNotice.textContent !== message || appNotice.dataset.kind !== kind;
  appNotice.dataset.kind = kind;
  appNotice.hidden = false;
  if (changed) appNotice.textContent = message;
}

function setTextIfChanged(selector, text) {
  const element = $(selector);
  if (element.textContent !== text) element.textContent = text;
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
  joinButton.disabled = !hasActiveTicket && (queueClosed || queueFull);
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
  if (!id) {
    id = crypto.randomUUID();
    writeStoredValue('local', CLIENT_KEY, id);
  }
  return id;
}

function recordQueueHistory(state) {
  queueHistory.push({
    timestamp: new Date().toISOString(),
    waiting: state.metrics.waiting,
    occupied: state.metrics.occupied,
    capacity: state.config.capacity,
    admitted: state.metrics.admitted,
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
    $('#waiting-history-line').setAttribute('points', '');
    $('#occupied-history-line').setAttribute('points', '');
    $('#waiting-history-point').setAttribute('visibility', 'hidden');
    $('#occupied-history-point').setAttribute('visibility', 'hidden');
    $('#history-description').textContent = 'Aún no hay lecturas de la cola.';
    $('#history-summary').textContent = 'El gráfico mostrará hasta 60 lecturas durante esta sesión de pestaña.';
    return;
  }
  $('#download-history').disabled = false;
  $('#clear-history').disabled = false;

  const maximum = Math.max(1, ...queueHistory.flatMap((point) => [point.waiting, point.occupied]));
  $('#history-max-label').textContent = String(maximum);
  const x = (index) => 6 + (queueHistory.length === 1 ? 348 : (index / (queueHistory.length - 1)) * 348);
  const y = (value) => 108 - (Math.max(0, value) / maximum) * 96;
  const waitingPoints = queueHistory.map((point, index) => `${x(index)},${y(point.waiting)}`).join(' ');
  const occupiedPoints = queueHistory.map((point, index) => `${x(index)},${y(point.occupied)}`).join(' ');
  $('#waiting-history-line').setAttribute('points', waitingPoints);
  $('#occupied-history-line').setAttribute('points', occupiedPoints);

  const latest = queueHistory.at(-1);
  for (const [selector, value] of [
    ['#waiting-history-point', latest.waiting],
    ['#occupied-history-point', latest.occupied],
  ]) {
    const point = $(selector);
    point.setAttribute('cx', String(x(queueHistory.length - 1)));
    point.setAttribute('cy', String(y(value)));
    point.setAttribute('visibility', 'visible');
  }

  const countLabel = queueHistory.length === 1 ? '1 muestra' : `${queueHistory.length} muestras`;
  $('#history-count').textContent = countLabel;
  const waitingLabel = latest.waiting === 1 ? '1 persona esperando' : `${latest.waiting} personas esperando`;
  const occupiedLabel = latest.occupied === 1 ? '1 plaza ocupada' : `${latest.occupied} plazas ocupadas`;
  const description = `Historial de ${countLabel}. Ahora hay ${waitingLabel} y ${occupiedLabel}, con un aforo de ${capacity}.`;
  $('#history-description').textContent = description;
  $('#history-summary').textContent = description;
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
    ['fecha_utc', 'actividad', 'esperando', 'plazas_ocupadas', 'aforo', 'admitidos_con_permiso', 'caducados', 'cancelados', 'rechazos_cola_llena', 'rechazos_cola_cerrada', 'errores', 'espera_mas_antigua_segundos'],
    ...queueHistory.map(({ timestamp, waiting, occupied, capacity, admitted, expired, cancelled, rejectedFull, rejectedClosed, errors, oldestWaitingSeconds }) => [
      timestamp,
      eventId || 'predeterminada',
      waiting,
      occupied,
      capacity,
      admitted ?? '',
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
    const response = await fetch(`${url.pathname}${url.search}`, {
      ...fetchOptions,
      headers: { 'content-type': 'application/json', ...extraHeaders },
      signal: controller.signal,
    });
    const body = await response.json();
    if (!response.ok) {
      const error = new Error(body.error || 'No se pudo completar la solicitud.');
      error.status = response.status;
      throw error;
    }
    return body;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('La solicitud tardó demasiado. Se conservará tu turno y volveremos a intentarlo.');
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function setTicket(ticket) {
  hideNotice('connection');
  currentTicket = ticket;
  ticketId = ticket.id;
  document.title = {
    waiting: Number.isInteger(ticket.position) && ticket.position > 0
      ? `Turno #${ticket.position} | Sala de espera virtual`
      : 'Turno en espera | Sala de espera virtual',
    admitted: '¡Tu turno está listo! | Sala de espera virtual',
    entered: 'Turno utilizado | Sala de espera virtual',
    expired: 'Turno caducado | Sala de espera virtual',
    cancelled: 'Turno cancelado | Sala de espera virtual',
  }[ticket.status] ?? 'Sala de espera virtual';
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
  renderWaitEstimate(ticket);
  $('#progress-track').hidden = ticket.status !== 'waiting';
  const progressBar = $('#progress-bar');
  if (hasPosition) progressBar.value = Math.max(3, 100 / ticket.position);
  else progressBar.removeAttribute('value');
  joinButton.hidden = !['expired', 'cancelled'].includes(ticket.status);
  updateJoinControl();
  enterButton.hidden = ticket.status !== 'admitted';
  leaveButton.hidden = ticket.status !== 'waiting';
  if (['expired', 'cancelled'].includes(ticket.status)) {
    removeStoredValue('local', TICKET_KEY);
    ticketId = null;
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

async function refreshTicket() {
  if (!ticketId) return true;
  try {
    setTicket(await request(`/api/tickets/${ticketId}`));
    return true;
  } catch (error) {
    if (error.status === 404) {
      hideNotice('connection');
      removeStoredValue('local', TICKET_KEY);
      ticketId = null;
      currentTicket = null;
      document.title = 'Sala de espera virtual';
      ticketState.hidden = true;
      $('#empty-state').hidden = false;
      $('#status-pill').textContent = 'SIN TURNO';
      joinButton.hidden = false;
      enterButton.hidden = true;
      leaveButton.hidden = true;
      $('#wait-estimate').hidden = true;
      updateJoinControl();
      return true;
    }
    if (error.status === 400 || error.status === 403) {
      setTextIfChanged('#status-message', error.message);
      showNotice(error.message, 'activity');
      return false;
    }
    setTextIfChanged('#status-message', 'No hay conexión con la sala. Conservamos tu turno y volveremos a intentarlo.');
    showNotice('No hay conexión con la sala. Conservamos tu turno y volveremos a intentarlo.', 'connection');
    return false;
  }
}

async function refreshState() {
  try {
    const state = await request('/api/state');
    currentState = state;
    recordQueueHistory(state);
    hideNotice('connection');
    hideNotice('activity');
    delete $('.live').dataset.offline;
    delete $('.live').dataset.rejected;
    $('#waiting-count').textContent = state.metrics.waiting;
    $('#oldest-wait-count').textContent = state.metrics.waiting === 0 || !Number.isInteger(state.metrics.oldestWaitingSeconds)
      ? '—'
      : formatWaitAge(state.metrics.oldestWaitingSeconds);
    $('#full-rejections-count').textContent = state.metrics.rejectedFull;
    $('#closed-rejections-count').textContent = state.metrics.rejectedClosed;
    $('#admitted-count').textContent = state.metrics.admitted;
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
      if (input && document.activeElement !== input) {
        if (input.type === 'checkbox') input.checked = Boolean(value);
        else input.value = value;
      }
    }
    return true;
  } catch (error) {
    $('#waiting-count').textContent = '…';
    if (error.status === 400 || error.status === 403) {
      setTextIfChanged('#admission-status', error.status === 403 ? 'ACTIVIDAD NO PERMITIDA' : 'ID DE ACTIVIDAD NO VÁLIDO');
      $('.live').dataset.rejected = 'true';
      delete $('.live').dataset.offline;
      showNotice(error.message, 'activity');
    } else {
      setTextIfChanged('#admission-status', 'SIN CONEXIÓN');
      $('.live').dataset.offline = 'true';
      showNotice('No se puede conectar con la sala. Tu turno guardado se conservará mientras recuperamos la conexión.', 'connection');
    }
    return false;
  }
}

async function poll() {
  if (pollInFlight || document.hidden) return;
  pollInFlight = true;
  const [stateAvailable, ticketAvailable] = await Promise.all([refreshState(), refreshTicket()]);
  if (stateAvailable && ticketAvailable) pollDelayMs = NORMAL_POLL_INTERVAL_MS;
  else pollDelayMs = Math.min(pollDelayMs * 2, 15_000);
  pollInFlight = false;
  if (document.hidden) return;
  if (pollRequested) {
    pollRequested = false;
    pollTimer = setTimeout(poll, 0);
  } else {
    pollTimer = setTimeout(poll, jitterPollDelay());
  }
}

function jitterPollDelay() {
  return Math.round(pollDelayMs * (0.9 + Math.random() * 0.2));
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    clearTimeout(pollTimer);
    pollTimer = null;
    return;
  }
  pollDelayMs = NORMAL_POLL_INTERVAL_MS;
  if (pollInFlight) {
    pollRequested = true;
    return;
  }
  clearTimeout(pollTimer);
  pollTimer = null;
  poll();
});

function renderWaitEstimate(ticket) {
  const estimate = $('#wait-estimate');
  if (ticket.status !== 'waiting') {
    estimate.hidden = true;
    return;
  }
  estimate.hidden = false;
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
  joinButton.disabled = true;
  try {
    setTicket(await request('/api/join', { method: 'POST', body: JSON.stringify({ clientId }) }));
    hideNotice();
  } catch (error) {
    if (error.status === 409 || error.status === 429) {
      showNotice(error.message, error.status === 429 ? 'queue-full' : 'queue-closed');
      await refreshState();
    } else {
      showNotice(error.message, 'entry');
    }
  } finally {
    updateJoinControl();
  }
});

enterButton.addEventListener('click', async () => {
  enterButton.disabled = true;
  try {
    setTicket(await request(`/api/tickets/${ticketId}/enter`, { method: 'POST', body: '{}' }));
  } catch (error) {
    setTextIfChanged('#status-message', error.message);
    await refreshTicket();
  } finally {
    enterButton.disabled = false;
  }
});

leaveButton.addEventListener('click', async () => {
  leaveButton.disabled = true;
  try {
    setTicket(await request(`/api/tickets/${ticketId}`, { method: 'DELETE' }));
    await refreshState();
  } catch (error) {
    setTextIfChanged('#status-message', error.message);
    await refreshTicket();
  } finally {
    leaveButton.disabled = false;
  }
});

const settingsForm = $('#settings-form');
const settingsFeedback = $('#settings-feedback');
const settingsSubmitButton = settingsForm.querySelector('button[type="submit"]');
const resetActivityButton = $('#reset-activity');
const clearAdminTokenButton = $('#clear-admin-token');

function showSettingsFeedback(message, kind) {
  settingsFeedback.textContent = message;
  settingsFeedback.dataset.kind = kind;
  settingsFeedback.hidden = false;
}

clearAdminTokenButton.addEventListener('click', () => {
  if (settingsSubmitButton.disabled || resetActivityButton.disabled) return;
  adminTokenInput.value = '';
  removeStoredValue('session', 'sala-espera-admin-token');
  showSettingsFeedback('Se olvidó el token guardado en esta pestaña.', 'success');
});

settingsForm.addEventListener('input', () => {
  settingsFeedback.hidden = true;
  settingsFeedback.textContent = '';
  delete settingsFeedback.dataset.kind;
});

resetActivityButton.addEventListener('click', async () => {
  if (resetActivityButton.disabled || settingsSubmitButton.disabled) return;
  const activityName = eventId ? `la actividad «${eventId}»` : 'la actividad predeterminada';
  if (!window.confirm(`Se eliminarán los turnos y las métricas de ${activityName}. La configuración se conservará. Esta acción no se puede deshacer. ¿Continuar?`)) return;

  const adminToken = adminTokenInput.value.trim();
  if (adminToken) writeStoredValue('session', 'sala-espera-admin-token', adminToken);
  else removeStoredValue('session', 'sala-espera-admin-token');
  resetActivityButton.disabled = true;
  settingsSubmitButton.disabled = true;
  resetActivityButton.textContent = 'Reiniciando…';
  showSettingsFeedback('Reiniciando la actividad…', 'success');
  try {
    await request('/api/reset', {
      method: 'POST',
      headers: adminToken ? { authorization: `Bearer ${adminToken}` } : {},
    });
    showSettingsFeedback('Actividad reiniciada. Se conservó su configuración.', 'success');
    clearQueueHistory();
    await refreshState();
    await refreshTicket();
  } catch (error) {
    showSettingsFeedback(`No se pudo reiniciar: ${error.message}`, 'error');
  } finally {
    resetActivityButton.disabled = false;
    settingsSubmitButton.disabled = false;
    resetActivityButton.textContent = 'Reiniciar esta actividad';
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
  const adminToken = String(formData.get('adminToken') ?? '').trim();
  if (adminToken) writeStoredValue('session', 'sala-espera-admin-token', adminToken);
  else removeStoredValue('session', 'sala-espera-admin-token');
  settingsSubmitButton.disabled = true;
  settingsSubmitButton.textContent = 'Guardando…';
  showSettingsFeedback('Guardando la configuración…', 'success');
  try {
    await request('/api/settings', {
      method: 'PATCH',
      headers: adminToken ? { authorization: `Bearer ${adminToken}` } : {},
      body: JSON.stringify(values),
    });
    showSettingsFeedback('Configuración guardada.', 'success');
    await refreshState();
  } catch (error) {
    showSettingsFeedback(`No se pudo guardar: ${error.message}`, 'error');
  } finally {
    settingsSubmitButton.disabled = false;
    settingsSubmitButton.textContent = 'Guardar límites';
  }
});

if (ticketId) {
  $('#status-pill').textContent = 'RECUPERANDO';
  $('#empty-state').hidden = true;
  ticketState.hidden = false;
}
poll();
