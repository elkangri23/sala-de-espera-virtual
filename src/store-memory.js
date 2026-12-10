export class MemoryStore {
  constructor(defaultConfig) {
    this.config = { ...defaultConfig };
    this.tickets = new Map();
    this.clientTickets = new Map();
    this.metrics = { requests: 0, errors: 0, latencyTotalMs: 0, total: 0, expired: 0 };
    this.sequence = 1;
  }

  async connect() {}

  async close() {}

  async health() {
    return { status: 'ok', storage: 'memory' };
  }

  expirePermits(now) {
    for (const ticket of this.tickets.values()) {
      if (ticket.status === 'admitted' && ticket.permitExpiresAt <= now) {
        ticket.status = 'expired';
        ticket.updatedAt = now;
        this.metrics.expired += 1;
      }
    }
  }

  async join(clientId, now, id) {
    this.expirePermits(now);
    let ticket = this.tickets.get(this.clientTickets.get(clientId));
    if (!ticket || ticket.status === 'expired') {
      ticket = { id, clientId, sequence: this.sequence++, status: 'waiting', createdAt: now, updatedAt: now };
      this.tickets.set(ticket.id, ticket);
      this.clientTickets.set(clientId, ticket.id);
      this.metrics.total += 1;
    }
    return this.publicTicket(ticket);
  }

  async getTicket(id, now) {
    this.expirePermits(now);
    const ticket = this.tickets.get(id);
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
    }
    return { status: ticket.status, ticket: this.publicTicket(ticket) };
  }

  async updateSettings(values) {
    Object.assign(this.config, values);
    return this.getState(Date.now());
  }

  async processAdmissions(now) {
    this.expirePermits(now);
    const occupied = [...this.tickets.values()].filter((ticket) => ticket.status === 'admitted' || ticket.status === 'entered').length;
    const waiting = [...this.tickets.values()]
      .filter((ticket) => ticket.status === 'waiting')
      .sort((a, b) => a.sequence - b.sequence);
    const count = Math.min(Math.max(0, this.config.capacity - occupied), this.config.admissionsPerSecond, waiting.length);
    for (const ticket of waiting.slice(0, count)) {
      ticket.status = 'admitted';
      ticket.updatedAt = now;
      ticket.admittedAt = now;
      ticket.permitExpiresAt = now + this.config.permitTtlSeconds * 1000;
    }
  }

  async getState(now) {
    this.expirePermits(now);
    const all = [...this.tickets.values()];
    const waiting = all.filter((ticket) => ticket.status === 'waiting').sort((a, b) => a.sequence - b.sequence);
    const admitted = all.filter((ticket) => ticket.status === 'admitted').length;
    const entered = all.filter((ticket) => ticket.status === 'entered').length;
    return {
      storage: 'memory',
      config: { ...this.config },
      metrics: {
        waiting: waiting.length,
        admitted,
        entered,
        expired: this.metrics.expired,
        total: this.metrics.total,
        occupied: admitted + entered,
        requests: this.metrics.requests,
        errors: this.metrics.errors,
        averageLatencyMs: this.metrics.requests ? Math.round(this.metrics.latencyTotalMs / this.metrics.requests) : 0,
      },
      queue: waiting.slice(0, 20).map((ticket, index) => ({ id: ticket.id, position: index + 1, joinedAt: ticket.createdAt })),
    };
  }

  async recordRequest(status, durationMs) {
    this.metrics.requests += 1;
    if (status >= 400) this.metrics.errors += 1;
    this.metrics.latencyTotalMs += durationMs;
  }

  publicTicket(ticket) {
    const position = ticket.status === 'waiting'
      ? [...this.tickets.values()].filter((candidate) => candidate.status === 'waiting' && candidate.sequence < ticket.sequence).length + 1
      : null;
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
