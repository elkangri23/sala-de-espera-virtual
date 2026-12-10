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

## Estado actual

El proyecto incluye una simulación local con interfaz web, una API HTTP en Node.js, un generador de tráfico sintético y dos arquitecturas de servicio. `memory` sirve para explorar el flujo en una instancia; `redis` conserva los turnos y la configuración al reiniciar, comparte el estado entre instancias y coordina atómicamente la admisión. La alternativa edge usa un Cloudflare Worker y un Durable Object con almacenamiento SQLite. Hay una primera comparación local; hacen falta varias repeticiones y pruebas con carga mayor para estimar variación y límites.

### Requisitos

- Node.js 20 o posterior.
- En modo `memory`, no se necesitan dependencias de npm.
- Docker Compose solo es necesario para levantar Redis localmente.

### Ejecutar en local

```bash
npm start
```

Abre <http://localhost:3000>. Puedes ajustar el aforo, las admisiones por segundo y la vigencia del permiso desde «Configuración de la simulación».

En otra terminal, genera visitantes de prueba y un resumen de latencia, errores y reintentos idempotentes:

```bash
npm run load -- --users 50 --concurrency 10 --polls 3 --pause-ms 1000
```

El generador hace una ráfaga de entradas, repite cada entrada con la misma identidad y consulta cada turno. Imprime un informe JSON por consola. Limita la ejecución a un máximo de 10000 visitantes y 500 solicitudes simultáneas; empieza con los valores predeterminados antes de aumentarlos.

### Versión tradicional con Redis

Levanta Redis con persistencia local y conecta la API. Instala el cliente de Redis una vez:

```bash
docker compose up -d redis
npm install
```

En macOS/Linux, arranca la API con `STORAGE=redis npm start`. En PowerShell:

```powershell
$env:STORAGE = 'redis'
npm start
```

Redis escucha solo en `127.0.0.1:6380` y guarda sus datos en el volumen `redis-data`. Configura `REDIS_URL` para apuntar a otra instancia y `EVENT_ID` para aislar una actividad; el valor predeterminado del evento es `demo`. El modo Redis conserva configuración y turnos después de reiniciar la API.

### Versión edge con Cloudflare Workers

La implementación edge expone las mismas rutas que la API tradicional. Cada `EVENT_ID` se enruta a un Durable Object con estado SQLite y un alarm persistente que controla el ritmo de admisión. Wrangler usa almacenamiento local para desarrollo; no hace falta levantar Redis. El identificador predeterminado es `sala-espera-demo-v1`.

```bash
npm install
npm run edge:dev
```

Abre <http://localhost:8787>. Puedes enviar la misma carga de visitantes a esta implementación con:

```bash
npm run load -- --url http://localhost:8787 --users 50 --concurrency 10 --polls 3
```

La configuración del Durable Object, los assets, sus migraciones SQLite y los valores iniciales están en `wrangler.jsonc`. Para publicar en una cuenta Cloudflare autenticada, ejecuta `npm run edge:deploy`.

Con ambas API en marcha, ejecuta el mismo escenario de forma secuencial contra cada una y guarda los informes:

```bash
npm run compare -- --traditional http://localhost:3000 --edge http://localhost:8787 --users 50 --concurrency 10 --polls 3 --out results/comparison.json
```

El comando reutiliza el generador de carga, calcula diferencias de rendimiento y guarda un informe JSON combinado y un resumen Markdown. También informa si pasaron las comprobaciones de idempotencia, aforo, orden de la fila y tasa de admisión observada. Para comparar admisiones, inicia ambas implementaciones con colas vacías o con actividades aisladas; los tiempos y el caudal se miden por ejecución, pero los conteos de estado pertenecen a cada actividad y pueden incluir ejecuciones anteriores. En el cambio porcentual, un valor positivo en solicitudes/segundo favorece edge; en latencia positiva significa que edge tardó más.

### Resultados iniciales

