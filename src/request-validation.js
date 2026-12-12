export function validateJoinPayload(body) {
  if (Object.keys(body).some((key) => key !== 'clientId')) {
    return { error: 'El cuerpo solo puede incluir clientId.' };
  }
  if (typeof body.clientId !== 'string' || body.clientId.length < 8 || body.clientId.length > 100) {
    return { error: 'clientId debe tener entre 8 y 100 caracteres.' };
  }
  return { clientId: body.clientId };
}
