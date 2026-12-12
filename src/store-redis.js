import { createClient } from 'redis';
import { DEFAULT_TERMINAL_RETENTION_DAYS, terminalRetentionMilliseconds } from './retention.js';
import { CapacityConflictError, WaitingLimitConflictError } from './settings-validation.js';

const DEFAULT_TERMINAL_RETENTION_MS = terminalRetentionMilliseconds(DEFAULT_TERMINAL_RETENTION_DAYS);
const TERMINAL_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const ACTIVITY_HEARTBEAT_INTERVAL_MS = 30_000;

const MIGRATE_WAITING_ACTIVITY = `
local result = redis.call('HSCAN', KEYS[1], ARGV[1], 'COUNT', 1000)
local cursor = result[1]
local entries = result[2]
for index = 1, #entries, 2 do
  local id = entries[index]
  local ticket = cjson.decode(entries[index + 1])
  if ticket.status == 'waiting' and not redis.call('ZSCORE', KEYS[2], id) then
    redis.call('ZADD', KEYS[2], tonumber(ticket.updatedAt or ticket.createdAt), id)
  end
end
if cursor == '0' then redis.call('SET', KEYS[3], '1') end
return cursor
`;

const EXPIRE_PERMITS = `
local now = tonumber(ARGV[1])
local expired = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', now)
for _, id in ipairs(expired) do
  local raw = redis.call('HGET', KEYS[2], id)
  if raw then
    local ticket = cjson.decode(raw)
    if ticket.status == 'admitted' and tonumber(ticket.permitExpiresAt) <= now then
      ticket.status = 'expired'
      ticket.updatedAt = now
      redis.call('HSET', KEYS[2], id, cjson.encode(ticket))
      redis.call('HINCRBY', KEYS[3], 'admitted', -1)
      redis.call('HINCRBY', KEYS[3], 'expired', 1)
    end
  end
  redis.call('ZREM', KEYS[1], id)
end
local waitingTimeoutSeconds = tonumber(redis.call('HGET', KEYS[7], 'waitingTimeoutSeconds') or '900')
local cutoff = now - waitingTimeoutSeconds * 1000
local inactive = redis.call('ZRANGEBYSCORE', KEYS[5], '-inf', cutoff)
for _, id in ipairs(inactive) do
  local raw = redis.call('HGET', KEYS[2], id)
  if raw then
    local ticket = cjson.decode(raw)
    if ticket.status == 'waiting' then
      local activityAt = tonumber(ticket.updatedAt or ticket.createdAt)
      redis.call('ZREM', KEYS[5], id)
      if activityAt <= cutoff then
        ticket.status = 'expired'
        ticket.updatedAt = now
        redis.call('HSET', KEYS[2], id, cjson.encode(ticket))
        redis.call('ZREM', KEYS[4], id)
        if redis.call('HGET', KEYS[6], ticket.clientId) == id then redis.call('HDEL', KEYS[6], ticket.clientId) end
        redis.call('HINCRBY', KEYS[3], 'waiting', -1)
        redis.call('HINCRBY', KEYS[3], 'expired', 1)
      else
        redis.call('ZADD', KEYS[5], activityAt, id)
      end
    else
      redis.call('ZREM', KEYS[4], id)
      redis.call('ZREM', KEYS[5], id)
    end
  else
    redis.call('ZREM', KEYS[4], id)
    redis.call('ZREM', KEYS[5], id)
  end
end
return #expired + #inactive
`;

