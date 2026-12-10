# Comparación de arquitecturas

Generado: 2026-12-10T13:38:58.248Z

Escenario: 50 visitantes, concurrencia 10, 4 consultas de estado por visitante. Se ejecutó primero tradicional y después edge.

| Métrica | Tradicional | Edge | Cambio edge vs. tradicional |
|---|---:|---:|---:|
| Solicitudes por segundo | 86.3 | 55.75 | -35.4% |
| Latencia media (ms) | 12 | 74 | 516.7% |
| Latencia p95 (ms) | 28 | 98 | 250% |
| Solicitudes fallidas | 0 | 0 | — |
| Visitantes observados admitidos | 6 | 8 | — |

## Comprobaciones

| Invariante | Tradicional | Edge |
|---|---|---|
| Reintento idempotente | Correcto | Correcto |
| Aforo | Correcto | Correcto |
| Ritmo de admisión observado | Correcto | Correcto |
| Orden de la fila | Correcto | Correcto |

Usa colas vacías o actividades aisladas para comparar admisiones. Los contadores de estado pueden incluir visitantes de ejecuciones anteriores. El ritmo se comprueba con los turnos observados durante los sondeos; una muestra sin admisiones no cuenta como válida.