Primera ejecución local del 10-12-2026 con 50 visitantes, concurrencia 10, cuatro consultas de estado y configuración igual en ambos servicios (aforo 10, 2 admisiones por segundo y permisos de 30 segundos):

| Medida | Node.js + Redis | Worker + Durable Object local |
|---|---:|---:|
| Solicitudes | 302 | 302 |
| Caudal | 86,30 solicitudes/s | 55,75 solicitudes/s |
| Latencia media | 12 ms | 74 ms |
| Latencia p95 | 28 ms | 98 ms |
| Solicitudes fallidas | 0 | 0 |
| Comprobaciones de invariantes | Todas pasaron | Todas pasaron |

El estado confirmó además permisos caducados y plazas que se volvieron a ocupar. Después de reiniciar Node.js y Wrangler local, ambos conservaron los 50 turnos y la configuración del aforo; al consultar el estado, cada actividad tenía 10 admitidos y 40 permisos caducados. En este equipo, Wrangler local fue más lento que el servidor Node.js local; esta medida incluye el runtime y el proxy local de desarrollo, así que no predice la latencia de Cloudflare desplegado. Es una sola ejecución secuencial, no una comparación estadística. El detalle está en [`results/comparison.md`](results/comparison.md) y [`results/comparison.json`](results/comparison.json).

Una segunda ejecución usó 200 visitantes, concurrencia 20, cuatro consultas de estado, aforo 100 y ritmo de 20 admisiones/s, con actividades nuevas y vacías. Ambas API procesaron 1202 solicitudes sin fallos y pasaron los cuatro chequeos. Node.js + Redis registró 119,46 solicitudes/s, 109 ms de media y 225 ms p95; Wrangler local registró 65,61 solicitudes/s, 246 ms de media y 384 ms p95. Esta carga muestra un coste local mayor en la ruta Worker–Durable Object a partir de este escenario; hace falta repetirla y probar Cloudflare desplegado antes de atribuir la diferencia a la arquitectura edge. El informe está en [`results/comparison-200.md`](results/comparison-200.md) y [`results/comparison-200.json`](results/comparison-200.json).

También se comprobó el flujo protegido con aforo 1: ambos servicios rechazaron la entrada prematura con HTTP 409, permitieron entrar tras la admisión y devolvieron el mismo turno al repetir entrada o unión. La ocupación final quedó en 1/1. El detalle está en [`results/protected-flow.md`](results/protected-flow.md).

| Aspecto | Node.js + Redis | Worker + Durable Object |
|---|---|---|
| Coordinación por actividad | Redis ejecuta las transiciones atómicas; se pueden añadir procesos Node que comparten Redis. | Un Durable Object con nombre por actividad concentra y serializa sus operaciones SQLite. |
| Operación | Hay que levantar y persistir Redis junto a la API. | Wrangler configura binding, migración SQLite y alarm; Cloudflare gestiona el runtime al desplegar. |
| Límite visible en esta prueba | 119,46 solicitudes/s en el escenario local de 200 visitantes. | 65,61 solicitudes/s en Wrangler local para el mismo escenario; el objeto único por actividad es el punto de coordinación. |

Ambas arquitecturas tienen un punto de coordinación por actividad (Redis o el Durable Object). Las medidas son límites observados en este equipo y en una sola repetición de cada escenario; no son límites de producción.

### Coste y operación

Las pruebas anteriores se ejecutaron en local y no miden una factura de Cloudflare ni el coste de una máquina. El coste real dependerá del tráfico mensual, la duración de cada petición, las filas SQLite leídas/escritas, el almacenamiento retenido y el proveedor elegido para alojar Node.js y Redis.