const JOIN_TICKET = `
local existing = redis.call('HGET', KEYS[2], ARGV[1])
if existing then
  local raw = redis.call('HGET', KEYS[1], existing)
  if raw then
    local ticket = cjson.decode(raw)
    if ticket.status ~= 'expired' and ticket.status ~= 'cancelled' then
      local now = tonumber(ARGV[3])
      if ticket.status == 'waiting' and now - tonumber(ticket.updatedAt or ticket.createdAt) >= tonumber(ARGV[4]) then
        ticket.updatedAt = now
        raw = cjson.encode(ticket)
        redis.call('HSET', KEYS[1], existing, raw)
        redis.call('ZADD', KEYS[7], now, existing)
      end
      return raw
    end
  end
end
if redis.call('HGET', KEYS[6], 'accepting') == 'false' then
  redis.call('HINCRBY', KEYS[5], 'rejectedClosed', 1)
  return 'closed'
end
local maxWaiting = tonumber(redis.call('HGET', KEYS[6], 'maxWaitingTickets') or '10000')
if redis.call('ZCARD', KEYS[4]) >= maxWaiting then
  redis.call('HINCRBY', KEYS[5], 'rejectedFull', 1)
  return 'full'
end
local sequence = redis.call('INCR', KEYS[3])
local ticket = {
  id = ARGV[2], clientId = ARGV[1], sequence = sequence,
  status = 'waiting', createdAt = tonumber(ARGV[3]), updatedAt = tonumber(ARGV[3])
}
local raw = cjson.encode(ticket)
redis.call('HSET', KEYS[1], ticket.id, raw)
redis.call('HSET', KEYS[2], ARGV[1], ticket.id)
redis.call('ZADD', KEYS[4], sequence, ticket.id)
redis.call('ZADD', KEYS[7], tonumber(ARGV[3]), ticket.id)
redis.call('HINCRBY', KEYS[5], 'waiting', 1)
redis.call('HINCRBY', KEYS[5], 'total', 1)
return raw
`;

const CANCEL_TICKET = `
local raw = redis.call('HGET', KEYS[1], ARGV[1])
if not raw then return {'not_found', ''} end
local ticket = cjson.decode(raw)
if ticket.status == 'waiting' then
  ticket.status = 'cancelled'
  ticket.updatedAt = tonumber(ARGV[2])
  raw = cjson.encode(ticket)
  redis.call('HSET', KEYS[1], ARGV[1], raw)
  redis.call('ZREM', KEYS[2], ARGV[1])
  redis.call('ZREM', KEYS[3], ARGV[1])
  redis.call('HINCRBY', KEYS[4], 'waiting', -1)
  redis.call('HINCRBY', KEYS[4], 'cancelled', 1)
elseif ticket.status ~= 'cancelled' and ticket.status ~= 'expired' then
  return {'conflict', raw}
end
return {ticket.status, raw}
`;

const GET_TICKET = `
local raw = redis.call('HGET', KEYS[1], ARGV[1])
if not raw then return '' end
local ticket = cjson.decode(raw)
local now = tonumber(ARGV[2])
if ticket.status == 'waiting' and now - tonumber(ticket.updatedAt or ticket.createdAt) >= tonumber(ARGV[3]) then
  ticket.updatedAt = now
  raw = cjson.encode(ticket)
  redis.call('HSET', KEYS[1], ARGV[1], raw)
  redis.call('ZADD', KEYS[3], now, ARGV[1])
end
return raw
`;

