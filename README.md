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

- Varias actividades ficticias aisladas por identificador, cada una con aforo configurable y usuarios generados.
- Posición de espera, admisión y expiración.
- Panel sencillo con personas en cola, admitidas, errores y latencia.
- Dos implementaciones comparables: tradicional y serverless/edge.

## Tecnologías candidatas

TypeScript para cliente y servicios; una API tradicional con Redis o almacenamiento equivalente para la cola; k6 o una herramienta similar para generar carga; Cloudflare Workers y Durable Objects para la fase edge. Son candidatas para la demo, no requisitos inamovibles.

## Estado actual

El proyecto incluye una simulación local con interfaz web, una API HTTP en Node.js, un generador de tráfico sintético y dos arquitecturas de servicio. `memory` sirve para explorar el flujo en una instancia; `redis` conserva los turnos y la configuración al reiniciar, comparte el estado entre instancias y coordina atómicamente la admisión. La alternativa edge usa un Cloudflare Worker y un Durable Object con almacenamiento SQLite. El comparador admite varias repeticiones independientes; todavía hace falta probar cargas mayores y Cloudflare desplegado para estimar variación y límites fuera del entorno local.

### Requisitos

- Node.js 20 o posterior.
- En modo `memory`, no se necesitan dependencias de npm.
- Docker Compose permite levantar la API y Redis en conjunto; también se puede arrancar solo Redis para desarrollar con Node.js en el host.

### Ejecutar en local

```bash
npm start
```

Abre <http://localhost:3000>. Puedes ajustar el aforo, las admisiones por segundo y la vigencia del permiso desde «Configuración de la simulación». Usa «Cambiar de actividad» en la página o `?event=concierto-b` para abrir una actividad aislada llamada `concierto-b`; cada actividad conserva su propia cola y configuración. El botón «Copiar enlace de esta actividad» prepara una URL compartible con solo el identificador de actividad. El identificador admite letras, números, punto, guion y guion bajo, hasta 64 caracteres. Para limitar los IDs aceptados, define `ALLOWED_EVENT_IDS` como una lista separada por comas; admite IDs exactos y prefijos con `*` (por ejemplo, `concierto-a,prueba-*`). El ID predeterminado de `EVENT_ID` siempre queda permitido. Si se omite la lista, se aceptan todos los IDs válidos, adecuado para pruebas locales. En modo `memory`, el servidor conserva cada instancia de actividad hasta que se reinicia; el límite predeterminado es 1000 por proceso y `MAX_MEMORY_EVENTS` permite ajustarlo entre 1 y 100000. Reiniciar libera el límite y descarta todos los turnos y métricas en memoria. Al alcanzarlo, las nuevas actividades responden HTTP 429; las existentes siguen funcionando.

El ID de actividad aparece en el título de la pestaña para distinguir salas abiertas en paralelo. El panel indica la hora de la última respuesta válida del estado; si se pierde la conexión, esa hora permite reconocer cuándo se actualizaron por última vez las métricas visibles.

En despliegues públicos, define `ADMIN_TOKEN` para autorizar los cambios de configuración. También puedes activar `REQUIRE_ADMIN_TOKEN=true` para que esas operaciones respondan HTTP 401 incluso si olvidaste configurar el secreto; ningún token será válido hasta que definas `ADMIN_TOKEN`. La interfaz incluye un campo de contraseña con controles para mostrarlo u ocultarlo; al terminar de guardar o reiniciar, cerrar el panel, cambiar a otra pestaña o salir de la página, el token vuelve a quedar oculto. Se conserva solo en la sesión actual del navegador; «Olvidar token guardado» borra esa copia de la pestaña, sin cambiar el secreto del servidor. Si el servidor lo rechaza con HTTP 401, la copia guardada se elimina y el campo queda listo para corregirlo. Si `ADMIN_TOKEN` está vacío y `REQUIRE_ADMIN_TOKEN` no está activado, los ajustes siguen abiertos para facilitar el desarrollo local. En PowerShell puedes proteger la API Node antes de arrancarla:

