import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { MemoryStore } from './store-memory.js';
import { terminalRetentionMilliseconds } from './retention.js';
import { formatPrometheusMetrics } from './prometheus.js';
import { CapacityConflictError, validateSettingsUpdate, WaitingLimitConflictError } from './settings-validation.js';
import { SECURITY_HEADERS } from './security-headers.js';
import { allowedMethodsForPath, isValidTicketId } from './http-methods.js';
import { validateJoinPayload } from './request-validation.js';

const root = fileURLToPath(new URL('../public/', import.meta.url));
const publicRoot = resolve(root);
const MAX_JSON_BODY_BYTES = 16_384;
const REDIS_EVENT_IDLE_TTL_MS = boundedInt(process.env.REDIS_EVENT_IDLE_TTL_SECONDS, 900, 86_400, 60) * 1000;
const MAX_MEMORY_EVENTS = boundedInt(process.env.MAX_MEMORY_EVENTS, 1_000, 100_000);
const port = positiveInt(process.env.PORT, 3000);
const storageMode = process.env.STORAGE ?? 'memory';
const defaultEventId = process.env.EVENT_ID || 'demo';
const adminToken = process.env.ADMIN_TOKEN?.trim() || null;
const requireAdminToken = booleanValue(process.env.REQUIRE_ADMIN_TOKEN, false);
const terminalRetentionMs = terminalRetentionMilliseconds(process.env.TERMINAL_RETENTION_DAYS);
const allowedEventRules = process.env.ALLOWED_EVENT_IDS === undefined
  ? null
  : process.env.ALLOWED_EVENT_IDS.split(',').map((rule) => rule.trim()).filter(Boolean);
const defaultConfig = {
  capacity: positiveInt(process.env.CAPACITY, 10),
  admissionsPerSecond: positiveInt(process.env.ADMISSIONS_PER_SECOND, 2),
  permitTtlSeconds: positiveInt(process.env.PERMIT_TTL_SECONDS, 30),
  maxWaitingTickets: boundedInt(process.env.MAX_WAITING_TICKETS, 10_000, 1_000_000),
  waitingTimeoutSeconds: boundedInt(process.env.WAITING_TIMEOUT_SECONDS, 900, 86_400, 60),
  paused: booleanValue(process.env.PAUSED, false),
  accepting: booleanValue(process.env.ACCEPTING, true),
};

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function boundedInt(value, fallback, maximum, minimum = 1) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : fallback;
}

function booleanValue(value, fallback) {
  if (value === undefined) return fallback;
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  return fallback;
}

function hasValidAdminToken(request) {
  if (!adminToken) return !requireAdminToken;
  const authorization = request.headers.authorization;
  const supplied = typeof authorization === 'string' ? authorization.match(/^Bearer (.+)$/i)?.[1] : null;
  if (!supplied) return false;
  const expectedBytes = Buffer.from(adminToken);
  const suppliedBytes = Buffer.from(supplied);
  return expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes);
}

class ClientInputError extends Error {}
class UnsupportedMediaTypeError extends Error {}
class EventNotAllowedError extends Error {}
class EventLimitError extends Error {}

function eventIsAllowed(eventId) {
  if (allowedEventRules === null || eventId === defaultEventId) return true;
  return allowedEventRules.some((rule) => rule.endsWith('*')
    ? eventId.startsWith(rule.slice(0, -1))
    : eventId === rule);
}

async function createStore(eventId) {
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(eventId)) {
    throw new ClientInputError('event solo puede contener letras, números, punto, guion y guion bajo (máximo 64 caracteres).');
  }
  if (storageMode === 'memory') return new MemoryStore(defaultConfig, terminalRetentionMs);
  if (storageMode !== 'redis') throw new Error('STORAGE debe ser memory o redis.');
  const { RedisStore } = await import('./store-redis.js');
  return new RedisStore({ url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6380', eventId, defaultConfig, terminalRetentionMs });
}

async function readJson(request) {
  const contentType = String(request.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new UnsupportedMediaTypeError('El content-type debe ser application/json.');
  }
  if (Number(request.headers['content-length']) > MAX_JSON_BODY_BYTES) {
    request.resume();
    throw new ClientInputError('El cuerpo de la solicitud es demasiado grande.');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += data.length;
    if (bytes > MAX_JSON_BODY_BYTES) {
      request.resume();
      throw new ClientInputError('El cuerpo de la solicitud es demasiado grande.');
    }
    chunks.push(data);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  let value;
  try {
    value = JSON.parse(body || '{}');
  } catch {
    throw new ClientInputError('El cuerpo debe ser JSON válido.');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ClientInputError('El cuerpo debe ser un objeto JSON.');
  }
  return value;
}

async function serveStatic(pathname, response) {
  let requested;
  try {
    requested = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  } catch {
    response.writeHead(404, {
      ...SECURITY_HEADERS,
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    }).end('No encontrado');
    return;
  }
  const file = resolve(publicRoot, requested);
  const relativeFile = relative(publicRoot, file);
  if (relativeFile === '..' || relativeFile.startsWith(`..${sep}`) || isAbsolute(relativeFile)) {
    response.writeHead(404, {
      ...SECURITY_HEADERS,
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    }).end('No encontrado');
    return;
  }
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error('No es un archivo');
    const types = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.svg': 'image/svg+xml',
    };
    const stream = createReadStream(file);
    stream.once('error', () => {
      if (response.headersSent) response.destroy();
      else response.writeHead(404, {
        ...SECURITY_HEADERS,
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      }).end('No encontrado');
    });
    response.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': types[extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    stream.pipe(response);
  } catch {
    response.writeHead(404, {
      ...SECURITY_HEADERS,
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    }).end('No encontrado');
  }
}