const ADMIT_WAITING = `
-- KEYS: tickets, waiting, permits, entered, config, metrics, rate-window, rate-count, waiting-activity, clients.
-- Expire permits and inactive waiters before calculating capacity and admission rate.
local now = tonumber(ARGV[1])
local expired = redis.call('ZRANGEBYSCORE', KEYS[3], '-inf', now)
for _, id in ipairs(expired) do
  local raw = redis.call('HGET', KEYS[1], id)
  if raw then
    local ticket = cjson.decode(raw)
    if ticket.status == 'admitted' and tonumber(ticket.permitExpiresAt) <= now then
      ticket.status = 'expired'
      ticket.updatedAt = now
      redis.call('HSET', KEYS[1], id, cjson.encode(ticket))
      redis.call('HINCRBY', KEYS[6], 'admitted', -1)
      redis.call('HINCRBY', KEYS[6], 'expired', 1)
    end
  end
  redis.call('ZREM', KEYS[3], id)
end
local waitingTimeoutSeconds = tonumber(redis.call('HGET', KEYS[5], 'waitingTimeoutSeconds') or '900')
local cutoff = now - waitingTimeoutSeconds * 1000
local inactive = redis.call('ZRANGEBYSCORE', KEYS[9], '-inf', cutoff)
for _, id in ipairs(inactive) do
  local raw = redis.call('HGET', KEYS[1], id)
  if raw then
    local ticket = cjson.decode(raw)
    if ticket.status == 'waiting' then
      local activityAt = tonumber(ticket.updatedAt or ticket.createdAt)
      redis.call('ZREM', KEYS[9], id)
      if activityAt <= cutoff then
        ticket.status = 'expired'
        ticket.updatedAt = now
        redis.call('HSET', KEYS[1], id, cjson.encode(ticket))
        redis.call('ZREM', KEYS[2], id)
        if redis.call('HGET', KEYS[10], ticket.clientId) == id then redis.call('HDEL', KEYS[10], ticket.clientId) end
        redis.call('HINCRBY', KEYS[6], 'waiting', -1)
        redis.call('HINCRBY', KEYS[6], 'expired', 1)
      else
        redis.call('ZADD', KEYS[9], activityAt, id)
      end
    else
      redis.call('ZREM', KEYS[2], id)
      redis.call('ZREM', KEYS[9], id)
    end
  else
    redis.call('ZREM', KEYS[2], id)
    redis.call('ZREM', KEYS[9], id)
  end
end
if redis.call('HGET', KEYS[5], 'paused') == 'true' then return 0 end
local capacity = tonumber(redis.call('HGET', KEYS[5], 'capacity') or '10')
local rate = tonumber(redis.call('HGET', KEYS[5], 'admissionsPerSecond') or '2')
local ttl = tonumber(redis.call('HGET', KEYS[5], 'permitTtlSeconds') or '30')
local window = math.floor(now / 1000)
local savedWindow = tonumber(redis.call('GET', KEYS[7]) or '-1')
if savedWindow ~= window then
  redis.call('SET', KEYS[7], window, 'EX', 2)
  redis.call('SET', KEYS[8], 0, 'EX', 2)
end
local admittedThisSecond = tonumber(redis.call('GET', KEYS[8]) or '0')
local entered = tonumber(redis.call('HGET', KEYS[6], 'entered') or '0')
local occupied = redis.call('ZCARD', KEYS[3]) + entered
local count = math.min(math.max(0, capacity - occupied), math.max(0, rate - admittedThisSecond), redis.call('ZCARD', KEYS[2]))
if count <= 0 then return 0 end
local ids = redis.call('ZRANGE', KEYS[2], 0, count - 1)
local admittedCount = 0
for _, id in ipairs(ids) do
  local raw = redis.call('HGET', KEYS[1], id)
  if raw then
    local ticket = cjson.decode(raw)
    if ticket.status == 'waiting' then
      local expires = now + ttl * 1000
      ticket.status = 'admitted'
      ticket.updatedAt = now
      ticket.admittedAt = now
      ticket.permitExpiresAt = expires
      redis.call('HSET', KEYS[1], id, cjson.encode(ticket))
      redis.call('ZREM', KEYS[2], id)
      redis.call('ZREM', KEYS[9], id)
      redis.call('ZADD', KEYS[3], expires, id)
      redis.call('HINCRBY', KEYS[6], 'waiting', -1)
      redis.call('HINCRBY', KEYS[6], 'admitted', 1)
      admittedCount = admittedCount + 1
    else
      redis.call('ZREM', KEYS[2], id)
      redis.call('ZREM', KEYS[9], id)
    end
  else
    redis.call('ZREM', KEYS[2], id)
    redis.call('ZREM', KEYS[9], id)
  end
end
if admittedCount > 0 then redis.call('INCRBY', KEYS[8], admittedCount) end
return admittedCount
`;

const ENTER_TICKET = `
local now = tonumber(ARGV[2])
local expired = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', now)
for _, expiredId in ipairs(expired) do
  local expiredRaw = redis.call('HGET', KEYS[1], expiredId)
  if expiredRaw then
    local expiredTicket = cjson.decode(expiredRaw)
    if expiredTicket.status == 'admitted' and tonumber(expiredTicket.permitExpiresAt) <= now then
      expiredTicket.status = 'expired'
      expiredTicket.updatedAt = now
      redis.call('HSET', KEYS[1], expiredId, cjson.encode(expiredTicket))
      redis.call('HINCRBY', KEYS[4], 'admitted', -1)
      redis.call('HINCRBY', KEYS[4], 'expired', 1)
    end
  end
  redis.call('ZREM', KEYS[2], expiredId)
end
local raw = redis.call('HGET', KEYS[1], ARGV[1])
if not raw then return {'not_found', ''} end
local ticket = cjson.decode(raw)
if ticket.status == 'admitted' then
  ticket.status = 'entered'
  ticket.updatedAt = now
  ticket.enteredAt = now
  raw = cjson.encode(ticket)
  redis.call('HSET', KEYS[1], ARGV[1], raw)
  redis.call('ZREM', KEYS[2], ARGV[1])
  redis.call('ZADD', KEYS[3], now, ARGV[1])
  redis.call('HINCRBY', KEYS[4], 'admitted', -1)
  redis.call('HINCRBY', KEYS[4], 'entered', 1)
end
return {ticket.status, raw}
`;

