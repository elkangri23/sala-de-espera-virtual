import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { MemoryStore } from './store-memory.js';

const root = fileURLToPath(new URL('../public/', import.meta.url));
const port = positiveInt(process.env.PORT, 3000);
const defaultConfig = {
  capacity: positiveInt(process.env.CAPACITY, 10),
  admissionsPerSecond: positiveInt(process.env.ADMISSIONS_PER_SECOND, 2),
  permitTtlSeconds: positiveInt(process.env.PERMIT_TTL_SECONDS, 30),
};

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

class ClientInputError extends Error {}

async function createStore() {
  const storage = process.env.STORAGE ?? 'memory';
  if (storage === 'memory') return new MemoryStore(defaultConfig);
  if (storage !== 'redis') throw new Error('STORAGE debe ser memory o redis.');
  const eventId = process.env.EVENT_ID ?? 'demo';
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(eventId)) throw new Error('EVENT_ID solo puede contener letras, números, punto, guion y guion bajo (máximo 64 caracteres).');
  const { RedisStore } = await import('./store-redis.js');
  return new RedisStore({ url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6380', eventId, defaultConfig });
}

async function readJson(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 16_384) throw new ClientInputError('El cuerpo de la solicitud es demasiado grande.');
  }
  try {
    return JSON.parse(body || '{}');
  } catch {
    throw new ClientInputError('El cuerpo debe ser JSON válido.');
  }
}

async function serveStatic(pathname, response) {
  let requested;
  try {
    requested = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  } catch {
    response.writeHead(404).end('No encontrado');
    return;
  }
  const file = normalize(join(root, requested));
  if (!file.startsWith(root)) {
    response.writeHead(404).end('No encontrado');
    return;
  }
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error('No es un archivo');
    const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
    response.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
    createReadStream(file).pipe(response);
  } catch {
    response.writeHead(404).end('No encontrado');
  }
}

async function start() {
  const store = await createStore();
  await store.connect();
  let admissionRunning = false;
  const admissionTimer = setInterval(async () => {
    if (admissionRunning) return;
    admissionRunning = true;
    try {
      await store.processAdmissions(Date.now());
    } catch (error) {
      console.error('No se pudo procesar la cola:', error.message);
    } finally {
      admissionRunning = false;
    }
  }, 1000);
  admissionTimer.unref();

  const server = createServer(async (request, response) => {
    const startedAt = performance.now();
    const pathname = new URL(request.url, 'http://localhost').pathname;
    if (!pathname.startsWith('/api/')) {
      await serveStatic(pathname, response);
      return;
    }

    let responseStatus = 200;
    const sendJson = (status, value) => {
      responseStatus = status;
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(value));
    };

    try {
      if (request.method === 'GET' && pathname === '/api/state') {
        sendJson(200, await store.getState(Date.now()));
      } else if (request.method === 'POST' && pathname === '/api/join') {
        const { clientId } = await readJson(request);
        if (typeof clientId !== 'string' || clientId.length < 8 || clientId.length > 100) {
          sendJson(400, { error: 'clientId debe tener entre 8 y 100 caracteres.' });
        } else {
          sendJson(200, await store.join(clientId, Date.now(), randomUUID()));
        }
      } else if (request.method === 'GET' && pathname.startsWith('/api/tickets/')) {
        const ticket = await store.getTicket(pathname.split('/').at(-1), Date.now());
        if (!ticket) sendJson(404, { error: 'No existe ese turno.' });
        else sendJson(200, ticket);
      } else if (request.method === 'POST' && pathname.startsWith('/api/tickets/') && pathname.endsWith('/enter')) {
        const id = pathname.split('/').at(-2);
        const result = await store.enter(id, Date.now());
        if (result.status === 'not_found') sendJson(404, { error: 'No existe ese turno.' });
        else if (result.status === 'entered' || result.status === 'admitted') sendJson(200, result.ticket);
        else sendJson(409, {
          error: 'El turno todavía no está admitido o el permiso ha caducado.',
          ticket: await store.getTicket(id, Date.now()),
        });
      } else if (request.method === 'PATCH' && pathname === '/api/settings') {
        const body = await readJson(request);
        const values = {};
        for (const key of ['capacity', 'admissionsPerSecond', 'permitTtlSeconds']) {
          if (body[key] !== undefined) {
            const value = Number(body[key]);
            if (!Number.isInteger(value) || value < 1 || value > 10_000) {
              sendJson(400, { error: `${key} debe ser un entero entre 1 y 10000.` });
              return;
            }
            values[key] = value;
          }
        }
        sendJson(200, await store.updateSettings(values));
      } else if (request.method === 'GET' && pathname === '/api/health') {
        sendJson(200, await store.health());
      } else {
        sendJson(404, { error: 'Ruta no encontrada.' });
      }
    } catch (error) {
      if (!response.headersSent) {
        const clientError = error instanceof ClientInputError;
        if (!clientError) console.error('Error en la API:', error.message);
        sendJson(clientError ? 400 : 503, {
          error: clientError ? error.message : 'El servicio no está disponible temporalmente.',
        });
      }
      else response.destroy(error);
    } finally {
      try {
        await store.recordRequest(responseStatus, performance.now() - startedAt);
      } catch (error) {
        console.error('No se pudo guardar la métrica:', error.message);
      }
    }
  });

  const close = async () => {
    clearInterval(admissionTimer);
    server.close(async () => {
      await store.close();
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
