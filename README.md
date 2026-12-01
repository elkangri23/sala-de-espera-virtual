# Sala de espera virtual

## De qué va

Una demo que simula una llegada masiva de personas a una actividad con plazas limitadas. Los visitantes entran en una sala de espera y el sistema admite a un ritmo controlado, evitando que una ráfaga de solicitudes sature el servicio que reserva las plazas.

No es una plataforma de venta de entradas. El proyecto permite experimentar con colas, límites de capacidad y arquitectura bajo carga sin depender de un evento real.

## Objetivo

Construir una sala de espera virtual que mantenga el orden y el límite de admisión ante tráfico sintético, y comparar una versión tradicional con otra serverless/edge.

## Qué queremos aprender

- Diferenciar una cola de espera de usuarios de una cola de trabajos en segundo plano.
- Gestionar turnos, caducidad de posiciones, límites de admisión y capacidad disponible.
- Evitar dobles admisiones y hacer que los reintentos sean seguros.
- Medir latencia, tasa de errores, usuarios esperando y ritmo de paso.
- Generar tráfico sintético y leer resultados de pruebas de carga.
- Reconocer cuellos de botella y puntos de coordinación centralizados.
- Comparar un servicio persistente tradicional con Workers y estado coordinado mediante Durable Objects.

## Concepto que probaremos

El servicio de entrada no permitirá que todos los usuarios alcancen el recurso protegido a la vez. Mantendrá una cola y emitirá permisos de entrada limitados y temporales. Una actividad ficticia tendrá una capacidad pequeña para que se puedan comprobar los invariantes: nunca admitir más gente que plazas disponibles y no asignar dos veces el mismo turno.

## Cómo la desarrollaríamos

1. **Simulación mínima.** Crear una página para entrar en una cola y un endpoint que entregue posición y estado.
2. **Control de admisión.** Añadir capacidad, ritmo de paso, expiración del permiso y una sección protegida simulada.
3. **Tráfico de prueba.** Crear usuarios sintéticos que entren a la vez, consulten su posición y reintenten. Registrar métricas básicas.
4. **Versión tradicional.** Ejecutar API, cola y almacenamiento en un servidor local o autoalojado. Identificar dónde se limita la escala.
5. **Versión edge.** Implementar la entrada en Cloudflare Workers y coordinación de estado por actividad con Durable Objects.
6. **Comparación.** Repetir el mismo escenario de carga y explicar diferencias de latencia, límites, costes operativos y complejidad.

## Alcance inicial

- Una actividad ficticia, aforo configurable y usuarios generados.
- Posición de espera, admisión y expiración.
- Panel sencillo con personas en cola, admitidas, errores y latencia.
- Dos implementaciones comparables: tradicional y serverless/edge.

## Tecnologías candidatas

TypeScript para cliente y servicios; una API tradicional con Redis o almacenamiento equivalente para la cola; k6 o una herramienta similar para generar carga; Cloudflare Workers y Durable Objects para la fase edge. Son candidatas para la demo, no requisitos inamovibles.

## Terminado cuando

En una ráfaga de solicitudes, la sala conserva sus invariantes, permite repetir solicitudes sin duplicar admisiones y produce métricas con las que se pueden comparar las dos arquitecturas. El README o una nota de resultados explicará qué límites aparecieron.

## Fuera del primer prototipo

Pagos, venta de entradas real, colas globales multi-región y medidas anti-fraude avanzadas. La finalidad es aprender el control de acceso y la capacidad, no operar un evento real.