| Arquitectura | Partidas que hay que presupuestar | Referencia para estimar |
|---|---|---|
| Node.js + Redis | Servidor de la API; Redis (incluido en el servidor o en un servicio aparte); persistencia, copias de seguridad, red y monitorización. | Con Redis autoalojado, el coste principal es la infraestructura que se elija. Como ejemplo de servicio gestionado, Redis Cloud Essentials anuncia un plan gratis de 30 MB y planes de pago desde $0,007/hora con un mínimo de $5/mes; eso cubre Redis, no el servidor de Node.js. |
| Worker + Durable Object SQLite | Peticiones y CPU del Worker; peticiones, duración activa y operaciones de filas del Durable Object; datos SQLite almacenados. | Workers Standard tiene una suscripción de $5/mes. Workers Free incluye 100.000 peticiones/día y 10 ms de CPU por invocación. Standard incluye 10 millones de peticiones/mes y 30 millones de ms de CPU; el exceso cuesta $0,30 por millón de peticiones y $0,02 por millón de ms. Durable Objects SQLite tienen cuotas propias: en Free, 100.000 peticiones/día, 5 millones de filas leídas/día, 100.000 escritas/día y 5 GB; Standard incluye 1 millón de peticiones y 400.000 GB-s/mes, más 25.000 millones de filas leídas, 50 millones escritas y 5 GB-mes. Los excesos de DO cuestan $0,15/millón de peticiones, $12,50/millón de GB-s, $0,001/millón de filas leídas, $1/millón de filas escritas y $0,20/GB-mes. Cada `setAlarm()` cuenta como una fila escrita. |

Como orden de magnitud, la ejecución local de 200 visitantes hizo 1202 llamadas a la API en cada backend. En un despliegue Worker + Durable Object, las llamadas API equivaldrían aproximadamente a 1202 peticiones entrantes al Worker y 1202 peticiones al objeto, además de alarmas y consultas/escrituras SQLite. Ese conteo queda muy por debajo de las cuotas diarias de peticiones publicadas, pero no permite calcular el uso facturable de filas, CPU o duración: el entorno local no reporta esos contadores de facturación. En Redis, el informe tampoco incluye precio de cómputo, porque no se fijó un proveedor ni tamaño de servidor.

Por tanto, el prototipo identifica los componentes y medidores que afectan al coste, pero no declara ganadora a ninguna arquitectura en precio. Las tarifas cambian y deben revisarse antes de desplegar; precios oficiales consultados el 10-12-2026: [Workers](https://developers.cloudflare.com/workers/platform/pricing/), [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) y [Redis Cloud](https://redis.io/pricing/).

Los valores iniciales también se pueden cambiar con `PORT`, `CAPACITY`, `ADMISSIONS_PER_SECOND` y `PERMIT_TTL_SECONDS`. Por ejemplo:

```bash
CAPACITY=5 ADMISSIONS_PER_SECOND=1 PERMIT_TTL_SECONDS=20 npm start
```

En PowerShell, usa `$env:CAPACITY=5` (y los nombres equivalentes) antes de `npm start`.

### API local

- `GET /api/state`: configuración y métricas de la simulación.
- `POST /api/join` con `{"clientId":"identificador-estable"}`: crea o recupera el turno del visitante.
- `GET /api/tickets/:id`: consulta posición y estado.
- `POST /api/tickets/:id/enter`: consume el permiso de admisión.
- `PATCH /api/settings`: actualiza `capacity`, `admissionsPerSecond` o `permitTtlSeconds`.
- `GET /api/health`: estado del proceso.

`GET /api/health` también informa qué almacenamiento está activo (`memory`, `redis` o `cloudflare-durable-objects`).

## Terminado cuando

En una ráfaga de solicitudes, la sala conserva sus invariantes, permite repetir solicitudes sin duplicar admisiones y produce métricas con las que se pueden comparar las dos arquitecturas. El README o una nota de resultados explicará qué límites aparecieron.

## Fuera del primer prototipo

Pagos, venta de entradas real, colas globales multi-región y medidas anti-fraude avanzadas. La finalidad es aprender el control de acceso y la capacidad, no operar un evento real.
