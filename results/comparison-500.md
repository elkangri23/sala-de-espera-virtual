# Comparación de arquitecturas

Estado: completo

Inicio: 2026-12-12T11:44:52.011Z

Generado: 2026-12-12T11:47:38.975Z

Duración total: 166.97 s

Generador de carga: Node v24.22.1, win32/x64, estimación de paralelismo 8.

Prefijo de actividades: cierre-500

Endpoints: Node + Redis <http://localhost:3000>; Worker + DO <http://localhost:8787>.

Escenario: 500 visitantes, concurrencia 50, 4 consultas de estado por visitante, pausa de 250 ms y timeout de 10000 ms por petición; 3 repeticiones con orden alternado. Límite p95 de espera: 120 s; rechazos de cola llena: no permitidos; rechazos de cola cerrada: no permitidos; consumo de permisos admitidos: desactivado; reintento idempotente de /enter: desactivado. Las cifras resumen son medianas entre repeticiones.

| Métrica | Tradicional | Edge | Cambio edge vs. tradicional |
|---|---:|---:|---:|
| Solicitudes por segundo | 521.67 | 71.33 | -86.3% |
| Latencia media (ms) | 75 | 666 | 788% |
| Latencia p95 (ms) | 151 | 1080 | 615.2% |
| Tiempo medio hasta admisión (ms) | 2148 | 14912 | 594.2% |
| Tiempo p50 hasta admisión (ms) | 2136 | 5923 | 177.3% |
| Tiempo p95 hasta admisión (ms) | 4118 | 34166 | 729.7% |
| p95 de espera dentro del máximo (120 s) | Correcto | Correcto | — |
| Turnos con tiempo de admisión medido | 28 | 46 | — |
| Solicitudes fallidas | 0 | 0 | — |
| Respuestas HTTP fuera de 2xx | 0 | 0 | — |
| Solicitudes agotadas por timeout | 0 | 0 | — |
| Rechazos HTTP 429 (no permitidos) | 0 | 0 | — |
| Límite de actividades memory | 0 | 0 | — |
| Rechazos HTTP 409 (no permitidos) | 0 | 0 | — |
| Visitantes admitidos observados (total) | 28 | 46 | — |

## Diferencias por repetición

Mediana y rango de las diferencias emparejadas (Edge menos Node + Redis). En solicitudes por segundo, un valor positivo indica más caudal en Edge. En latencias de respuesta y tiempos de espera de admisión, un valor positivo indica que Edge tardó más.

| Métrica | Parejas | Mediana de la diferencia | Rango de diferencias |
|---|---:|---:|---:|
| Solicitudes por segundo | 3 | -477.95 | -496.66–-373.82 |
| Latencia media (ms) | 3 | 577 | 504–1029 |
| Latencia p95 (ms) | 3 | 893 | 804–1891 |
| Tiempo medio hasta admisión (ms) | 3 | 12782 | 1762–18343 |
| Tiempo p50 hasta admisión (ms) | 3 | 3787 | 2333–6439 |
| Tiempo p95 hasta admisión (ms) | 3 | 30048 | 3057–35105 |

## Variación entre repeticiones

Rangos mínimo–máximo observados entre las 3 repeticiones.

| Métrica | Node + Redis | Worker + DO |
|---|---:|---:|
| Solicitudes por segundo | 445.15–580.3 | 43.72–83.64 |
| Latencia media (ms) | 66–89 | 570–1104 |
| Latencia p50 (ms) | 56–70 | 528–954 |
| Latencia p95 (ms) | 131–187 | 935–2042 |
| Tiempo p50 hasta admisión (ms) | 1658–2144 | 3991–8583 |
| Tiempo p95 hasta admisión (ms) | 3664–4149 | 6721–39254 |

## Solicitudes por fase

| Fase | Node req. | Edge req. | Node no 2xx | Edge no 2xx | Node p95 (ms) | Edge p95 (ms) | Node timeouts | Edge timeouts |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| idempotent-retry | 1500 | 1500 | 0 | 0 | 154 | 876 | 0 | 0 |
| join | 1500 | 1500 | 0 | 0 | 394 | 1147 | 0 | 0 |
| state-after | 3 | 3 | 0 | 0 | 14 | 24 | 0 | 0 |
| state-before | 3 | 3 | 0 | 0 | 326 | 336 | 0 | 0 |
| status-poll-1 | 1500 | 1500 | 0 | 0 | 94 | 956 | 0 | 0 |
| status-poll-2 | 1500 | 1500 | 0 | 0 | 62 | 1042 | 0 | 0 |
| status-poll-3 | 1500 | 1500 | 0 | 0 | 106 | 940 | 0 | 0 |
| status-poll-4 | 1500 | 1500 | 0 | 0 | 155 | 1168 | 0 | 0 |

## Repeticiones

| # | Actividad | Quién empezó | Node + Redis req/s | Worker + DO req/s | Node p95 (ms) | Edge p95 (ms) | Duración Node/Edge (s) | Fallos | Timeouts |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | cierre-500-r1 | Node + Redis | 580.3 | 83.64 | 131 | 935 | 5.17/35.89 | 0 | 0 |
| 2 | cierre-500-r2 | Worker + DO | 445.15 | 71.33 | 187 | 1080 | 6.74/42.08 | 0 | 0 |
| 3 | cierre-500-r3 | Node + Redis | 521.67 | 43.72 | 151 | 2042 | 5.75/68.67 | 0 | 0 |

## Comprobaciones

| Invariante | Tradicional | Edge |
|---|---|---|
| Reintento idempotente | Correcto | Correcto |
| Aforo | Correcto | Correcto |
| Límite de espera | Correcto | Correcto |
| p95 de admisión ≤ 120 s | Correcto | Correcto |
| Ritmo de admisión observado | Correcto | Correcto |
| Orden de la fila (muestra) | Correcto | Correcto |
| Turnos comprobados en la muestra de orden | 60 | 60 |
| Validación de todas las repeticiones | Correcto | Correcto |

Usa colas vacías o actividades aisladas para comparar admisiones. Los contadores de estado pueden incluir visitantes de ejecuciones anteriores. El ritmo se comprueba con los turnos observados durante los sondeos; una muestra sin admisiones no cuenta como válida.