```powershell
$env:ADMIN_TOKEN = 'elige-un-secreto-largo'
$env:REQUIRE_ADMIN_TOKEN = 'true'
npm start
```

Docker Compose reenvía desde el entorno del host `CAPACITY`, `ACCEPTING`, `PAUSED`, `MAX_WAITING_TICKETS`, `WAITING_TIMEOUT_SECONDS`, `ADMISSIONS_PER_SECOND`, `PERMIT_TTL_SECONDS`, `REDIS_EVENT_IDLE_TTL_SECONDS`, `ADMIN_TOKEN`, `REQUIRE_ADMIN_TOKEN`, `ALLOWED_EVENT_IDS` y `TERMINAL_RETENTION_DAYS`. Por ejemplo, para limitar actividades en Compose, en PowerShell define `$env:ALLOWED_EVENT_IDS = 'sala-espera-compose,prueba-*'` antes de levantarlo; si no defines la variable, seguirá aceptando cualquier ID válido. Para proteger los ajustes, define `$env:ADMIN_TOKEN` antes de `docker compose up --build`; usa `REQUIRE_ADMIN_TOKEN=true` si quieres que el servicio quede cerrado cuando falte el token. Para desarrollo local con Wrangler, puedes definir `ADMIN_TOKEN` en `.dev.vars`; ese archivo queda excluido de Git. En Cloudflare, configura `ADMIN_TOKEN` como un secreto del Worker desde el panel y escribe el mismo valor en el campo del panel de la aplicación. El despliegue de Wrangler exige ese token por defecto; `npm run edge:dev` desactiva el requisito solo en local. No guardes el secreto en `wrangler.jsonc` ni en el repositorio.

Para levantar la API tradicional y Redis persistente con un único comando, usa:

```bash
docker compose up --build
```

La interfaz queda en <http://localhost:3000>. El contenedor de la API se ejecuta como usuario `node`, con raíz de solo lectura, sin capacidades Linux y sin elevación de privilegios; Redis conserva los datos en su volumen. Detén los contenedores con `docker compose down`; la API dispone de hasta 40 segundos para cerrar las solicitudes y terminar las admisiones en curso antes de que Docker la fuerce a detenerse. El volumen `redis-data` conserva la cola entre reinicios.

Para observar dos procesos Node conectados a la misma cola Redis, deja Compose activo y abre otra terminal:

```bash
docker compose run --rm -e PORT=3001 -p 127.0.0.1:3001:3001 api
```

La segunda instancia usa la misma configuración y Redis que la primera; queda disponible en <http://localhost:3001>. Envía peticiones a ambas con el mismo `?event=...` para comprobar que comparten los turnos y las métricas de esa actividad. Al detener la segunda instancia, Docker elimina su contenedor temporal.

En otra terminal, genera visitantes de prueba y un resumen de latencia, errores y reintentos idempotentes:

```bash
npm run load -- --event prueba-1 --users 50 --concurrency 10 --polls 3 --pause-ms 1000
```