async function start() {
  const stores = new Set();
  const storesByEvent = new Map();
  const storeForEvent = (eventId) => {
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(eventId)) {
      throw new ClientInputError('event solo puede contener letras, números, punto, guion y guion bajo (máximo 64 caracteres).');
    }
    if (!eventIsAllowed(eventId)) {
      throw new EventNotAllowedError('Esta actividad no está permitida por ALLOWED_EVENT_IDS.');
    }
    let pending = storesByEvent.get(eventId);
    if (!pending) {
      if (storageMode === 'memory' && storesByEvent.size >= MAX_MEMORY_EVENTS) {
        throw new EventLimitError(`El modo memory alcanzó el límite de ${MAX_MEMORY_EVENTS} actividades por proceso. Reiniciar el servidor libera el límite y descarta todo el estado en memoria.`);
      }
      pending = (async () => {
        const store = await createStore(eventId);
        await store.connect();
        store.eventId = eventId;
        store.lastUsedAt = Date.now();
        stores.add(store);
        return store;
      })();
      storesByEvent.set(eventId, pending);
      pending.catch(() => {
        if (storesByEvent.get(eventId) === pending) storesByEvent.delete(eventId);
      });
    }
    return pending;
  };

  await storeForEvent(defaultEventId);
  const admissionRunning = new WeakSet();
  const admissionTimer = setInterval(() => {
    const now = Date.now();
    for (const store of stores) {
      if (admissionRunning.has(store)) continue;
      if (storageMode === 'redis' && now - store.lastUsedAt >= REDIS_EVENT_IDLE_TTL_MS) {
        stores.delete(store);
        storesByEvent.delete(store.eventId);
        store.close().catch((error) => console.error('No se pudo cerrar una actividad inactiva:', error.message));
        continue;
      }
      admissionRunning.add(store);
      Promise.resolve()
        .then(() => store.processAdmissions(now))
        .catch((error) => console.error('No se pudo procesar una cola:', error.message))
        .finally(() => admissionRunning.delete(store));
    }
  }, 1000);
  admissionTimer.unref();

  const server = createServer(async (request, response) => {
    const startedAt = performance.now();
    const url = new URL(request.url, 'http://localhost');
    const pathname = url.pathname;
    if (!pathname.startsWith('/api/')) {
      await serveStatic(pathname, response);
      return;
    }

    let responseStatus = 200;
    const sendJson = (status, value) => {
      responseStatus = status;
      response.writeHead(status, {
        ...SECURITY_HEADERS,
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      response.end(JSON.stringify(value));
    };
    const sendText = (status, value) => {
      responseStatus = status;
      response.writeHead(status, {
        ...SECURITY_HEADERS,
        'content-type': 'text/plain; version=0.0.4; charset=utf-8',
        'cache-control': 'no-store',
      });
      response.end(value);
    };

    let store;
    let resetCompleted = false;
    let joinClientId;
    try {
      const requestedEventId = url.searchParams.get('event');
      const eventId = requestedEventId === null ? defaultEventId : requestedEventId;
      if (!/^[a-zA-Z0-9._-]{1,64}$/.test(eventId)) {
        throw new ClientInputError('event solo puede contener letras, números, punto, guion y guion bajo (máximo 64 caracteres).');
      }
      if (!eventIsAllowed(eventId)) {
        throw new EventNotAllowedError('Esta actividad no está permitida por ALLOWED_EVENT_IDS.');
      }
      const allowedMethods = allowedMethodsForPath(pathname);
      if (!allowedMethods) {
        sendJson(404, { error: 'Ruta no encontrada.' });
        return;
      }
      if (!allowedMethods.includes(request.method)) {
        response.setHeader('allow', allowedMethods.join(', '));
        sendJson(405, { error: 'Método HTTP no permitido para esta ruta.' });
        return;
      }
      const ticketRoute = pathname.match(/^\/api\/tickets\/([^/]+)(?:\/enter)?$/);
      if (ticketRoute && !isValidTicketId(ticketRoute[1])) {
        sendJson(400, { error: 'El ID del turno debe ser un UUID válido.' });
        return;
      }
      const protectedMutation = (request.method === 'PATCH' && pathname === '/api/settings') ||
        (request.method === 'POST' && pathname === '/api/reset');
      if (protectedMutation && !hasValidAdminToken(request)) {
        const action = pathname === '/api/reset' ? 'reiniciar la actividad' : 'cambiar la configuración';
        sendJson(401, { error: `Se requiere un token de operador válido para ${action}.` });
        return;
      }
      if (request.method === 'POST' && pathname === '/api/join') {
        const validation = validateJoinPayload(await readJson(request));
        if (validation.error) {
          sendJson(400, { error: validation.error });
          return;
        }
        joinClientId = validation.clientId;
      }
      store = await storeForEvent(eventId);
      store.lastUsedAt = Date.now();
      if (request.method === 'GET' && pathname === '/api/metrics') {
        const state = await store.getState(Date.now());
        sendText(200, formatPrometheusMetrics(state, eventId));
      } else if (request.method === 'GET' && pathname === '/api/state') {
        sendJson(200, await store.getState(Date.now()));
      } else if (request.method === 'POST' && pathname === '/api/join') {
        const ticket = await store.join(joinClientId, Date.now(), randomUUID());
        if (ticket?.joinError === 'closed') sendJson(409, { error: 'Esta actividad no acepta turnos nuevos en este momento.' });
        else if (ticket?.joinError === 'full') sendJson(429, { error: 'La cola ha alcanzado el máximo de turnos en espera.' });
        else sendJson(200, ticket);
      } else if (request.method === 'GET' && /^\/api\/tickets\/[^/]+$/.test(pathname)) {
        const id = pathname.split('/').at(-1);
        if (!isValidTicketId(id)) sendJson(400, { error: 'El ID del turno debe ser un UUID válido.' });
        else {
          const ticket = await store.getTicket(id, Date.now());
          if (!ticket) sendJson(404, { error: 'No existe ese turno.' });
          else sendJson(200, ticket);
        }
      } else if (request.method === 'POST' && /^\/api\/tickets\/[^/]+\/enter$/.test(pathname)) {
        const id = pathname.split('/').at(-2);
        if (!isValidTicketId(id)) sendJson(400, { error: 'El ID del turno debe ser un UUID válido.' });
        else {
          const result = await store.enter(id, Date.now());
          if (result.status === 'not_found') sendJson(404, { error: 'No existe ese turno.' });
          else if (result.status === 'entered' || result.status === 'admitted') sendJson(200, result.ticket);
          else sendJson(409, {
            error: 'El turno todavía no está admitido o el permiso ha caducado.',
            ticket: await store.getTicket(id, Date.now()),
          });
        }
      } else if (request.method === 'DELETE' && /^\/api\/tickets\/[^/]+$/.test(pathname)) {
        const id = pathname.split('/').at(-1);
        if (!isValidTicketId(id)) sendJson(400, { error: 'El ID del turno debe ser un UUID válido.' });
        else {
          const result = await store.cancel(id, Date.now());
          if (result.status === 'not_found') sendJson(404, { error: 'No existe ese turno.' });
          else if (result.status === 'conflict') sendJson(409, { error: 'Solo se puede salir de la fila antes de la admisión.', ticket: result.ticket });
          else sendJson(200, result.ticket);
        }
      } else if (request.method === 'PATCH' && pathname === '/api/settings') {
        const body = await readJson(request);
        const { values, error } = validateSettingsUpdate(body);
        if (error) {
          sendJson(400, { error });
          return;
        }
        sendJson(200, await store.updateSettings(values));
      } else if (request.method === 'POST' && pathname === '/api/reset') {
        const state = await store.reset();
        resetCompleted = true;
        sendJson(200, state);
      } else if (request.method === 'GET' && pathname === '/api/health') {
        sendJson(200, await store.health());
      } else {
        sendJson(404, { error: 'Ruta no encontrada.' });
      }
    } catch (error) {
      if (!response.headersSent) {
        const clientError = error instanceof ClientInputError || error instanceof UnsupportedMediaTypeError;
        const forbiddenEvent = error instanceof EventNotAllowedError;
        const eventLimit = error instanceof EventLimitError;
        const settingsConflict = error instanceof CapacityConflictError || error instanceof WaitingLimitConflictError;
        if (!clientError && !forbiddenEvent && !eventLimit && !settingsConflict) console.error('Error en la API:', error.message);
        const clientStatus = error instanceof UnsupportedMediaTypeError ? 415 : 400;
        sendJson(forbiddenEvent ? 403 : eventLimit ? 429 : settingsConflict ? 409 : clientError ? clientStatus : 503, {
          error: clientError || eventLimit ? error.message : 'El servicio no está disponible temporalmente.',
          ...(eventLimit ? { code: 'MEMORY_EVENT_LIMIT' } : {}),
        });
      }
      else response.destroy(error);
    } finally {
      if (store && !resetCompleted) {
        try {
          await store.recordRequest(responseStatus, performance.now() - startedAt);
        } catch (error) {
          console.error('No se pudo guardar la métrica:', error.message);
        }
      }
    }
  });

  const close = async () => {
    clearInterval(admissionTimer);
    server.close(async () => {
      await Promise.all([...stores].map((store) => store.close()));
      process.exit(0);
    });
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  server.listen(port, () => console.log(`Sala de espera disponible en http://localhost:${port}`));
}

start().catch((error) => {
  console.error(`No se pudo iniciar la sala de espera: ${error.message}`);
  process.exitCode = 1;
});