const CLEAN_TERMINAL_TICKETS = `
local cursor = redis.call('GET', KEYS[6]) or '0'
local result = redis.call('HSCAN', KEYS[1], cursor, 'COUNT', 500)
local nextCursor = result[1]
local entries = result[2]
local removed = 0
local cutoff = tonumber(ARGV[1])
for index = 1, #entries, 2 do
  local id = entries[index]
  local ticket = cjson.decode(entries[index + 1])
  if (ticket.status == 'entered' or ticket.status == 'expired' or ticket.status == 'cancelled') and tonumber(ticket.updatedAt) <= cutoff then
    if redis.call('HGET', KEYS[2], ticket.clientId) == id then redis.call('HDEL', KEYS[2], ticket.clientId) end
    redis.call('HDEL', KEYS[1], id)
    redis.call('ZREM', KEYS[3], id)
    redis.call('ZREM', KEYS[4], id)
    redis.call('ZREM', KEYS[5], id)
    redis.call('ZREM', KEYS[7], id)
    removed = removed + 1
  end
end
redis.call('SET', KEYS[6], nextCursor)
return {nextCursor, removed}
`;

const RESET_ACTIVITY = `
for index = 1, #KEYS - 1 do redis.call('DEL', KEYS[index]) end
redis.call('DEL', KEYS[#KEYS])
redis.call('HSET', KEYS[#KEYS],
  'waiting', 0, 'admitted', 0, 'entered', 0, 'expired', 0, 'cancelled', 0,
  'total', 0, 'rejectedFull', 0, 'rejectedClosed', 0, 'requests', 0, 'errors', 0, 'latencyTotalMs', 0)
return 1
`;

const UPDATE_SETTINGS = `
local values = cjson.decode(ARGV[1])
if values.capacity then
  local occupied = redis.call('ZCARD', KEYS[2]) + tonumber(redis.call('HGET', KEYS[3], 'entered') or '0')
  if tonumber(values.capacity) < occupied then return {'capacity_conflict', tostring(occupied)} end
end
if values.maxWaitingTickets then
  local waiting = redis.call('ZCARD', KEYS[4])
  if tonumber(values.maxWaitingTickets) < waiting then return {'waiting_limit_conflict', tostring(waiting)} end
end
for key, value in pairs(values) do
  redis.call('HSET', KEYS[1], key, tostring(value))
end
return {'ok', '0'}
`;

export class RedisStore {
  constructor({ url, eventId, defaultConfig, terminalRetentionMs = DEFAULT_TERMINAL_RETENTION_MS }) {
    this.client = createClient({ url });
    this.client.on('error', (error) => console.error('Redis:', error.message));
    this.prefix = `sala-espera:${eventId}`;
    this.keys = {
      tickets: `${this.prefix}:tickets`,
      clients: `${this.prefix}:clients`,
      sequence: `${this.prefix}:sequence`,
      waiting: `${this.prefix}:waiting`,
      waitingActivity: `${this.prefix}:waiting-activity`,
      waitingActivityReady: `${this.prefix}:waiting-activity-ready`,
      permits: `${this.prefix}:permits`,
      entered: `${this.prefix}:entered`,
      config: `${this.prefix}:config`,
      metrics: `${this.prefix}:metrics`,
      rateWindow: `${this.prefix}:rate-window`,
      rateCount: `${this.prefix}:rate-count`,
      cleanupCursor: `${this.prefix}:cleanup-cursor`,
    };
    this.defaultConfig = defaultConfig;
    this.terminalRetentionMs = terminalRetentionMs;
    this.nextTerminalCleanupAt = 0;
  }