El generador hace una ráfaga de entradas, repite cada entrada con la misma identidad y consulta cada turno. Si pulsas Ctrl+C o se recibe SIGTERM, cancela las peticiones en curso, no inicia nuevos visitantes y emite un JSON parcial (`status: "partial"`) con la señal y la fase de interrupción; devuelve código 130 para SIGINT y 143 para SIGTERM. `--out ARCHIVO.json` guarda el JSON y un resumen Markdown con el mismo nombre base, también cuando el informe es parcial, y mantiene el JSON limpio en `stdout`. El JSON incluye `schemaVersion` y `generatedAt`; el Markdown compara la cola antes y después de la carga, las solicitudes por fase, las comprobaciones y los fallos observados. `--event` permite aislar sus datos del resto de actividades. Cada petición tiene un límite de espera de 10000 ms; cámbialo con `--request-timeout-ms N` (100–120000 ms). Si vence, se registra como fallo de transporte, se cuenta en `requests.timedOut` y la ejecución continúa con las demás peticiones. Una respuesta 2xx cuyo cuerpo no sea JSON válido también cuenta como fallo; las muestras de entrada y consulta incluyen la etiqueta del visitante (`visitor`) y la fase (`phase`, por ejemplo `join`, `idempotent-retry` o `status-poll-1`). Las respuestas JSON con un campo `error` conservan el texto truncado a 300 caracteres en `failures[].responseError`. La lista `failures` guarda hasta 25 detalles; `failuresTruncated` avisa si faltan detalles, `failuresOmitted` indica cuántos no se guardaron y `requests.failed` conserva el total. El JSON agrupa también las solicitudes por fase (`requests.byPhase`) con cantidad, respuestas exitosas y no exitosas, estados HTTP fuera de 2xx, timeouts y latencia media y p95. Incluye además latencia general y tiempo entre la creación y la admisión de los turnos observados (media, p50, p95 y máximo); si no se observó ninguna admisión, el tiempo de espera queda como `null`. Añade `--max-wait-seconds N` para comprobar que el p95 de los tiempos observados no supera ese máximo; el chequeo aparece como «No aplica» si no se observó ninguna admisión. Añade `--enter-admitted` para consumir los permisos de los visitantes que se observaron admitidos; el informe cuenta los consumos y valida que el endpoint devuelva el estado `entered`. Añade `--retry-enter` para repetir cada consumo exitoso y comprobar que el segundo intento sigue devolviendo `entered`; esta opción activa también `--enter-admitted`. `validation.failedChecks` enumera las causas de fallo; `requestsFailed` identifica errores de petición. `queueOrderPassed` revisa los hasta 20 turnos que devuelve `/api/state` y `queueOrderSampled` indica cuántos comprobó. El proceso devuelve un código de salida distinto de cero si falla una petición o alguna comprobación. El ritmo necesita observar al menos una admisión para considerarse válido. Limita la ejecución a un máximo de 10000 visitantes y 500 solicitudes simultáneas; empieza con los valores predeterminados antes de aumentarlos.

Añade `--progress` para mostrar el avance de las fases en `stderr`; la salida JSON de `stdout` se mantiene limpia. El comparador acepta la misma opción y retransmite el progreso de cada ejecución.

Si una respuesta JSON incluye el campo `code`, cada muestra conserva el valor en `responseCode`. El generador separa `MEMORY_EVENT_LIMIT` de los rechazos por cola llena en `requests.memoryEventLimitResponses`; el comparador agrega ese contador para cada arquitectura.

`requests.non2xx` cuenta todas las respuestas HTTP fuera del rango 2xx, incluidos los rechazos 409 y 429 esperados. Los timeouts, que no reciben un estado HTTP, se cuentan por separado en `requests.timedOut`.

Para verificar la cola limitada, añade `--allow-full`: las respuestas HTTP 429 a nuevos turnos se contabilizan como rechazos esperados y la ejecución comprueba que la espera no supera `maxWaitingTickets`. Si no se crea ningún turno nuevo porque la cola ya estaba llena, el ritmo de admisión aparece como «No aplica»; cuando sí se crean turnos, esa comprobación sigue siendo obligatoria. Las respuestas con código `MEMORY_EVENT_LIMIT` se identifican aparte y siempre marcan la ejecución como fallida, aunque uses `--allow-full`.

Para simular una actividad con la cola cerrada, añade `--allow-closed`: los HTTP 409 de `POST /api/join` se contabilizan como rechazos esperados y se comprueba que todos los visitantes recibieron esa respuesta. Si no se admite a nadie, el ritmo aparece como «No aplica». Puedes combinarlo con `--allow-full` cuando el escenario pueda encontrar ambas condiciones.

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

Redis escucha solo en `127.0.0.1:6380` y guarda sus datos en el volumen `redis-data`. Configura `REDIS_URL` para apuntar a otra instancia y `EVENT_ID` para elegir la actividad predeterminada; si no está definido o está vacío, el valor predeterminado es `demo`. El parámetro `?event=...` puede seleccionar otras actividades sin reiniciar el servicio. Redis conserva configuración y turnos después de reiniciar la API.

