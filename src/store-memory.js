import { DEFAULT_TERMINAL_RETENTION_DAYS, terminalRetentionMilliseconds } from './retention.js';
import { CapacityConflictError, WaitingLimitConflictError } from './settings-validation.js';

const DEFAULT_TERMINAL_RETENTION_MS = terminalRetentionMilliseconds(DEFAULT_TERMINAL_RETENTION_DAYS);
const TERMINAL_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const ACTIVITY_HEARTBEAT_INTERVAL_MS = 30_000;

export class MemoryStore {
  constructor(defaultConfig, terminalRetentionMs = DEFAULT_TERMINAL_RETENTION_MS) {
    this.config = { ...defaultConfig };
    this.tickets = new Map();
    this.activeTicketIds = new Set();
    this.waitingTicketIds = new Set();
    this.terminalTicketIds = new Set();
    this.clientTickets = new Map();
    this.metrics = { requests: 0, errors: 0, latencyTotalMs: 0, total: 0, waiting: 0, admitted: 0, rejectedFull: 0, rejectedClosed: 0, expired: 0, cancelled: 0, entered: 0 };
    this.sequence = 1;
    this.admissionWindow = -1;
    this.admittedThisSecond = 0;
    this.lastTerminalCleanupAt = 0;
    this.terminalRetentionMs = terminalRetentionMs;
  }

  async connect() {}

  async close() {}

  async health() {
    return { status: 'ok', storage: 'memory' };
  }

  expirePermits(now) {
    const waitingCutoff = now - this.config.waitingTimeoutSeconds * 1000;
    for (const id of this.activeTicketIds) {
      const ticket = this.tickets.get(id);
      if (!ticket) {
        this.activeTicketIds.delete(id);
        this.waitingTicketIds.delete(id);
        continue;
      }
      if (ticket.status === 'waiting' && ticket.updatedAt <= waitingCutoff) {
        ticket.status = 'expired';
        ticket.updatedAt = now;
        this.metrics.expired += 1;
        this.metrics.waiting -= 1;
        this.activeTicketIds.delete(ticket.id);
        this.waitingTicketIds.delete(ticket.id);
        this.terminalTicketIds.add(ticket.id);
      } else if (ticket.status === 'admitted' && ticket.permitExpiresAt <= now) {
        ticket.status = 'expired';
        ticket.updatedAt = now;
        this.metrics.expired += 1;
        this.metrics.admitted -= 1;
        this.activeTicketIds.delete(ticket.id);
        this.terminalTicketIds.add(ticket.id);
      }
    }
    this.pruneTerminalTickets(now);
  }

  pruneTerminalTickets(now) {
    if (now - this.lastTerminalCleanupAt < TERMINAL_CLEANUP_INTERVAL_MS) return;
    this.lastTerminalCleanupAt = now;
    const cutoff = now - this.terminalRetentionMs;
    for (const id of this.terminalTicketIds) {
      const ticket = this.tickets.get(id);
      if (!ticket || !['entered', 'expired', 'cancelled'].includes(ticket.status)) {
        this.terminalTicketIds.delete(id);
        continue;
      }
      if (ticket.updatedAt > cutoff) continue;
      this.tickets.delete(id);
      this.terminalTicketIds.delete(id);
      if (this.clientTickets.get(ticket.clientId) === id) this.clientTickets.delete(ticket.clientId);
    }
  }

  async join(clientId, now, id) {
    this.expirePermits(now);
    let ticket = this.tickets.get(this.clientTickets.get(clientId));
    if (ticket && ticket.status !== 'expired' && ticket.status !== 'cancelled') {
      if (ticket.status === 'waiting' && now - ticket.updatedAt >= ACTIVITY_HEARTBEAT_INTERVAL_MS) {
        ticket.updatedAt = now;
      }
      return this.publicTicket(ticket);
    }
    if (!this.config.accepting) {
      this.metrics.rejectedClosed += 1;
      return { joinError: 'closed' };
    }
    if (this.metrics.waiting >= this.config.maxWaitingTickets) {
      this.metrics.rejectedFull += 1;
      return { joinError: 'full' };
    }
    ticket = { id, clientId, sequence: this.sequence++, status: 'waiting', createdAt: now, updatedAt: now };
    this.tickets.set(ticket.id, ticket);
    this.activeTicketIds.add(ticket.id);
    this.waitingTicketIds.add(ticket.id);
    this.clientTickets.set(clientId, ticket.id);
    this.metrics.total += 1;
    this.metrics.waiting += 1;
    return this.publicTicket(ticket);
  }

  async getTicket(id, now) {
    this.expirePermits(now);
    const ticket = this.tickets.get(id);
    if (ticket?.status === 'waiting' && now - ticket.updatedAt >= ACTIVITY_HEARTBEAT_INTERVAL_MS) {
      ticket.updatedAt = now;
    }
    return ticket ? this.publicTicket(ticket) : null;
  }

  async enter(id, now) {
    this.expirePermits(now);
    const ticket = this.tickets.get(id);
    if (!ticket) return { status: 'not_found' };
    if (ticket.status === 'admitted') {
      ticket.status = 'entered';
      ticket.updatedAt = now;
      ticket.enteredAt = now;
      this.metrics.admitted -= 1;
      this.metrics.entered += 1;
      this.activeTicketIds.delete(ticket.id);
      this.terminalTicketIds.add(ticket.id);
    }
    return { status: ticket.status, ticket: this.publicTicket(ticket) };
  }

