export const INTEGER_SETTING_LIMITS = Object.freeze({
  capacity: Object.freeze({ minimum: 1, maximum: 10_000 }),
  admissionsPerSecond: Object.freeze({ minimum: 1, maximum: 10_000 }),
  permitTtlSeconds: Object.freeze({ minimum: 1, maximum: 10_000 }),
  maxWaitingTickets: Object.freeze({ minimum: 1, maximum: 1_000_000 }),
  waitingTimeoutSeconds: Object.freeze({ minimum: 60, maximum: 86_400 }),
});
const BOOLEAN_SETTINGS = ['paused', 'accepting'];
const ALLOWED_SETTINGS = new Set([...Object.keys(INTEGER_SETTING_LIMITS), ...BOOLEAN_SETTINGS]);

export class CapacityConflictError extends Error {
  constructor(capacity, occupied) {
    super(`No se puede reducir el aforo a ${capacity}: hay ${occupied} plazas ocupadas.`);
    this.name = 'CapacityConflictError';
  }
}

export class WaitingLimitConflictError extends Error {
  constructor(limit, waiting) {
    super(`No se puede reducir el máximo de espera a ${limit}: hay ${waiting} turnos en la cola.`);
    this.name = 'WaitingLimitConflictError';
  }
}

export function validateSettingsUpdate(body) {
  const values = {};
  if (Object.keys(body).length === 0) {
    return { error: 'Debe indicarse al menos un ajuste para actualizar.' };
  }
  const unknownKey = Object.keys(body).find((key) => !ALLOWED_SETTINGS.has(key));
  if (unknownKey !== undefined) return { error: `No se puede actualizar el campo ${unknownKey}.` };
  for (const [key, { minimum, maximum }] of Object.entries(INTEGER_SETTING_LIMITS)) {
    if (body[key] === undefined) continue;
    const value = body[key];
    if (!Number.isInteger(value) || value < minimum || value > maximum) {
      return { error: `${key} debe ser un entero entre ${minimum} y ${maximum}.` };
    }
    values[key] = value;
  }
  for (const key of BOOLEAN_SETTINGS) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== 'boolean') return { error: `${key} debe ser true o false.` };
    values[key] = body[key];
  }
  return { values };
}