En Node.js con Redis, una actividad sin solicitudes se retira de la memoria y cierra su conexión; al volver a solicitarla, la API la reconstruye con la configuración y los turnos persistidos. `REDIS_EVENT_IDLE_TTL_SECONDS` controla el plazo (900 segundos por defecto, entre 60 y 86400); Docker Compose lo reenvía desde el entorno del host. Para despliegues públicos, limita los IDs con `ALLOWED_EVENT_IDS`.

### Versión edge con Cloudflare Workers

La implementación edge expone las mismas rutas que la API tradicional. Cada actividad se enruta a un Durable Object con estado SQLite y un alarm persistente que controla el ritmo de admisión. Wrangler usa almacenamiento local para desarrollo; no hace falta levantar Redis. `EVENT_ID` determina la actividad predeterminada y `?event=...` selecciona actividades aisladas. `npm run edge:dev` habilita IDs dinámicos para los ejemplos locales; el despliegue usa una lista restringida que se puede ampliar en `wrangler.jsonc`.

```bash
npm install
npm run edge:dev
```

Abre <http://localhost:8787>. Puedes enviar la misma carga de visitantes a esta implementación con:

```bash
npm run load -- --url http://localhost:8787 --event prueba-1 --users 50 --concurrency 10 --polls 3
```

La configuración del Durable Object, los assets, sus migraciones SQLite y los valores iniciales están en `wrangler.jsonc`. El despliegue solo permite la actividad predeterminada `sala-espera-demo-v1`; antes de publicar, amplía `ALLOWED_EVENT_IDS` con los eventos y prefijos autorizados. `npm run edge:dev` habilita el comodín solo para el entorno local, para que las actividades de ejemplo y las cargas de prueba sigan funcionando. Para publicar en una cuenta Cloudflare autenticada, ejecuta `npm run edge:deploy`.

Con ambas API en marcha, ejecuta el mismo escenario de forma secuencial contra cada una y guarda los informes:

```bash
npm run compare -- --traditional http://localhost:3000 --edge http://localhost:8787 --event prueba-1 --repeats 5 --users 50 --concurrency 10 --polls 3 --out results/comparison.json
```

El comando reutiliza el generador de carga y hace tres repeticiones por defecto. Alterna qué arquitectura empieza y usa actividades independientes con sufijos `-r1`, `-r2`, etc. `--repeats N` permite entre 1 y 20 repeticiones; `--event PREFIJO` elige el prefijo (si se omite, genera uno aleatorio). `--out` recibe la ruta del JSON y guarda el Markdown con el mismo nombre base; evita la extensión `.md` para no confundir ambos archivos. Si una arquitectura falla o interrumpes el proceso con Ctrl+C o SIGTERM antes de producir el informe final, `--out` guarda un JSON y un Markdown parciales con los parámetros del escenario, las repeticiones completadas, los resultados disponibles y el punto de interrupción. El límite de espera por petición es de 10000 ms y `--request-timeout-ms N` lo configura para las dos arquitecturas. El informe JSON conserva cada ejecución, declara `schemaVersion` y `status` (`complete` o `partial`), y registra hora de inicio, hora de generación, duración total y la versión de Node, el sistema, la arquitectura y una estimación del paralelismo disponible en la máquina generadora. El Markdown registra esos datos, los endpoints y todos los parámetros del escenario; resume las medianas entre repeticiones de caudal, latencia y tiempos medio, p50 y p95 hasta la admisión; además muestra rangos mínimo–máximo para solicitudes por segundo, latencias media, p50 y p95, y tiempos p50 y p95 hasta la admisión. Incluye una tabla por fase con solicitudes, estados fuera de 2xx, p95 y timeouts. También muestra las duraciones individuales, cuántos turnos aportaron la muestra, los resultados por repetición y las comprobaciones de idempotencia, aforo, límite de espera, orden y ritmo. La comprobación de orden indica cuántos turnos revisó; el estado de la API limita su muestra a 20 por repetición. La validación global replica los resultados de `validation` de cada ejecución e identifica los fallos por backend y número de repetición; `failures` conserva además el ID de actividad y el detalle de cada petición fallida. El Markdown muestra hasta 50 fallos con backend, repetición, visitante, fase, estado HTTP y detalle; avisa si faltan más. El comparador también indica cuántos detalles omitió el generador en cada repetición. Añade `--max-wait-seconds N` para comprobar el p95 de espera en ambos backends; el informe marca «No aplica» cuando no hay turnos admitidos observados. Añade `--allow-full` para aceptar los HTTP 429 esperados al alcanzar el máximo de turnos y `--allow-closed` para contabilizar los HTTP 409 esperados cuando la cola está cerrada; `--enter-admitted` consume en ambas arquitecturas los permisos observados como admitidos; `--retry-enter` repite los consumos exitosos para comparar su idempotencia y activa también `--enter-admitted`. Las filas del informe marcan los rechazos como permitidos o no permitidos y resumen el consumo de permisos según las opciones activadas. Los datos de cada actividad permanecen en Redis o Durable Objects después de la prueba; utiliza un prefijo reconocible para encontrarlos. En el cambio porcentual, un valor positivo en solicitudes/segundo favorece edge; en latencia positiva significa que edge tardó más. El informe añade `pairedComparison` con mediana y rango de las diferencias Edge menos Node dentro de cada repetición. En caudal, un valor positivo indica más solicitudes por segundo en Edge; en latencia de respuesta y espera de admisión, indica que Edge tardó más. Cuando faltan muestras válidas, deja el valor sin calcular.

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

