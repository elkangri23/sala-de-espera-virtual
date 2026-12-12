const routeMethods = [
  [/^\/api\/metrics$/, ['GET']],
  [/^\/api\/state$/, ['GET']],
  [/^\/api\/join$/, ['POST']],
  [/^\/api\/tickets\/[^/]+$/, ['GET', 'DELETE']],
  [/^\/api\/tickets\/[^/]+\/enter$/, ['POST']],
  [/^\/api\/settings$/, ['PATCH']],
  [/^\/api\/reset$/, ['POST']],
  [/^\/api\/health$/, ['GET']],
];
const ticketIdPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export function allowedMethodsForPath(pathname) {
  return routeMethods.find(([pattern]) => pattern.test(pathname))?.[1] ?? null;
}

export function isValidTicketId(ticketId) {
  return typeof ticketId === 'string' && ticketIdPattern.test(ticketId);
}
