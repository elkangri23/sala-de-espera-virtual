import { isValidClientId } from './http-methods.js';

export function validateJoinPayload(body) {
  if (Object.keys(body).some((key) => key !== 'clientId')) {
    return { error: 'El cuerpo solo puede incluir clientId.' };
  }
  if (!isValidClientId(body.clientId)) {
    return { error: 'clientId debe ser un UUID versión 4 válido.' };
  }
  return { clientId: body.clientId };
}