Los valores iniciales también se pueden cambiar con `PORT` (3000 por defecto, entre 1 y 65535), `CAPACITY`, `MAX_WAITING_TICKETS`, `WAITING_TIMEOUT_SECONDS`, `ADMISSIONS_PER_SECOND`, `PERMIT_TTL_SECONDS`, `ACCEPTING` (`true` por defecto), `PAUSED` (`false` por defecto) y `REQUIRE_ADMIN_TOKEN` (`false` en Node.js si no se configura). El `wrangler.jsonc` activa `REQUIRE_ADMIN_TOKEN` para el despliegue; `npm run edge:dev` lo desactiva solo en local. En Compose, `PORT` permanece en 3000 para que coincidan el puerto publicado y el chequeo de salud. El aforo, las admisiones por segundo y la duración del permiso admiten valores entre 1 y 10000. Las configuraciones ya guardadas en Redis o Durable Objects por versiones anteriores pueden conservar valores mayores hasta que se ajusten desde el panel. El máximo de espera predeterminado es 10000 y puede ajustarse entre 1 y 1000000; también se cambia desde el panel de operador. Los turnos en espera caducan tras 900 segundos sin actividad por defecto; cada consulta de turno renueva la actividad y el límite configurable va de 60 a 86400 segundos. El valor se puede cambiar desde el panel de operador. Por ejemplo:

```bash
CAPACITY=5 WAITING_TIMEOUT_SECONDS=600 ADMISSIONS_PER_SECOND=1 PERMIT_TTL_SECONDS=20 npm start
```

En PowerShell, usa `$env:CAPACITY=5` (y los nombres equivalentes) antes de `npm start`.

### API local

El contrato OpenAPI 3.1 de las rutas, parámetros, respuestas, errores y modelos está en [`openapi.yaml`](openapi.yaml).

Las rutas conocidas responden HTTP 405 si se usan con un método no admitido e incluyen el encabezado `Allow` con los métodos disponibles. Node.js y Cloudflare Worker comparten la misma tabla de rutas para mantener ese comportamiento alineado.

Los recursos estáticos admiten `GET` y `HEAD`; cualquier otro método responde HTTP 405 con `Allow: GET, HEAD` en ambas arquitecturas. Node añade `ETag` y `Last-Modified` para que las peticiones condicionales reciban HTTP 304 cuando el archivo no ha cambiado. En Node, las cabeceras deben completarse en 10 segundos y la petición completa en 30 segundos; si vence el límite, el servidor cierra la conexión con HTTP 408.