  async connect() {
    await this.client.connect();
    for (const [key, value] of Object.entries(this.defaultConfig)) {
      await this.client.hSetNX(this.keys.config, key, String(value));
    }
    if (!await this.client.exists(this.keys.waitingActivityReady)) {
      let cursor = '0';
      do {
        cursor = String(await this.client.eval(MIGRATE_WAITING_ACTIVITY, {
          keys: [this.keys.tickets, this.keys.waitingActivity, this.keys.waitingActivityReady],
          arguments: [cursor],
        }));
      } while (cursor !== '0');
    }
    for (const key of ['waiting', 'admitted', 'entered', 'expired', 'cancelled', 'total', 'rejectedFull', 'rejectedClosed', 'requests', 'errors', 'latencyTotalMs']) {
      await this.client.hSetNX(this.keys.metrics, key, '0');
    }
  }

  async close() {
    this.client.destroy();
  }

  async health() {
    await this.client.ping();
    return { status: 'ok', storage: 'redis' };
  }

  async join(clientId, now, id) {
    await this.expirePermits(now);
    const raw = await this.client.eval(JOIN_TICKET, {
      keys: [this.keys.tickets, this.keys.clients, this.keys.sequence, this.keys.waiting, this.keys.metrics, this.keys.config, this.keys.waitingActivity],
      arguments: [clientId, id, String(now), String(ACTIVITY_HEARTBEAT_INTERVAL_MS)],
    });
    if (raw === 'closed') return { joinError: 'closed' };
    if (raw === 'full') return { joinError: 'full' };
    const ticket = JSON.parse(raw);
    const rank = ticket.status === 'waiting' ? await this.client.zRank(this.keys.waiting, ticket.id) : null;
    const position = rank === null ? null : rank + 1;
    return publicTicket(ticket, position);
  }

  async expirePermits(now) {
    return this.client.eval(EXPIRE_PERMITS, {
      keys: [this.keys.permits, this.keys.tickets, this.keys.metrics, this.keys.waiting, this.keys.waitingActivity, this.keys.clients, this.keys.config],
      arguments: [String(now)],
    });
  }

  async getTicket(id, now) {
    await this.expirePermits(now);
    const raw = await this.client.eval(GET_TICKET, {
      keys: [this.keys.tickets, this.keys.waiting, this.keys.waitingActivity],
      arguments: [id, String(now), String(ACTIVITY_HEARTBEAT_INTERVAL_MS)],
    });
    if (!raw) return null;
    const ticket = JSON.parse(raw);
    const rank = ticket.status === 'waiting' ? await this.client.zRank(this.keys.waiting, id) : null;
    return publicTicket(ticket, rank === null ? null : rank + 1);
  }

  async enter(id, now) {
    await this.expirePermits(now);
    const [status, raw] = await this.client.eval(ENTER_TICKET, {
      keys: [this.keys.tickets, this.keys.permits, this.keys.entered, this.keys.metrics],
      arguments: [id, String(now)],
    });
    if (status === 'not_found') return { status };
    return { status, ticket: publicTicket(JSON.parse(raw), null) };
  }

  async cancel(id, now) {
    await this.expirePermits(now);
    const [status, raw] = await this.client.eval(CANCEL_TICKET, {
      keys: [this.keys.tickets, this.keys.waiting, this.keys.waitingActivity, this.keys.metrics],
      arguments: [id, String(now)],
    });
    if (status === 'not_found') return { status };
    return { status, ticket: publicTicket(JSON.parse(raw), null) };
  }

  async updateSettings(values) {
    await this.expirePermits(Date.now());
    const [status, occupied] = await this.client.eval(UPDATE_SETTINGS, {
      keys: [this.keys.config, this.keys.permits, this.keys.metrics, this.keys.waiting],
      arguments: [JSON.stringify(values)],
    });
    if (status === 'capacity_conflict') throw new CapacityConflictError(values.capacity, Number(occupied));
    if (status === 'waiting_limit_conflict') throw new WaitingLimitConflictError(values.maxWaitingTickets, Number(occupied));
    return this.getState(Date.now());
  }

