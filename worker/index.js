import { DurableObject } from 'cloudflare:workers';

const DEFAULTS = {
  capacity: 10,
  admissionsPerSecond: 2,
  permitTtlSeconds: 30,
};
const CONFIG_ENV = {
  capacity: 'CAPACITY',
  admissionsPerSecond: 'ADMISSIONS_PER_SECOND',
  permitTtlSeconds: 'PERMIT_TTL_SECONDS',
};

class ClientInputError extends Error {}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

    const eventId = env.EVENT_ID || 'demo';
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(eventId)) {
      return Response.json({ error: 'EVENT_ID no es válido.' }, { status: 500 });
    }
    const id = env.QUEUE.idFromName(eventId);
    return env.QUEUE.get(id).fetch(request);
  },
};

export class QueueDurableObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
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
      sql.exec('CREATE TABLE IF NOT EXISTS clients (client_id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL)');
      sql.exec('CREATE TABLE IF NOT EXISTS config (name TEXT PRIMARY KEY, value INTEGER NOT NULL)');
      sql.exec('CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value REAL NOT NULL)');
      for (const [name, fallback] of Object.entries(DEFAULTS)) {
        const value = positiveInt(env[CONFIG_ENV[name]] ?? fallback, fallback);
        sql.exec('INSERT OR IGNORE INTO config (name, value) VALUES (?, ?)', name, value);
      }
      for (const name of ['requests', 'errors', 'latency_total_ms', 'total', 'expired', 'admission_window', 'admission_count']) {
        sql.exec('INSERT OR IGNORE INTO counters (name, value) VALUES (?, 0)', name);
      }
    });
  }

  async fetch(request) {
    await this.ready;
    const startedAt = performance.now();
    const url = new URL(request.url);
    const path = url.pathname;
    let responseStatus = 200;
    const sendJson = (status, data) => {
      responseStatus = status;
      return Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
    };

    try {
      if (request.method === 'GET' && path === '/api/health') {
        return sendJson(200, { status: 'ok', storage: 'cloudflare-durable-objects' });
      }
      if (request.method === 'GET' && path === '/api/state') {
        return sendJson(200, await this.getState(Date.now()));
      }
      if (request.method === 'POST' && path === '/api/join') {
        const { clientId } = await readJson(request);
        if (typeof clientId !== 'string' || clientId.length < 8 || clientId.length > 100) {
          return sendJson(400, { error: 'clientId debe tener entre 8 y 100 caracteres.' });
        }
        return sendJson(200, await this.join(clientId, Date.now()));
      }
      if (request.method === 'GET' && path.startsWith('/api/tickets/')) {
        const ticket = await this.getTicket(path.split('/').at(-1), Date.now());
        return ticket ? sendJson(200, ticket) : sendJson(404, { error: 'No existe ese turno.' });
      }
      if (request.method === 'POST' && path.startsWith('/api/tickets/') && path.endsWith('/enter')) {
        const id = path.split('/').at(-2);
        const result = await this.enter(id, Date.now());
        if (result.status === 'not_found') return sendJson(404, { error: 'No existe ese turno.' });
        if (result.status === 'entered' || result.status === 'admitted') return sendJson(200, result.ticket);
        return sendJson(409, {
          error: 'El turno todavía no está admitido o el permiso ha caducado.',
          ticket: await this.getTicket(id, Date.now()),
        });
      }
      if (request.method === 'PATCH' && path === '/api/settings') {
        const body = await readJson(request);
        const values = {};
        for (const name of Object.keys(DEFAULTS)) {
          if (body[name] === undefined) continue;
          const value = Number(body[name]);
          if (!Number.isInteger(value) || value < 1 || value > 10_000) {
            return sendJson(400, { error: `${name} debe ser un entero entre 1 y 10000.` });
          }
          values[name] = value;
        }
        for (const [name, value] of Object.entries(values)) {
          this.ctx.storage.sql.exec('UPDATE config SET value = ? WHERE name = ?', value, name);
        }
        await this.scheduleNext(Date.now());
        return sendJson(200, await this.getState(Date.now()));
      }
      return sendJson(404, { error: 'Ruta no encontrada.' });
    } catch (error) {
      if (error instanceof ClientInputError) return sendJson(400, { error: error.message });
      console.error('Error en Durable Object:', error.message);
      return sendJson(503, { error: 'El servicio no está disponible temporalmente.' });
    } finally {
      this.increment('requests', 1);
      if (responseStatus >= 400) this.increment('errors', 1);
      this.increment('latency_total_ms', performance.now() - startedAt);
    }
  }

  async join(clientId, now) {
    this.expirePermits(now);
    const existing = this.ctx.storage.sql.exec(
      `SELECT t.* FROM clients c JOIN tickets t ON t.id = c.ticket_id WHERE c.client_id = ?`, clientId,
    ).toArray()[0];
    if (existing && existing.status !== 'expired') {
      await this.scheduleNext(now);
      return this.publicTicket(existing);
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
    const row = this.ctx.storage.sql.exec('SELECT * FROM tickets WHERE id = ?', id).toArray()[0];
    return row ? this.publicTicket(row) : null;
  }

  async enter(id, now) {
    this.expirePermits(now);
    const row = this.ctx.storage.sql.exec('SELECT * FROM tickets WHERE id = ?', id).toArray()[0];
    if (!row) return { status: 'not_found' };
    if (row.status === 'admitted') {
      this.ctx.storage.sql.exec(
        `UPDATE tickets SET status = 'entered', entered_at = ?, updated_at = ?, permit_expires_at = NULL WHERE id = ?`,
        now, now, id,
      );
      const entered = this.ctx.storage.sql.exec('SELECT * FROM tickets WHERE id = ?', id).one();
      return { status: 'entered', ticket: this.publicTicket(entered) };
    }
    return { status: row.status, ticket: this.publicTicket(row) };
  }

  async getState(now) {
    this.expirePermits(now);
    const sql = this.ctx.storage.sql;
    const configRows = sql.exec('SELECT name, value FROM config').toArray();
    const config = Object.fromEntries(configRows.map((row) => [row.name, row.value]));
    const count = (status) => sql.exec('SELECT COUNT(*) AS count FROM tickets WHERE status = ?', status).one().count;
    const waiting = count('waiting');
    const admitted = count('admitted');
    const entered = count('entered');
    const queue = sql.exec(
      `SELECT id, created_at FROM tickets WHERE status = 'waiting' ORDER BY sequence LIMIT 20`,
    ).toArray().map((row, index) => ({ id: row.id, position: index + 1, joinedAt: row.created_at }));
    const requests = this.counter('requests');
    return {
      storage: 'cloudflare-durable-objects',
      config,
      metrics: {
        waiting,
        admitted,
        entered,
        expired: this.counter('expired'),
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
  }

  admitWaiting(now) {
    this.expirePermits(now);
    const sql = this.ctx.storage.sql;
    const config = Object.fromEntries(sql.exec('SELECT name, value FROM config').toArray().map((row) => [row.name, row.value]));
    const window = Math.floor(now / 1000);
    if (this.counter('admission_window') !== window) {
      sql.exec(`UPDATE counters SET value = ? WHERE name = 'admission_window'`, window);
      sql.exec(`UPDATE counters SET value = 0 WHERE name = 'admission_count'`);
    }
    const rateRoom = Math.max(0, config.admissionsPerSecond - this.counter('admission_count'));
    const occupied = sql.exec(
      `SELECT COUNT(*) AS count FROM tickets WHERE status IN ('admitted', 'entered')`,
    ).one().count;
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
    const config = Object.fromEntries(sql.exec('SELECT name, value FROM config').toArray().map((row) => [row.name, row.value]));
    const waiting = sql.exec(`SELECT COUNT(*) AS count FROM tickets WHERE status = 'waiting'`).one().count;
    const admitted = sql.exec(`SELECT COUNT(*) AS count FROM tickets WHERE status = 'admitted'`).one().count;
    const entered = sql.exec(`SELECT COUNT(*) AS count FROM tickets WHERE status = 'entered'`).one().count;
    let dueAt = null;
    if (waiting > 0) {
      if (config.capacity > admitted + entered) dueAt = now + 1000;
      else if (admitted > 0) dueAt = sql.exec(
        `SELECT MIN(permit_expires_at) AS next FROM tickets WHERE status = 'admitted'`,
      ).one().next;
    } else if (admitted > 0) {
      dueAt = sql.exec(`SELECT MIN(permit_expires_at) AS next FROM tickets WHERE status = 'admitted'`).one().next;
    }
    if (dueAt === null) return;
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
  const text = await request.text();
  if (text.length > 16_384) throw new ClientInputError('El cuerpo de la solicitud es demasiado grande.');
  try {
    return JSON.parse(text || '{}');
  } catch {
    throw new ClientInputError('El cuerpo debe ser JSON válido.');
  }
}

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