`WAITING_TIMEOUT_SECONDS` configura la caducidad por inactividad en Node.js, Docker Compose y Wrangler (900 segundos por defecto, de 60 a 86400). Las consultas de `GET /api/tickets/:id` renuevan el turno; los turnos inactivos se marcan como caducados y cuentan en `queue_expired_tickets_total`. La interfaz distingue esta caducidad de la de un permiso de admisión y muestra el total de caducados en el panel. `queue_join_rejected_full_total` y `queue_join_rejected_closed_total` cuentan las solicitudes nuevas rechazadas por saturación y por cierre de cola; `queue_waiting_timeout_seconds` expone el límite de inactividad y `queue_oldest_wait_seconds` el tiempo acumulado del turno más antiguo.

La API y los recursos estáticos incluyen una política CSP que limita scripts, estilos, fuentes y conexiones; también prohíben el framing, el sniffing de tipos MIME y el acceso del navegador a cámara, micrófono y geolocalización.

El panel muestra cuántas solicitudes nuevas se rechazaron porque la cola estaba llena o cerrada; ambos contadores se reinician junto con las métricas de la actividad. También distingue los turnos admitidos con permiso vigente de las entradas cuyo permiso ya se consumió.

`POST /api/join` y `PATCH /api/settings` requieren `Content-Type: application/json` para sus cuerpos; si se envían con otro tipo, responden HTTP 415. El contrato completo está en [`openapi.yaml`](openapi.yaml).

Las rutas de turno reciben UUID. Los IDs mal formados responden HTTP 400 antes de consultar el almacenamiento; un UUID válido sin turno correspondiente responde HTTP 404.

- `GET /api/state`: configuración y métricas de la simulación, incluida la antigüedad del turno más antiguo en segundos.
- `GET /api/metrics`: métricas agregadas en formato Prometheus 0.0.4 para scraping; admite el mismo parámetro `?event=...` que el resto de rutas. Las consultas de métricas y salud se excluyen de los contadores de solicitudes, errores y latencia para no alterar las cifras observadas.
- `POST /api/join` con `{"clientId":"550e8400-e29b-41d4-a716-446655440000"}`: crea o recupera el turno del visitante; `clientId` debe ser un UUID v4 generado aleatoriamente y mantenerse privado porque permite recuperar el turno. Devuelve HTTP 409 si la cola está cerrada y HTTP 429 si alcanzó el máximo de espera. Quien ya tiene turno activo puede recuperarlo aunque la cola esté cerrada o llena.
- `GET /api/tickets/:id`: consulta posición y estado. El resumen público de `/api/state` muestra posición y hora de entrada, pero no revela IDs de turnos.
- `DELETE /api/tickets/:id`: cancela un turno que sigue esperando; repetir la petición devuelve el estado cancelado y un turno caducado devuelve su estado terminal. Los turnos admitidos o ya consumidos no se cancelan.
- `POST /api/tickets/:id/enter`: consume el permiso de admisión; la operación es idempotente y repetirla devuelve el turno `entered` sin volver a contar el consumo.
- `PATCH /api/settings`: actualiza `capacity`, `maxWaitingTickets`, `waitingTimeoutSeconds`, `admissionsPerSecond`, `permitTtlSeconds`, `paused` o `accepting` (los dos últimos son booleanos). El cuerpo debe incluir al menos un ajuste. `waitingTimeoutSeconds` determina cuánto puede permanecer inactivo un turno antes de caducar. No se puede bajar `capacity` ni `maxWaitingTickets` por debajo de las plazas ocupadas o los turnos que esperan; la API responde HTTP 409 y conserva la configuración vigente.
- `POST /api/reset`: elimina los turnos y reinicia las métricas de la actividad seleccionada; conserva la configuración. La petición completada no se cuenta después del reinicio; los intentos fallidos sí se registran.
- `GET /api/health`: disponibilidad del almacenamiento y nombre del backend activo.

`GET /api/health` también informa qué almacenamiento está activo (`memory`, `redis` o `cloudflare-durable-objects`).

La comprobación de salud ignora `?event` y usa la actividad predeterminada. Así, las sondas no crean instancias adicionales en modo `memory` o Redis.

El límite de admisiones se aplica por ventana de segundo de reloj y por actividad en los tres almacenamientos; la implementación en memoria mantiene el mismo contador que Redis y Durable Objects.

