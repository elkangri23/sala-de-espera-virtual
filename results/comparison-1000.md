# Comparación de arquitecturas

Estado: completo

Inicio: 2026-12-12T11:50:49.522Z

Generado: 2026-12-12T11:52:05.253Z

Duración total: 75.73 s

Generador de carga: Node v24.22.1, win32/x64, estimación de paralelismo 8.

Prefijo de actividades: cierre-1000

Endpoints: Node + Redis <http://localhost:3000>; Worker + DO <http://localhost:8787>.

Escenario: 1000 visitantes, concurrencia 100, 2 consultas de estado por visitante, pausa de 100 ms y timeout de 10000 ms por petición; 1 repeticiones con orden alternado. Límite p95 de espera: 120 s; rechazos de cola llena: no permitidos; rechazos de cola cerrada: no permitidos; consumo de permisos admitidos: desactivado; reintento idempotente de /enter: desactivado. Las cifras resumen son medianas entre repeticiones.

| Métrica | Tradicional | Edge | Cambio edge vs. tradicional |
|---|---:|---:|---:|
| Solicitudes por segundo | 908.7 | 56.6 | -93.8% |
| Latencia media (ms) | 99 | 1719 | 1636.4% |
| Latencia p95 (ms) | 190 | 2938 | 1446.3% |
| Tiempo medio hasta admisión (ms) | 1970 | 20160 | 923.4% |
| Tiempo p50 hasta admisión (ms) | 1966 | 7865 | 300.1% |
| Tiempo p95 hasta admisión (ms) | 2965 | 38962 | 1214.1% |
| p95 de espera dentro del máximo (120 s) | Correcto | Correcto | — |
| Turnos con tiempo de admisión medido | 6 | 20 | — |
| Solicitudes fallidas | 0 | 0 | — |
| Respuestas HTTP fuera de 2xx | 0 | 0 | — |
| Solicitudes agotadas por timeout | 0 | 0 | — |
| Rechazos HTTP 429 (no permitidos) | 0 | 0 | — |
| Límite de actividades memory | 0 | 0 | — |
| Rechazos HTTP 409 (no permitidos) | 0 | 0 | — |
| Visitantes admitidos observados (total) | 6 | 20 | — |

## Diferencias por repetición

Mediana y rango de las diferencias emparejadas (Edge menos Node + Redis). En solicitudes por segundo, un valor positivo indica más caudal en Edge. En latencias de respuesta y tiempos de espera de admisión, un valor positivo indica que Edge tardó más.

| Métrica | Parejas | Mediana de la diferencia | Rango de diferencias |
|---|---:|---:|---:|
| Solicitudes por segundo | 1 | -852.1 | -852.1–-852.1 |
| Latencia media (ms) | 1 | 1620 | 1620–1620 |
| Latencia p95 (ms) | 1 | 2748 | 2748–2748 |
| Tiempo medio hasta admisión (ms) | 1 | 18190 | 18190–18190 |
| Tiempo p50 hasta admisión (ms) | 1 | 5899 | 5899–5899 |
| Tiempo p95 hasta admisión (ms) | 1 | 35997 | 35997–35997 |

## Variación entre repeticiones

Rangos mínimo–máximo observados entre las 1 repeticiones.

| Métrica | Node + Redis | Worker + DO |
|---|---:|---:|
| Solicitudes por segundo | 908.7–908.7 | 56.6–56.6 |
| Latencia media (ms) | 99–99 | 1719–1719 |
| Latencia p50 (ms) | 78–78 | 1611–1611 |
| Latencia p95 (ms) | 190–190 | 2938–2938 |
| Tiempo p50 hasta admisión (ms) | 1966–1966 | 7865–7865 |
| Tiempo p95 hasta admisión (ms) | 2965–2965 | 38962–38962 |

## Solicitudes por fase

| Fase | Node req. | Edge req. | Node no 2xx | Edge no 2xx | Node p95 (ms) | Edge p95 (ms) | Node timeouts | Edge timeouts |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| idempotent-retry | 1000 | 1000 | 0 | 0 | 122 | 2172 | 0 | 0 |
| join | 1000 | 1000 | 0 | 0 | 492 | 1787 | 0 | 0 |
| state-after | 1 | 1 | 0 | 0 | 5 | 44 | 0 | 0 |
| state-before | 1 | 1 | 0 | 0 | 190 | 224 | 0 | 0 |
| status-poll-1 | 1000 | 1000 | 0 | 0 | 108 | 1980 | 0 | 0 |
| status-poll-2 | 1000 | 1000 | 0 | 0 | 97 | 4856 | 0 | 0 |

## Repeticiones

| # | Actividad | Quién empezó | Node + Redis req/s | Worker + DO req/s | Node p95 (ms) | Edge p95 (ms) | Duración Node/Edge (s) | Fallos | Timeouts |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | cierre-1000-r1 | Node + Redis | 908.7 | 56.6 | 190 | 2938 | 4.4/70.7 | 0 | 0 |

## Comprobaciones

| Invariante | Tradicional | Edge |
|---|---|---|
| Reintento idempotente | Correcto | Correcto |
| Aforo | Correcto | Correcto |
| Límite de espera | Correcto | Correcto |
| p95 de admisión ≤ 120 s | Correcto | Correcto |
| Ritmo de admisión observado | Correcto | Correcto |
| Orden de la fila (muestra) | Correcto | Correcto |
| Turnos comprobados en la muestra de orden | 20 | 20 |
| Validación de todas las repeticiones | Correcto | Correcto |

Usa colas vacías o actividades aisladas para comparar admisiones. Los contadores de estado pueden incluir visitantes de ejecuciones anteriores. El ritmo se comprueba con los turnos observados durante los sondeos; una muestra sin admisiones no cuenta como válida.