  async cancel(id, now) {
    this.expirePermits(now);
    const ticket = this.tickets.get(id);
    if (!ticket) return { status: 'not_found' };
    if (ticket.status === 'waiting') {
      ticket.status = 'cancelled';
      ticket.updatedAt = now;
      this.metrics.cancelled += 1;
      this.metrics.waiting -= 1;
      this.activeTicketIds.delete(ticket.id);
      this.waitingTicketIds.delete(ticket.id);
      this.terminalTicketIds.add(ticket.id);
    } else if (ticket.status !== 'cancelled' && ticket.status !== 'expired') {
      return { status: 'conflict', ticket: this.publicTicket(ticket) };
    }
    return { status: ticket.status, ticket: this.publicTicket(ticket) };
  }

  async updateSettings(values) {
    const now = Date.now();
    this.expirePermits(now);
    const occupied = this.metrics.admitted + this.metrics.entered;
    const waiting = this.metrics.waiting;
    if (values.capacity !== undefined && values.capacity < occupied) {
      throw new CapacityConflictError(values.capacity, occupied);
    }
    if (values.maxWaitingTickets !== undefined && values.maxWaitingTickets < waiting) {
      throw new WaitingLimitConflictError(values.maxWaitingTickets, waiting);
    }
    Object.assign(this.config, values);
    return this.getState(now);
  }

  async reset() {
    this.tickets.clear();
    this.activeTicketIds.clear();
    this.waitingTicketIds.clear();
    this.terminalTicketIds.clear();
    this.clientTickets.clear();
    this.sequence = 1;
    this.metrics = { requests: 0, errors: 0, latencyTotalMs: 0, total: 0, waiting: 0, admitted: 0, rejectedFull: 0, rejectedClosed: 0, expired: 0, cancelled: 0, entered: 0 };
    this.lastTerminalCleanupAt = 0;
    this.admissionWindow = -1;
    this.admittedThisSecond = 0;
    return this.getState(Date.now());
  }

  async processAdmissions(now) {
    this.expirePermits(now);
    if (this.config.paused) return;
    const window = Math.floor(now / 1000);
    if (this.admissionWindow !== window) {
      this.admissionWindow = window;
      this.admittedThisSecond = 0;
    }
    const occupied = this.metrics.admitted + this.metrics.entered;
    const rateRoom = Math.max(0, this.config.admissionsPerSecond - this.admittedThisSecond);
    const count = Math.min(Math.max(0, this.config.capacity - occupied), rateRoom, this.metrics.waiting);
    const admittedNow = this.waitingTickets(count);
    for (const ticket of admittedNow) {
      ticket.status = 'admitted';
      ticket.updatedAt = now;
      ticket.admittedAt = now;
      ticket.permitExpiresAt = now + this.config.permitTtlSeconds * 1000;
      this.waitingTicketIds.delete(ticket.id);
    }
    this.admittedThisSecond += admittedNow.length;
    this.metrics.waiting -= admittedNow.length;
    this.metrics.admitted += admittedNow.length;
  }

  async getState(now) {
    this.expirePermits(now);
    const waiting = this.waitingTickets(Math.min(20, this.metrics.waiting));
    const admitted = this.metrics.admitted;
    return {
      storage: 'memory',
      config: { ...this.config },
      metrics: {
        waiting: this.metrics.waiting,
        oldestWaitingSeconds: this.metrics.waiting > 0 && waiting.length
          ? Math.floor(Math.max(0, now - waiting[0].createdAt) / 1000)
          : 0,
        rejectedFull: this.metrics.rejectedFull,
        rejectedClosed: this.metrics.rejectedClosed,
        admitted,
        entered: this.metrics.entered,
        expired: this.metrics.expired,
        cancelled: this.metrics.cancelled,
        total: this.metrics.total,
        occupied: admitted + this.metrics.entered,
        requests: this.metrics.requests,
        errors: this.metrics.errors,
        averageLatencyMs: this.metrics.requests ? Math.round(this.metrics.latencyTotalMs / this.metrics.requests) : 0,
      },
      queue: waiting.map((ticket, index) => ({ position: index + 1, joinedAt: ticket.createdAt })),
    };
  }

  waitingTickets(limit) {
    const waiting = [];
    if (limit <= 0) return waiting;
    // El índice contiene solo turnos en espera y conserva su orden FIFO.
    for (const id of this.waitingTicketIds) {
      const ticket = this.tickets.get(id);
      if (!ticket || ticket.status !== 'waiting') {
        this.waitingTicketIds.delete(id);
        continue;
      }
      waiting.push(ticket);
      if (waiting.length >= limit) break;
    }
    return waiting;
  }

  async recordRequest(status, durationMs) {
    this.metrics.requests += 1;
    if (status >= 400) this.metrics.errors += 1;
    this.metrics.latencyTotalMs += durationMs;
  }

  publicTicket(ticket) {
    let position = null;
    if (ticket.status === 'waiting') {
      position = 0;
      // El índice contiene solo turnos en espera y conserva su orden FIFO.
      for (const id of this.waitingTicketIds) {
        const candidate = this.tickets.get(id);
        if (!candidate || candidate.status !== 'waiting') {
          this.waitingTicketIds.delete(id);
          continue;
        }
        position += 1;
        if (candidate.id === ticket.id) break;
      }
    }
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
}