Cuando `ADMIN_TOKEN` está configurado, `PATCH /api/settings` y `POST /api/reset` requieren `Authorization: Bearer <token>` y responden HTTP 401 si falta o no coincide. Con `REQUIRE_ADMIN_TOKEN=true`, también responden HTTP 401 si el secreto no se ha configurado; así ningún operador puede hacer cambios accidentalmente en un despliegue sin secreto. El panel pide confirmación antes de reiniciar la actividad. El token no forma parte del JSON de ajustes ni de la respuesta de la API.

Los detalles de turnos consumidos, caducados y cancelados se eliminan automáticamente después del plazo definido en `TERMINAL_RETENTION_DAYS`, cuyo valor predeterminado es siete días. Configura un entero de 1 a 365 días en el entorno de Node.js/Docker Compose o en `wrangler.jsonc`; los valores ausentes o inválidos vuelven a siete días. Las métricas acumuladas se conservan; el total de admisiones consumidas sigue contando para el aforo aunque se elimine el detalle del turno. Por eso, consultar un turno terminado después de ese plazo devuelve HTTP 404.

La interfaz permite salir de la fila antes de la admisión. La cancelación libera la posición de espera inmediatamente, aparece en la métrica «Salieron» y el mismo navegador puede pedir un turno nuevo; después de la admisión, el sistema devuelve HTTP 409 para no liberar una plaza mientras el permiso aún está vigente. Desde la configuración también se puede cerrar la cola a nuevos turnos o pausar las admisiones: cerrar la cola conserva y sigue procesando los turnos existentes, mientras que pausar detiene su avance. Los permisos ya emitidos conservan su caducidad; la pantalla muestra una cuenta atrás aproximada mientras el permiso está vigente y destaca en rojo los últimos diez segundos. Para turnos dentro de las plazas disponibles, la pantalla muestra una orientación de espera basada en el ritmo configurado. No da una ETA cuando la pausa está activa, el aforo está completo o las plazas disponibles no alcanzan la posición del turno; si pierde la conexión, avisa que la estimación se actualizará al restablecerla. El panel muestra cuánto lleva esperando el turno más antiguo y registra hasta 60 lecturas recientes de personas esperando, plazas ocupadas y entradas consumidas; conserva el historial separado por actividad al recargar dentro de la misma pestaña, permite descargarlo como CSV (incluye la antigüedad de la espera más larga) o limpiarlo sin alterar la cola. También se limpia al reiniciar la actividad desde el panel. El navegador conserva el identificador de turno ante errores temporales, limita cada solicitud a ocho segundos, espacia los sondeos cuando el servicio falla y los pausa mientras la pestaña está oculta. Cuando el navegador detecta una desconexión, la interfaz lo anuncia; al detectar que vuelve la conexión, consulta la sala inmediatamente. Si el navegador bloquea `localStorage`, conserva el turno en memoria y avisa de que puede perderse al recargar; si bloquea `sessionStorage`, avisa de que el historial y el token guardados en la sesión pueden perderse al recargar.

La exportación CSV del historial incluye admisiones con permiso vigente, entradas consumidas, caducidades, cancelaciones, rechazos por cola llena o cerrada y errores, además de espera, aforo y antigüedad de la espera más larga. Las muestras guardadas por versiones anteriores dejan vacías las columnas nuevas.

El gráfico histórico compara la fila en espera, las plazas ocupadas y las entradas consumidas con una línea discontinua del aforo, que cambia junto con la configuración. La distancia horizontal representa el tiempo transcurrido entre lecturas; un corte en las líneas señala que faltaron lecturas durante más de dos intervalos normales de sondeo. También muestra la hora de la primera y la última lectura guardadas para identificar el intervalo representado.

## Terminado cuando

En una ráfaga de solicitudes, la sala conserva sus invariantes, permite repetir solicitudes sin duplicar admisiones y produce métricas con las que se pueden comparar las dos arquitecturas. El README o una nota de resultados explicará qué límites aparecieron.

## Fuera del primer prototipo

Pagos, venta de entradas real, colas globales multi-región y medidas anti-fraude avanzadas. La finalidad es aprender el control de acceso y la capacidad, no operar un evento real.