  async reset() {
    await this.client.eval(RESET_ACTIVITY, {
      keys: [this.keys.tickets, this.keys.clients, this.keys.sequence, this.keys.waiting, this.keys.waitingActivity, this.keys.permits,
        this.keys.entered, this.keys.rateWindow, this.keys.rateCount, this.keys.cleanupCursor, this.keys.metrics],
      arguments: [],
    });
    this.nextTerminalCleanupAt = 0;
    return this.getState(Date.now());
  }

  async processAdmissions(now) {
    const admitted = await this.client.eval(ADMIT_WAITING, {
      keys: [this.keys.tickets, this.keys.waiting, this.keys.permits, this.keys.entered, this.keys.config, this.keys.metrics, this.keys.rateWindow, this.keys.rateCount, this.keys.waitingActivity, this.keys.clients],
      arguments: [String(now)],
    });
    if (now >= this.nextTerminalCleanupAt) {
      const [cursor] = await this.client.eval(CLEAN_TERMINAL_TICKETS, {
        keys: [this.keys.tickets, this.keys.clients, this.keys.waiting, this.keys.permits, this.keys.entered, this.keys.cleanupCursor, this.keys.waitingActivity],
        arguments: [String(now - this.terminalRetentionMs)],
      });
      this.nextTerminalCleanupAt = now + (String(cursor) === '0' ? TERMINAL_CLEANUP_INTERVAL_MS : 1000);
    }
    return admitted;
  }

  async getState(now) {
    await this.expirePermits(now);
    const [config, waitingCount, admitted, entered, expired, rejectedFull, rejectedClosed, total, requests, errors, latencyTotalMs, cancelled, queuedIds] = await this.client.multi()
      .hGetAll(this.keys.config)
      .zCard(this.keys.waiting)
      .zCard(this.keys.permits)
      .hGet(this.keys.metrics, 'entered')
      .hGet(this.keys.metrics, 'expired')
      .hGet(this.keys.metrics, 'rejectedFull')
      .hGet(this.keys.metrics, 'rejectedClosed')
      .hGet(this.keys.metrics, 'total')
      .hGet(this.keys.metrics, 'requests')
      .hGet(this.keys.metrics, 'errors')
      .hGet(this.keys.metrics, 'latencyTotalMs')
      .hGet(this.keys.metrics, 'cancelled')
      .zRange(this.keys.waiting, 0, 19)
      .exec();
    const raws = queuedIds.length ? await this.client.hmGet(this.keys.tickets, queuedIds) : [];
    const queue = raws.flatMap((raw, index) => raw ? [{ position: index + 1, joinedAt: JSON.parse(raw).createdAt }] : []);
    const oldestWaitingSince = queue[0]?.joinedAt;
    return {
      storage: 'redis',
      config: Object.fromEntries(Object.entries(config).map(([key, value]) => [key, ['paused', 'accepting'].includes(key) ? value === 'true' : Number(value)])),
      metrics: {
        waiting: waitingCount,
        oldestWaitingSeconds: Number.isFinite(oldestWaitingSince)
          ? Math.floor(Math.max(0, now - oldestWaitingSince) / 1000)
          : 0,
        rejectedFull: Number(rejectedFull ?? 0),
        rejectedClosed: Number(rejectedClosed ?? 0),
        admitted,
        entered: Number(entered ?? 0),
        expired: Number(expired ?? 0),
        cancelled: Number(cancelled ?? 0),
        total: Number(total ?? 0),
        occupied: admitted + Number(entered ?? 0),
        requests: Number(requests ?? 0),
        errors: Number(errors ?? 0),
        averageLatencyMs: Number(requests) ? Math.round(Number(latencyTotalMs) / Number(requests)) : 0,
      },
      queue,
    };
  }

  async recordRequest(status, durationMs) {
    const transaction = this.client.multi()
      .hIncrBy(this.keys.metrics, 'requests', 1)
      .hIncrByFloat(this.keys.metrics, 'latencyTotalMs', String(durationMs));
    if (status >= 400) transaction.hIncrBy(this.keys.metrics, 'errors', 1);
    await transaction.exec();
  }
}

function publicTicket(ticket, position = null) {
  return {
    id: ticket.id,
    status: ticket.status,
    position,
    joinedAt: ticket.createdAt,
    admittedAt: ticket.admittedAt ?? null,
    enteredAt: ticket.enteredAt ?? null,
    permitExpiresAt: ticket.permitExpiresAt ?? null,
  };
}
