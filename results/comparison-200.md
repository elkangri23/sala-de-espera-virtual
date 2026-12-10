# Comparación de arquitecturas

Generado: 2026-12-10T13:47:51.476Z

Escenario: 200 visitantes, concurrencia 20, 4 consultas de estado por visitante. Se ejecutó primero tradicional y después edge.

| Métrica | Tradicional | Edge | Cambio edge vs. tradicional |
|---|---:|---:|---:|
| Solicitudes por segundo | 119.46 | 65.61 | -45.1% |
| Latencia media (ms) | 109 | 246 | 125.7% |
| Latencia p95 (ms) | 225 | 384 | 70.7% |
| Solicitudes fallidas | 0 | 0 | — |
| Visitantes observados admitidos | 100 | 100 | — |

## Comprobaciones

| Invariante | Tradicional | Edge |
|---|---|---|
| Reintento idempotente | Correcto | Correcto |
| Aforo | Correcto | Correcto |
| Ritmo de admisión observado | Correcto | Correcto |
| Orden de la fila | Correcto | Correcto |

Usa colas vacías o actividades aisladas para comparar admisiones. Los contadores de estado pueden incluir visitantes de ejecuciones anteriores. El ritmo se comprueba con los turnos observados durante los sondeos; una muestra sin admisiones no cuenta como válida.
