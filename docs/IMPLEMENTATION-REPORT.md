# Versión 0.1.18: sincronización híbrida y dashboard minimalista

Implementación de la versión 0.1.18, basada en
`e0af6fcb726e7a1f0b5ab43e9228e812fa36160f`. La publicación fue autorizada por el
usuario después de completar y revisar la implementación local.

## 1. Arquitectura anterior

El arranque, los eventos locales, la conectividad, el regreso a la aplicación y
la acción manual llamaban al motor; un temporizador comprobaba ETags remotos.
`engine.sync()` compartía la promesa activa: una activación remota recibida a
mitad del trabajo no garantizaba otro recorrido inmediato. El polling posterior
terminaba recuperándola. El árbol ya tenía ETags por directorio, descubrimiento
incremental, IDs para movimientos y protección ante listados incompletos.
El motor ya resolvía conflictos, recuperaciones, prioridades locales y reintentos.
La [auditoría y el diagrama Mermaid](ARCHITECTURE.md) detallan estas piezas.

## 2. Arquitectura resultante

SSE y polling detectan posibles cambios; un coordinador central agrupa todas las
activaciones y ejecuta el motor existente. Los avisos SSE nunca descargan ni
borran archivos. La reconciliación de ETags sigue siendo la autoridad. El trabajo
recibido durante un ciclo queda pendiente para otro, sin operaciones incompatibles
en paralelo, incluso durante acciones de conflictos y recuperación.

## 3. Decisiones y comprobaciones oficiales

Se contrastaron el endpoint SSE, el proxy, app-auth, clientlog y sus esquemas con
el código oficial. En OpenCloud 9.3.0 real, Obsidian Linux pudo abrir el stream
con la credencial existente mediante Basic en un encabezado. `requestUrl()`
permanece para WebDAV; SSE utiliza `fetch` con stream y cancelación. No se añaden
servicios, dependencias, transporte Node, credenciales en URLs ni excepciones TLS.
Ambos transportes conservan la exigencia HTTPS existente, salvo desarrollo local.

OpenCloud desactiva replay: `Last-Event-ID` no recupera de forma fiable eventos
perdidos. Cada conexión y el temporizador de seguridad reconcilian ETags. Los
movimientos entre espacios no siempre informan del origen: incluso un destino
ajeno puede requerir comprobar el vault. No se excluyen eventos por compartir
usuario. Véanse [fuentes, configuración y límites](SSE.md).

## 4. Archivos creados y modificados

| Área | Archivos |
| --- | --- |
| Nuevos componentes | `src/sync/config.ts`, `sse.ts`, `events.ts`, `triggers.ts` |
| Integración y configuración | `src/main.ts`, `settings.ts`, `settings-data.ts`, `types.ts` |
| Autenticación compartida | `src/util.ts`, `dav.ts`; sin cambiar el protocolo DAV |
| Dashboard | `src/view.ts`, `styles.css` |
| Pruebas nuevas | `tests/sse.test.ts`, `triggers.test.ts`, `hybrid.test.ts`, `sync-fixture.ts` |
| Workloads y pruebas reales | `scripts/sse-fixture.ts`, `stress-hybrid.ts`, `api-sse.mjs`, `obsidian-live.py` |
| Contratos y automatización | `postman/collections/opencloud-sse/`, `package.json`, workflows CI/release |
| Documentación | `README.md`, `AGENTS.md`, `CHANGELOG.md`, `docs/ARCHITECTURE.md`, `SSE.md`, `TESTING.md`, `PERFORMANCE.md`, `NETWORK-SIMULATION.context.yaml`, este informe |
| Evidencias | Informes nuevos `artifacts/*hybrid*`, regresiones, autenticación e investigación SSE; capturas del dashboard |

`src/engine.ts` y `src/tree.ts` permanecen intactos. No cambian las reglas de
archivos, la propagación de borrados ni los formatos de conflictos y caché.

## 5. Funcionalidades implementadas

- Hybrid, Real-time y Polling only; nuevas instalaciones híbridas y migración
  conservadora de configuraciones anteriores a polling fijo, sin perder estado.
- Parser SSE acotado: fragmentos UTF-8, CR/LF, comentarios, mensajes multilínea,
  validación de payloads, cancelación y descarte de conexiones antiguas.
- Reintentos exponenciales con jitter, clasificación de incompatibilidad,
  rechazo de autenticación, Retry-After y recuperación automática.
- Polling fijo/adaptativo; reconciliación independiente; triggers de inicio,
  cambios, conectividad, reanudación, foco, manual y reintentos.
