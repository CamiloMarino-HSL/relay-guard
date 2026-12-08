# RelayGuard: proyecto para el portfolio

## Qué hace

RelayGuard recibe eventos de una integración, comprueba que son auténticos y que tienen el formato esperado, y los conserva antes de intentar entregarlos. Si el destino falla, reintenta con esperas progresivas. Cuando no puede recuperarse automáticamente, muestra el problema y permite repetir la entrega conservando el evento original.

Ejemplo: una tienda envía un pedido al ERP. El ERP está caído. La tienda vuelve a enviar el pedido. RelayGuard guarda una sola identidad, bloquea la entrega extra, registra los fallos y permite recuperar el pedido cuando vuelve el ERP.

## Qué demuestra a un cliente

- Diseño de integraciones resistentes a fallos, más allá del caso en el que todo funciona.
- Programación de servidor, API HTTP, base de datos transaccional y tareas en segundo plano.
- Protección contra duplicados, firmas HMAC y validación de contratos.
- Una interfaz operativa con datos persistentes, historial de intentos y exportación de evidencias.
- Pruebas automatizadas de motor, seguridad, API y navegador; revisiones de cuatro agentes con funciones diferentes.
- Capacidad de explicar límites: la entrega es al menos una vez, y el receptor también debe respetar la clave de idempotencia.

## Cómo enseñarlo en una llamada

1. Abre la demo y señala que usa datos ficticios.
2. Selecciona un pedido fallido: se ven los intentos y el error del ERP.
3. Restaura el ERP y repite las entregas pendientes.
4. Explica por qué el pedido rechazado de forma permanente y el de formato inválido siguen requiriendo atención.
5. Envía el mismo evento dos veces en Contract lab: no crea una segunda entrega.
6. Exporta el historial y muestra que las decisiones quedan registradas.
7. Abre el repositorio para enseñar la API real, SQLite, el modelo de estados y las pruebas.

## Texto breve para presentarlo

> Diseñé y desarrollé RelayGuard, una herramienta de fiabilidad para integraciones mediante webhooks. Combina una bandeja persistente en SQLite, autenticación HMAC, control de duplicados, validación de contratos y recuperación de entregas fallidas. Incluye una consola operativa, pruebas automatizadas y una demo interactiva con incidencias reproducibles.

La demo pública funciona en el navegador; el servidor real se ejecuta en local. No incluye una integración con un ERP comercial, clientes reales ni métricas de ahorro inventadas. Puede ampliarse con contratos y adaptadores específicos para un proyecto de cliente.
