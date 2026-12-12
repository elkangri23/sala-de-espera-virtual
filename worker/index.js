import { DurableObject } from 'cloudflare:workers';
import { terminalRetentionMilliseconds } from '../src/retention.js';
import { formatPrometheusMetrics } from '../src/prometheus.js';
import { CapacityConflictError, INTEGER_SETTING_LIMITS, validateSettingsUpdate, WaitingLimitConflictError } from '../src/settings-validation.js';
import { SECURITY_HEADERS } from '../src/security-headers.js';
import { allowedMethodsForPath, isValidTicketId } from '../src/http-methods.js';
import { validateJoinPayload } from '../src/request-validation.js';

const DEFAULTS = {
  capacity: 10,
  admissionsPerSecond: 2,
  permitTtlSeconds: 30,
  maxWaitingTickets: 10_000,
  waitingTimeoutSeconds: 900,
  paused: false,
  accepting: true,
};
const TERMINAL_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const TERMINAL_CLEANUP_BATCH_SIZE = 500;
const ACTIVITY_HEARTBEAT_INTERVAL_MS = 30_000;
const MAX_JSON_BODY_BYTES = 16_384;
const CONFIG_ENV = {
  capacity: 'CAPACITY',
  admissionsPerSecond: 'ADMISSIONS_PER_SECOND',
  permitTtlSeconds: 'PERMIT_TTL_SECONDS',
  maxWaitingTickets: 'MAX_WAITING_TICKETS',
  waitingTimeoutSeconds: 'WAITING_TIMEOUT_SECONDS',
  paused: 'PAUSED',
  accepting: 'ACCEPTING',
};

class ClientInputError extends Error {}
class UnsupportedMediaTypeError extends Error {}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) {
      if (!['GET', 'HEAD'].includes(request.method)) {
        await cancelRequestBody(request);
        return withSecurityHeaders(new Response(null, {
          status: 405,
          headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' },
        }));
      }
      const assetResponse = await env.ASSETS.fetch(request);
      const headers = new Headers(assetResponse.headers);
      headers.set('cache-control', assetResponse.ok ? 'no-cache' : 'no-store');
      return withSecurityHeaders(new Response(assetResponse.body, {
        status: assetResponse.status,
        statusText: assetResponse.statusText,
        headers,
      }));
    }

    const requestedEventId = url.searchParams.get('event');
    const defaultEventId = env.EVENT_ID || 'demo';
    const eventId = url.pathname === '/api/health' || requestedEventId === null
      ? defaultEventId
      : requestedEventId;
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(eventId)) {
      return rejectWithApiError(request, 'event solo puede contener letras, números, punto, guion y guion bajo (máximo 64 caracteres).', 400);
    }
    if (!eventIsAllowed(eventId, env)) {
      return rejectWithApiError(request, 'Esta actividad no está permitida por ALLOWED_EVENT_IDS.', 403);
    }

    const allowedMethods = allowedMethodsForPath(url.pathname);
    if (!allowedMethods) return rejectWithApiError(request, 'Ruta no encontrada.', 404);
    if (!allowedMethods.includes(request.method)) {
      return rejectWithApiError(request, 'Método HTTP no permitido para esta ruta.', 405, {
        allow: allowedMethods.join(', '),
      });
    }
    const ticketRoute = url.pathname.match(/^\/api\/tickets\/([^/]+)(?:\/enter)?$/);
    if (ticketRoute && !isValidTicketId(ticketRoute[1])) {
      return rejectWithApiError(request, 'El ID del turno debe ser un UUID válido.', 400);
    }
    if (request.method === 'POST' && url.pathname === '/api/join') {
      const validationRequest = request.clone();
      try {
        const validation = validateJoinPayload(await readJson(validationRequest));
        if (validation.error) {
          await Promise.all([
            cancelRequestBody(request),
            cancelRequestBody(validationRequest),
          ]);
          return apiError(validation.error, 400);
        }
      } catch (error) {
        await Promise.all([
          cancelRequestBody(request),
          cancelRequestBody(validationRequest),
        ]);
        if (error instanceof UnsupportedMediaTypeError) return apiError(error.message, 415);
        if (error instanceof ClientInputError) return apiError(error.message, 400);
        throw error;
      }
    }

    const resetOperation = request.method === 'POST' && url.pathname === '/api/reset';
    const protectedMutation = (request.method === 'PATCH' && url.pathname === '/api/settings') || resetOperation;
    if (protectedMutation && !hasValidAdminToken(
      request,
      env.ADMIN_TOKEN,
      booleanValue(env.REQUIRE_ADMIN_TOKEN, false),
    )) {
      const action = resetOperation ? 'reiniciar la actividad' : 'cambiar la configuración';
      return rejectWithApiError(request, `Se requiere un token de operador válido para ${action}.`, 401);
    }
    const id = env.QUEUE.idFromName(eventId);
    const objectRequest = request.method === 'GET' && url.pathname === '/api/metrics' && url.searchParams.get('event') !== eventId
      ? new Request(`${url.origin}${url.pathname}?event=${encodeURIComponent(eventId)}`, request)
      : request;
    return withSecurityHeaders(await env.QUEUE.get(id).fetch(objectRequest));
  },
};