- Cola pendiente sin perder activaciones; memoria acotada ante tormentas;
  checkpoints pequeños de ediciones offline o con detección suspendida.
- Dashboard minimalista: estado, acciones, progreso solamente cuando procede,
  última sincronización con fecha/hora y control compacto de pantalla. Errores y conflictos
  relevantes quedan visibles. Diagnóstico, contadores, reglas, historial y
  recuperación se consultan en Details, cuyo estado se conserva al actualizar.
- En Real-time, un fallo de detección muestra un aviso breve: no se oculta tras
  el estado de archivos sincronizados ni se habilita polling frecuente a escondidas.

## 6. Pruebas y resultados

**266 pruebas automatizadas aprobadas**, además de tipos, compilación y control
del bundle sin módulos Node/Electron. Contratos SSE: dos peticiones y cuatro
aserciones aprobadas; lint de la colección sin errores. No existe comando ESLint
independiente. Los [comandos y resultados](TESTING.md) distinguen simulación,
fuente oficial, comprobaciones reales y fallos de observación.

El workload híbrido de **50.000 notas y tres clientes** pasó con carpetas
complejas, eventos masivos/duplicados, edición y movimientos durante descargas,
cliente offline con reinicio, eco de escrituras propias, fallback y reconexión,
y recuperación de eventos perdidos. También pasaron regresiones de escala,
movimientos, importación, adjuntos y ocho perfiles de red con cortes y fallos.

Obsidian Linux y el NAS real validaron streaming, cambios de archivos/carpetas,
conflictos, fallback, recuperación, reconciliación real a 30 segundos, cambios
offline tras recargar el plugin y diseño estrecho. Las mutaciones reales se
limitaron a una carpeta de prueba aislada, eliminada al finalizar. El informe
nativo contiene el SHA del bundle ejecutado. Un intento intermedio falló por
cierre de una conexión GET de observación; se conserva el diagnóstico y no se
cuenta como una ejecución completa aprobada.

## 7. Compatibilidad verificada

Ejecución real: **Obsidian 1.15.1 en Linux y OpenCloud 9.3.0**. Código fuente
contrastado en v1.0.0, v4.0.11, v7.2.7, v9.3.0 y main; esto no demuestra ejecución
en todas esas versiones. Tests de transporte ausente/incompatible y un bundle
solo de APIs web/Obsidian protegen el fallback, sin equivaler a pruebas físicas.

## 8. Limitaciones pendientes

No se han probado dispositivos Android/iOS, Windows/macOS ni todas las rutas
CORS/Cloudflare. La vista estrecha es una previsualización CSS en escritorio.
No se promete ejecución continua en segundo plano móvil. Algunas conexiones
quietas tardaron en entregar encabezados; el motivo exacto no está establecido.
La prueba estimula su carpeta sintética, pero el plugin no escribe heartbeats.
El keepalive del servidor queda como lo tenga el administrador.

Eventos sin ruta/scope concluyente requieren una comprobación incremental. SSE
no aporta atomicidad ni modifica las limitaciones ya documentadas de GET/DELETE
condicional en el NAS. Las pruebas no demuestran ausencia de toda carrera posible,
ni pérdida cero ante cualquier caída abrupta fuera de los checkpoints existentes.

## 9. Rendimiento medido y estimado

Tres importaciones de 50.000 notas: **62,6 s**; workload completo: **116,1 s**,
incluyendo esperas deliberadas. RSS máximo agregado del modelo: **1.751 MiB**
para servidor y tres vaults en un proceso; no es memoria por móvil. Cada cliente
termina con una comprobación caliente de **1 petición, 0 lecturas y 0 escrituras**.
Durante tres segundos conectados no hubo tráfico WebDAV de reposo; la prueba
nativa también verificó cinco segundos sin peticiones.

El coordinador ejecutado con reloj virtual durante un día quieto, excluyendo
arranque, realiza **43.200 → 288 comprobaciones**, una reducción del **99,33 %**.
No es un benchmark de 24 horas en un dispositivo: eventos, reconexiones, foco,
transferencias y reintentos añaden tráfico. Véase [rendimiento](PERFORMANCE.md).

## 10. Mejoras futuras

Validar iOS/Android y otros escritorios reales; medir batería y memoria por
cliente; contrastar distintos proxies con SSE keepalive; ampliar la matriz de
versiones reales de OpenCloud. Si OpenCloud añade replay durable o informa origen
y destino completos en eventos, se podrá reducir la reconciliación conservadora
sin debilitar la integridad. La publicación de 0.1.18 fue autorizada posteriormente por el usuario.
