# PetCare Orchestration Service

Orquestador del proceso Saga entre los módulos de Payment, Booking y
Notification del backend PetCare.

## Flujo

1. Payment publica `payment.confirmed`.
2. El orquestador persiste la Saga y un mensaje outbox `booking.confirm`.
3. Booking actúa como transacción pivote y publica `booking.confirmed`.
4. El orquestador solicita `notification.send-booking-confirmed`.
5. Notification publica `notification.sent` o `notification.failed`.

Si la confirmación de Booking falla, se ejecutan las transacciones
compensables `payment.refund` y `booking.cancel`. Las notificaciones y las
compensaciones usan reintentos con backoff y límite de intentos.

## Consistencia

- Las tablas `saga_instances`, `saga_steps` y `saga_outbox_messages` se
  administran mediante migraciones TypeORM.
- Cada cambio de estado y alta de mensaje outbox ocurre en una transacción
  local ACID.
- El outbox evita perder comandos entre la confirmación de la base de datos y
  la publicación RabbitMQ. Los consumidores deben ser idempotentes porque una
  publicación puede repetirse después de un reinicio.
- RabbitMQ usa mensajes persistentes, confirmación del broker y colas DLQ.

## Configuración

```bash
cp .env.example .env
npm install
npm run migration:run
npm run start:dev
```

Configura `CLOUDAMQP_URL` o `RABBITMQ_URL`. Para MySQL se pueden usar las
variables `ORCHESTRATION_MYSQL_*`; si no existen, el servicio reutiliza las
variables `MYSQL_*`.

## Verificación

```bash
npm run lint
npm test -- --runInBand
npm run build
```