function apiError(message, status, headers = {}) {
  return withSecurityHeaders(Response.json(
    { error: message },
    { status, headers: { 'cache-control': 'no-store', ...headers } },
  ));
}

async function cancelRequestBody(request) {
  try {
    await request.body?.cancel();
  } catch {
    // El cuerpo puede estar ya cancelado o consumido.
  }
}

async function rejectWithApiError(request, message, status, headers = {}) {
  await cancelRequestBody(request);
  return apiError(message, status, headers);
}

export class QueueDurableObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.nextTerminalCleanupAt = 0;
    this.terminalRetentionMs = terminalRetentionMilliseconds(env.TERMINAL_RETENTION_DAYS);
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const sql = ctx.storage.sql;
      sql.exec(`CREATE TABLE IF NOT EXISTS tickets (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        client_id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        admitted_at INTEGER,
        entered_at INTEGER,
        permit_expires_at INTEGER
      )`);
      sql.exec('CREATE INDEX IF NOT EXISTS tickets_waiting_fifo ON tickets(status, sequence)');
      sql.exec('CREATE INDEX IF NOT EXISTS tickets_permit_expiry ON tickets(status, permit_expires_at)');
      sql.exec('CREATE INDEX IF NOT EXISTS tickets_terminal_retention ON tickets(status, updated_at)');
      sql.exec('CREATE TABLE IF NOT EXISTS clients (client_id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL)');
      sql.exec('CREATE TABLE IF NOT EXISTS config (name TEXT PRIMARY KEY, value INTEGER NOT NULL)');
      sql.exec('CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value REAL NOT NULL)');
      sql.exec('CREATE TABLE IF NOT EXISTS metadata (name TEXT PRIMARY KEY, value INTEGER NOT NULL)');
      for (const [name, fallback] of Object.entries(DEFAULTS)) {
        const value = ['paused', 'accepting'].includes(name)
          ? booleanValue(env[CONFIG_ENV[name]], fallback) ? 1 : 0
          : boundedInt(
            env[CONFIG_ENV[name]] ?? fallback,
            fallback,
            INTEGER_SETTING_LIMITS[name].maximum,
            INTEGER_SETTING_LIMITS[name].minimum,
          );
        sql.exec('INSERT OR IGNORE INTO config (name, value) VALUES (?, ?)', name, value);
      }
      for (const name of ['requests', 'errors', 'latency_total_ms', 'total', 'entered', 'expired', 'cancelled', 'rejected_full', 'rejected_closed', 'admission_window', 'admission_count']) {
        sql.exec('INSERT OR IGNORE INTO counters (name, value) VALUES (?, 0)', name);
      }
      const enteredCountInitialized = sql.exec(
        `SELECT value FROM metadata WHERE name = 'entered_count_initialized'`,
      ).toArray()[0];
      if (!enteredCountInitialized) {
        const entered = sql.exec(`SELECT COUNT(*) AS count FROM tickets WHERE status = 'entered'`).one().count;
        sql.exec(`UPDATE counters SET value = ? WHERE name = 'entered'`, entered);
        sql.exec(`INSERT INTO metadata (name, value) VALUES ('entered_count_initialized', 1)`);
      }
    });
  }

  async fetch(request) {
    await this.ready;
    const startedAt = performance.now();
    const url = new URL(request.url);
    const path = url.pathname;
    let responseStatus = 200;
    let resetCompleted = false;
    const sendJson = (status, data, extraHeaders = {}) => {
      responseStatus = status;
      return Response.json(data, { status, headers: { 'cache-control': 'no-store', ...extraHeaders } });
    };
    const sendText = (status, data) => {
      responseStatus = status;
      return new Response(data, {
        status,
        headers: {
          'cache-control': 'no-store',
          'content-type': 'text/plain; version=0.0.4; charset=utf-8',
        },
      });
    };

    try {
      const allowedMethods = allowedMethodsForPath(path);
      if (allowedMethods && !allowedMethods.includes(request.method)) {
        return sendJson(405, { error: 'Método HTTP no permitido para esta ruta.' }, {
          allow: allowedMethods.join(', '),
        });
      }
      if (request.method === 'GET' && path === '/api/health') {
        this.ctx.storage.sql.exec('SELECT 1 AS ready').one();
        return sendJson(200, { status: 'ok', storage: 'cloudflare-durable-objects' });
      }
      await this.pruneTerminalTickets(Date.now());
      if (request.method === 'GET' && path === '/api/metrics') {
        const state = await this.getState(Date.now());
        return sendText(200, formatPrometheusMetrics(state, url.searchParams.get('event') || 'demo'));
      }
      if (request.method === 'GET' && path === '/api/state') {
        return sendJson(200, await this.getState(Date.now()));
      }
      if (request.method === 'POST' && path === '/api/join') {
        const { clientId, error } = validateJoinPayload(await readJson(request));
        if (error) return sendJson(400, { error });
        const ticket = await this.join(clientId, Date.now());
        if (ticket?.joinError === 'closed') return sendJson(409, { error: 'Esta actividad no acepta turnos nuevos en este momento.' });
        if (ticket?.joinError === 'full') return sendJson(429, { error: 'La cola ha alcanzado el máximo de turnos en espera.' });
        return sendJson(200, ticket);
      }
      if (request.method === 'GET' && /^\/api\/tickets\/[^/]+$/.test(path)) {
        const id = path.split('/').at(-1);
        if (!isValidTicketId(id)) return sendJson(400, { error: 'El ID del turno debe ser un UUID válido.' });
        const ticket = await this.getTicket(id, Date.now());
        return ticket ? sendJson(200, ticket) : sendJson(404, { error: 'No existe ese turno.' });
      }
      if (request.method === 'POST' && /^\/api\/tickets\/[^/]+\/enter$/.test(path)) {
        const id = path.split('/').at(-2);
        if (!isValidTicketId(id)) return sendJson(400, { error: 'El ID del turno debe ser un UUID válido.' });
        const result = await this.enter(id, Date.now());
        if (result.status === 'not_found') return sendJson(404, { error: 'No existe ese turno.' });
        if (result.status === 'entered' || result.status === 'admitted') return sendJson(200, result.ticket);
        return sendJson(409, {
          error: 'El turno todavía no está admitido o el permiso ha caducado.',
          ticket: await this.getTicket(id, Date.now()),
        });
      }
      if (request.method === 'DELETE' && /^\/api\/tickets\/[^/]+$/.test(path)) {
        const id = path.split('/').at(-1);
        if (!isValidTicketId(id)) return sendJson(400, { error: 'El ID del turno debe ser un UUID válido.' });
        const result = await this.cancel(id, Date.now());
        if (result.status === 'not_found') return sendJson(404, { error: 'No existe ese turno.' });
        if (result.status === 'conflict') {
          return sendJson(409, { error: 'Solo se puede salir de la fila antes de la admisión.', ticket: result.ticket });
        }
        return sendJson(200, result.ticket);
      }
      if (request.method === 'PATCH' && path === '/api/settings') {
        const body = await readJson(request);
        const { values, error } = validateSettingsUpdate(body);
        if (error) return sendJson(400, { error });
        this.expirePermits(Date.now());
        const admitted = this.ctx.storage.sql.exec(
          `SELECT COUNT(*) AS count FROM tickets WHERE status = 'admitted'`,
        ).one().count;
        const occupied = admitted + this.counter('entered');
        const waiting = this.ctx.storage.sql.exec(
          `SELECT COUNT(*) AS count FROM tickets WHERE status = 'waiting'`,
        ).one().count;
        if (values.capacity !== undefined && values.capacity < occupied) {
          throw new CapacityConflictError(values.capacity, occupied);
        }
        if (values.maxWaitingTickets !== undefined && values.maxWaitingTickets < waiting) {
          throw new WaitingLimitConflictError(values.maxWaitingTickets, waiting);
        }
        for (const [name, value] of Object.entries(values)) {
          this.ctx.storage.sql.exec(
            'UPDATE config SET value = ? WHERE name = ?',
            typeof value === 'boolean' ? Number(value) : value,
            name,
          );
        }
        await this.scheduleNext(Date.now());
        return sendJson(200, await this.getState(Date.now()));
      }
      if (request.method === 'POST' && path === '/api/reset') {
        this.ctx.storage.sql.exec('DELETE FROM tickets');
        this.ctx.storage.sql.exec('DELETE FROM clients');
        this.ctx.storage.sql.exec(`DELETE FROM sqlite_sequence WHERE name = 'tickets'`);
        this.ctx.storage.sql.exec('UPDATE counters SET value = 0');
        await this.ctx.storage.deleteAlarm();
        this.nextTerminalCleanupAt = 0;
        const state = await this.getState(Date.now());
        resetCompleted = true;
        return sendJson(200, state);
      }
      return sendJson(404, { error: 'Ruta no encontrada.' });
    } catch (error) {
      if (error instanceof UnsupportedMediaTypeError) return sendJson(415, { error: error.message });
      if (error instanceof ClientInputError) return sendJson(400, { error: error.message });
      if (error instanceof CapacityConflictError || error instanceof WaitingLimitConflictError) {
        return sendJson(409, { error: error.message });
      }
      console.error('Error en Durable Object:', error.message);
      return sendJson(503, { error: 'El servicio no está disponible temporalmente.' });
    } finally {
      await cancelRequestBody(request);
      if (!resetCompleted && path !== '/api/health' && path !== '/api/metrics') {
        this.increment('requests', 1);
        if (responseStatus >= 400) this.increment('errors', 1);
        this.increment('latency_total_ms', performance.now() - startedAt);
      }
    }
  }

  async join(clientId, now) {
    this.expirePermits(now);
    const existing = this.ctx.storage.sql.exec(
      `SELECT t.* FROM clients c JOIN tickets t ON t.id = c.ticket_id WHERE c.client_id = ?`, clientId,
    ).toArray()[0];
    if (existing && existing.status !== 'expired' && existing.status !== 'cancelled') {
      if (existing.status === 'waiting' && now - existing.updated_at >= ACTIVITY_HEARTBEAT_INTERVAL_MS) {
        this.ctx.storage.sql.exec('UPDATE tickets SET updated_at = ? WHERE id = ?', now, existing.id);
      }
      await this.scheduleNext(now);
      return this.publicTicket(existing);
    }
    const accepting = this.ctx.storage.sql.exec(
      `SELECT value FROM config WHERE name = 'accepting'`,
    ).one().value;
    if (!accepting) {
      this.increment('rejected_closed', 1);
      return { joinError: 'closed' };
    }
    const waiting = this.ctx.storage.sql.exec(
      `SELECT COUNT(*) AS count FROM tickets WHERE status = 'waiting'`,
    ).one().count;
    const maxWaitingTickets = this.ctx.storage.sql.exec(
      `SELECT value FROM config WHERE name = 'maxWaitingTickets'`,
    ).one().value;
    if (waiting >= maxWaitingTickets) {
      this.increment('rejected_full', 1);
      return { joinError: 'full' };
    }

    const id = crypto.randomUUID();
    this.ctx.storage.sql.exec(
      `INSERT INTO tickets (id, client_id, status, created_at, updated_at) VALUES (?, ?, 'waiting', ?, ?)`,
      id, clientId, now, now,
    );
    const row = this.ctx.storage.sql.exec('SELECT * FROM tickets WHERE id = ?', id).one();
    this.ctx.storage.sql.exec(
      `INSERT INTO clients (client_id, ticket_id) VALUES (?, ?)
       ON CONFLICT(client_id) DO UPDATE SET ticket_id = excluded.ticket_id`, clientId, id,
    );
    this.increment('total', 1);
    await this.scheduleNext(now);
    return this.publicTicket(row);
  }

  async getTicket(id, now) {
    this.expirePermits(now);
    let row = this.ctx.storage.sql.exec('SELECT * FROM tickets WHERE id = ?', id).toArray()[0];
    if (row?.status === 'waiting' && now - row.updated_at >= ACTIVITY_HEARTBEAT_INTERVAL_MS) {
      this.ctx.storage.sql.exec('UPDATE tickets SET updated_at = ? WHERE id = ?', now, id);
      await this.scheduleNext(now);
      row = this.ctx.storage.sql.exec('SELECT * FROM tickets WHERE id = ?', id).one();
    }
    return row ? this.publicTicket(row) : null;
  }

  async enter(id, now) {
    this.expirePermits(now);
    const row = this.ctx.storage.sql.exec('SELECT * FROM tickets WHERE id = ?', id).toArray()[0];
    if (!row) return { status: 'not_found' };
    if (row.status === 'admitted') {
      this.ctx.storage.sql.exec(
        `UPDATE tickets SET status = 'entered', entered_at = ?, updated_at = ? WHERE id = ?`,
        now, now, id,
      );
      this.increment('entered', 1);
      const entered = this.ctx.storage.sql.exec('SELECT * FROM tickets WHERE id = ?', id).one();
      return { status: 'entered', ticket: this.publicTicket(entered) };
    }
    return { status: row.status, ticket: this.publicTicket(row) };
  }

  async cancel(id, now) {
    this.expirePermits(now);
    const sql = this.ctx.storage.sql;
    const row = sql.exec('SELECT * FROM tickets WHERE id = ?', id).toArray()[0];
    if (!row) return { status: 'not_found' };
    if (row.status === 'waiting') {
      sql.exec(
        `UPDATE tickets SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'waiting'`,
        now, id,
      );
      this.increment('cancelled', 1);
      const ticket = sql.exec('SELECT * FROM tickets WHERE id = ?', id).one();
      await this.scheduleNext(now);
      return { status: 'cancelled', ticket: this.publicTicket(ticket) };
    }
    if (row.status !== 'cancelled' && row.status !== 'expired') {
      return { status: 'conflict', ticket: this.publicTicket(row) };
    }
    return { status: row.status, ticket: this.publicTicket(row) };
  }

  async getState(now) {
    this.expirePermits(now);
    const sql = this.ctx.storage.sql;
    const configRows = sql.exec('SELECT name, value FROM config').toArray();
    const config = Object.fromEntries(configRows.map((row) => [row.name, ['paused', 'accepting'].includes(row.name) ? Boolean(row.value) : row.value]));
    const count = (status) => sql.exec('SELECT COUNT(*) AS count FROM tickets WHERE status = ?', status).one().count;
    const waiting = count('waiting');
    const admitted = count('admitted');
    const entered = this.counter('entered');
    const queue = sql.exec(
      `SELECT created_at FROM tickets WHERE status = 'waiting' ORDER BY sequence LIMIT 20`,
    ).toArray().map((row, index) => ({ position: index + 1, joinedAt: row.created_at }));
    const oldestWaitingSince = queue[0]?.joinedAt;
    const requests = this.counter('requests');
    return {
      storage: 'cloudflare-durable-objects',
      config,
      metrics: {
        waiting,
        oldestWaitingSeconds: Number.isSafeInteger(oldestWaitingSince)
          ? Math.floor(Math.max(0, now - oldestWaitingSince) / 1000)
          : 0,
        rejectedFull: this.counter('rejected_full'),
        rejectedClosed: this.counter('rejected_closed'),
        admitted,
        entered,
        expired: this.counter('expired'),
        cancelled: this.counter('cancelled'),
        total: this.counter('total'),
        occupied: admitted + entered,
        requests,
        errors: this.counter('errors'),
        averageLatencyMs: requests ? Math.round(this.counter('latency_total_ms') / requests) : 0,
      },
      queue,
    };
  }

  expirePermits(now) {
    const sql = this.ctx.storage.sql;
    const expired = sql.exec(
      `SELECT id FROM tickets WHERE status = 'admitted' AND permit_expires_at <= ?`, now,
    ).toArray();
    for (const ticket of expired) {
      sql.exec(
        `UPDATE tickets SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'admitted'`,
        now, ticket.id,
      );
      this.increment('expired', 1);
    }
    const waitingTimeoutSeconds = sql.exec(
      `SELECT value FROM config WHERE name = 'waitingTimeoutSeconds'`,
    ).one().value;
    const inactiveCutoff = now - waitingTimeoutSeconds * 1000;
    const inactiveCount = sql.exec(
      `SELECT COUNT(*) AS count FROM tickets WHERE status = 'waiting' AND updated_at <= ?`, inactiveCutoff,
    ).one().count;
    if (inactiveCount > 0) {
      sql.exec(
        `UPDATE tickets SET status = 'expired', updated_at = ? WHERE status = 'waiting' AND updated_at <= ?`,
        now, inactiveCutoff,
      );
      this.increment('expired', inactiveCount);
    }
  }

  async pruneTerminalTickets(now) {
    if (now < this.nextTerminalCleanupAt) return;
    const sql = this.ctx.storage.sql;
    const cutoff = now - this.terminalRetentionMs;
    const candidates = sql.exec(
      `SELECT id FROM tickets WHERE status IN ('entered', 'expired', 'cancelled') AND updated_at <= ?
       ORDER BY updated_at LIMIT ?`,
      cutoff, TERMINAL_CLEANUP_BATCH_SIZE + 1,
    ).toArray();
    if (candidates.length === 0) {
      this.nextTerminalCleanupAt = now + TERMINAL_CLEANUP_INTERVAL_MS;
      return;
    }
    sql.exec(
      `DELETE FROM clients WHERE ticket_id IN (
         SELECT id FROM tickets WHERE status IN ('entered', 'expired', 'cancelled') AND updated_at <= ?
         ORDER BY updated_at LIMIT ?
       )`,
      cutoff, TERMINAL_CLEANUP_BATCH_SIZE,
    );
    sql.exec(
      `DELETE FROM tickets WHERE id IN (
         SELECT id FROM tickets WHERE status IN ('entered', 'expired', 'cancelled') AND updated_at <= ?
         ORDER BY updated_at LIMIT ?
       )`,
      cutoff, TERMINAL_CLEANUP_BATCH_SIZE,
    );
    this.nextTerminalCleanupAt = now + (candidates.length > TERMINAL_CLEANUP_BATCH_SIZE ? 1000 : TERMINAL_CLEANUP_INTERVAL_MS);
  }

  admitWaiting(now) {
    this.expirePermits(now);
    const sql = this.ctx.storage.sql;
    const config = Object.fromEntries(sql.exec('SELECT name, value FROM config').toArray().map((row) => [row.name, ['paused', 'accepting'].includes(row.name) ? Boolean(row.value) : row.value]));
    if (config.paused) return 0;
    const window = Math.floor(now / 1000);
    if (this.counter('admission_window') !== window) {
      sql.exec(`UPDATE counters SET value = ? WHERE name = 'admission_window'`, window);
      sql.exec(`UPDATE counters SET value = 0 WHERE name = 'admission_count'`);
    }
    const rateRoom = Math.max(0, config.admissionsPerSecond - this.counter('admission_count'));
    const admitted = sql.exec(`SELECT COUNT(*) AS count FROM tickets WHERE status = 'admitted'`).one().count;
    const occupied = admitted + this.counter('entered');
    const waiting = sql.exec(
      `SELECT sequence, id FROM tickets WHERE status = 'waiting' ORDER BY sequence LIMIT ?`,
      Math.min(rateRoom, Math.max(0, config.capacity - occupied)),
    ).toArray();
    for (const ticket of waiting) {
      sql.exec(
        `UPDATE tickets SET status = 'admitted', admitted_at = ?, updated_at = ?, permit_expires_at = ? WHERE id = ? AND status = 'waiting'`,
        now, now, now + config.permitTtlSeconds * 1000, ticket.id,
      );
    }
    this.increment('admission_count', waiting.length);
    return waiting.length;
  }

  async scheduleNext(now) {
    const sql = this.ctx.storage.sql;
    const config = Object.fromEntries(sql.exec('SELECT name, value FROM config').toArray().map((row) => [row.name, ['paused', 'accepting'].includes(row.name) ? Boolean(row.value) : row.value]));
    const waiting = sql.exec(`SELECT COUNT(*) AS count FROM tickets WHERE status = 'waiting'`).one().count;
    const admitted = sql.exec(`SELECT COUNT(*) AS count FROM tickets WHERE status = 'admitted'`).one().count;
    const entered = this.counter('entered');
    let dueAt = null;
    if (waiting > 0 && config.paused) {
      if (admitted > 0) dueAt = sql.exec(
        `SELECT MIN(permit_expires_at) AS next FROM tickets WHERE status = 'admitted'`,
      ).one().next;
    } else if (waiting > 0) {
      if (config.capacity > admitted + entered) dueAt = now + 1000;
      else if (admitted > 0) dueAt = sql.exec(
        `SELECT MIN(permit_expires_at) AS next FROM tickets WHERE status = 'admitted'`,
      ).one().next;
    } else if (admitted > 0) {
      dueAt = sql.exec(`SELECT MIN(permit_expires_at) AS next FROM tickets WHERE status = 'admitted'`).one().next;
    }
    if (waiting > 0) {
      const lastActivity = sql.exec(
        `SELECT MIN(updated_at) AS oldest FROM tickets WHERE status = 'waiting'`,
      ).one().oldest;
      const expiration = lastActivity + config.waitingTimeoutSeconds * 1000;
      const expirationCheck = expiration <= now ? now + 1000 : expiration;
      dueAt = dueAt === null ? expirationCheck : Math.min(dueAt, expirationCheck);
    }
    if (dueAt === null) {
      if (await this.ctx.storage.getAlarm() !== null) await this.ctx.storage.deleteAlarm();
      return;
    }
    const currentAlarm = await this.ctx.storage.getAlarm();
    if (currentAlarm === null || dueAt < currentAlarm) await this.ctx.storage.setAlarm(dueAt);
  }

  async alarm() {
    await this.ready;
    const now = Date.now();
    this.admitWaiting(now);
    await this.scheduleNext(Date.now());
  }

  publicTicket(row) {
    let position = null;
    if (row.status === 'waiting') {
      position = this.ctx.storage.sql.exec(
        `SELECT COUNT(*) AS count FROM tickets WHERE status = 'waiting' AND sequence <= ?`, row.sequence,
      ).one().count;
    }
    return {
      id: row.id,
      status: row.status,
      position,
      joinedAt: row.created_at,
      admittedAt: row.admitted_at ?? null,
      enteredAt: row.entered_at ?? null,
      permitExpiresAt: row.permit_expires_at ?? null,
    };
  }

  counter(name) {
    return this.ctx.storage.sql.exec('SELECT value FROM counters WHERE name = ?', name).one().value;
  }

  increment(name, value) {
    this.ctx.storage.sql.exec('UPDATE counters SET value = value + ? WHERE name = ?', value, name);
  }
}

