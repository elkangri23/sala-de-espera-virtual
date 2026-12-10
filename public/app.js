const CLIENT_KEY = 'sala-espera-client-id';
const TICKET_KEY = 'sala-espera-ticket-id';
const clientId = getOrCreateClientId();
let ticketId = localStorage.getItem(TICKET_KEY);
let currentTicket = null;

const $ = (selector) => document.querySelector(selector);
const joinButton = $('#join-button');
const enterButton = $('#enter-button');
const ticketState = $('#ticket-state');

function getOrCreateClientId() {
  let id = localStorage.getItem(CLIENT_KEY);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(CLIENT_KEY, id);
  }
  return id;
}

async function request(path, options) {
  const response = await fetch(path, { headers: { 'content-type': 'application/json' }, ...options });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || 'No se pudo completar la solicitud.');
  return body;
}

function setTicket(ticket) {
  currentTicket = ticket;
  ticketId = ticket.id;
  localStorage.setItem(TICKET_KEY, ticket.id);
  $('#empty-state').hidden = true;
  ticketState.hidden = false;
  ticketState.dataset.status = ticket.status;
  $('#status-pill').textContent = ticket.status.toUpperCase();
  $('#position').textContent = ticket.position ? `#${ticket.position}` : ticket.status === 'waiting' ? '—' : '✓';
  const peopleAhead = Math.max(0, (ticket.position ?? 1) - 1);
  const messages = {
    waiting: peopleAhead === 1
      ? 'Hay 1 persona delante de ti. La página se actualizará automáticamente.'
      : `Hay ${peopleAhead} personas delante de ti. La página se actualizará automáticamente.`,
    admitted: `¡Ya puedes entrar! Tu permiso caduca a las ${new Date(ticket.permitExpiresAt).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}.`,
    entered: 'Has entrado en la actividad. ¡Que la disfrutes!',
    expired: 'El permiso ha caducado. Puedes volver a solicitar un turno.',
  };
  $('#status-message').textContent = messages[ticket.status];
  $('#progress-track').hidden = ticket.status !== 'waiting';
  $('#progress-bar').style.width = ticket.position ? `${Math.max(3, 100 / ticket.position)}%` : '3%';
  joinButton.hidden = !['expired'].includes(ticket.status);
  enterButton.hidden = ticket.status !== 'admitted';
  if (ticket.status === 'expired') localStorage.removeItem(TICKET_KEY);
}

async function refreshTicket() {
  if (!ticketId) return;
  try {
    setTicket(await request(`/api/tickets/${ticketId}`));
  } catch (error) {
    $('#status-message').textContent = error.message;
    localStorage.removeItem(TICKET_KEY);
    ticketId = null;
  }
}

async function refreshState() {
  try {
    const state = await request('/api/state');
    $('#waiting-count').textContent = state.metrics.waiting;
    $('#admitted-count').textContent = state.metrics.admitted;
    $('#places-count').textContent = `${state.metrics.occupied}/${state.config.capacity}`;
    $('#errors-count').textContent = state.metrics.errors;
    $('#latency-value').textContent = `${state.metrics.averageLatencyMs} ms`;
    const architectureNames = {
      memory: 'MEMORIA',
      redis: 'REDIS',
      'cloudflare-durable-objects': 'CLOUDFLARE DO',
    };
    $('#storage-mode').textContent = `ARQUITECTURA: ${architectureNames[state.storage] ?? state.storage.toUpperCase()}`;
    for (const [name, value] of Object.entries(state.config)) {
      const input = $(`[name="${name}"]`);
      if (input && document.activeElement !== input) input.value = value;
    }
  } catch {
    $('#waiting-count').textContent = '…';
  }
}

joinButton.addEventListener('click', async () => {
  joinButton.disabled = true;
  try {
    setTicket(await request('/api/join', { method: 'POST', body: JSON.stringify({ clientId }) }));
  } catch (error) {
    $('#status-message').textContent = error.message;
  } finally {
    joinButton.disabled = false;
  }
});

enterButton.addEventListener('click', async () => {
  enterButton.disabled = true;
  try {
    setTicket(await request(`/api/tickets/${ticketId}/enter`, { method: 'POST', body: '{}' }));
  } catch (error) {
    $('#status-message').textContent = error.message;
    await refreshTicket();
  } finally {
    enterButton.disabled = false;
  }
});

$('#settings-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const values = Object.fromEntries(new FormData(event.currentTarget).entries());
  try {
    await request('/api/settings', { method: 'PATCH', body: JSON.stringify(values) });
    await refreshState();
  } catch (error) {
    window.alert(error.message);
  }
});

if (ticketId) {
  $('#status-pill').textContent = 'RECUPERANDO';
  $('#empty-state').hidden = true;
  ticketState.hidden = false;
  refreshTicket();
}
refreshState();
setInterval(() => { refreshState(); refreshTicket(); }, 1500);
