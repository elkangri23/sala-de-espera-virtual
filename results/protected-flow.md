# Comprobación del flujo protegido

Ejecución local del 10-12-2026 en Node.js + Redis y en Wrangler local con Durable Objects. Cada actividad empezó vacía con aforo 1, ritmo de 1 admisión/s y permiso de 3 segundos.

| Comprobación | Redis | Durable Object |
|---|---:|---:|
| Intento de entrada antes de admisión | HTTP 409 | HTTP 409 |
| Turno admitido con permiso | Sí | Sí |
| Primera entrada | `entered` | `entered` |
| Repetición de entrada | Mismo turno `entered` | Mismo turno `entered` |
| Reintento de unión | Mismo ID de turno | Mismo ID de turno |
| Ocupación final / aforo | 1 / 1 | 1 / 1 |

Los dos adaptadores impidieron entrar antes de recibir el permiso, toleraron reintentos y conservaron el aforo.