async function readJson(request) {
  const contentType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    await cancelRequestBody(request);
    throw new UnsupportedMediaTypeError('El content-type debe ser application/json.');
  }
  if (Number(request.headers.get('content-length')) > MAX_JSON_BODY_BYTES) {
    await cancelRequestBody(request);
    throw new ClientInputError('El cuerpo de la solicitud es demasiado grande.');
  }
  let text = '';
  const reader = request.body?.getReader();
  if (reader) {
    const decoder = new TextDecoder();
    let bytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_JSON_BODY_BYTES) {
          await reader.cancel().catch(() => {});
          throw new ClientInputError('El cuerpo de la solicitud es demasiado grande.');
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  }
  let value;
  try {
    value = JSON.parse(text || '{}');
  } catch {
    throw new ClientInputError('El cuerpo debe ser JSON válido.');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ClientInputError('El cuerpo debe ser un objeto JSON.');
  }
  return value;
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

function eventIsAllowed(eventId, env) {
  const defaultEventId = env.EVENT_ID || 'demo';
  if (env.ALLOWED_EVENT_IDS === undefined || eventId === defaultEventId) return true;
  return env.ALLOWED_EVENT_IDS.split(',').map((rule) => rule.trim()).filter(Boolean)
    .some((rule) => rule.endsWith('*')
      ? eventId.startsWith(rule.slice(0, -1))
      : eventId === rule);
}

function hasValidAdminToken(request, expectedToken, required) {
  if (!expectedToken?.trim()) return !required;
  const suppliedToken = request.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1];
  if (!suppliedToken) return false;
  const encoder = new TextEncoder();
  const expected = encoder.encode(expectedToken.trim());
  const supplied = encoder.encode(suppliedToken);
  if (expected.length !== supplied.length) return false;
  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) difference |= expected[index] ^ supplied[index];
  return difference === 0;
}

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
