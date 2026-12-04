# Arquitectura — Backend (`../dentalos-api/`)

> **Fuente de verdad:** `../dentalos-api/CLAUDE.md`. Este archivo es un resumen para orientarte desde el repo del frontend. Para tocar la API, leé el CLAUDE.md del backend.

Fastify 4, Node ≥20, TypeScript **ESM** (`"type":"module"` → imports relativos con extensión `.js`). `tsconfig` con `strict: false`.

## Procesos

- `src/server.ts` — HTTP. Bootstrap: helmet, CORS (`ALLOWED_ORIGINS`), `trustProxy` = cantidad de saltos (`TRUST_PROXY_HOPS`, default 1: la IP sale del valor que agrega Railway, no del que manda el cliente), rate-limit global (200/min/IP, **in-memory**, no compartido entre instancias) + límites propios en login (20/15 min por IP y 10 fallos/15 min por cuenta en Redis) y registro (5/h), decorator `authenticate`, `installAccessPolicy` + `installAccessLog` (antes de las rutas), registro de routers por módulo con prefijo, error handler global (ZodError → 400; en prod los 5xx con detalle técnico se reemplazan por un mensaje genérico + `request_id`), graceful shutdown, warm-up + keep-alive de Supabase. Swagger en `/docs` solo fuera de producción.
- `src/worker.ts` — proceso **separado** (Railway service aparte) que corre el worker BullMQ de notificaciones. No vive dentro del HTTP.

## Capas

No hay separación estricta controller/service/repository: cada módulo es `src/modules/<m>/routes.ts` con la lógica adentro (deuda técnica reconocida "god routes" — D1). Excepciones con lógica extraída: `notifications/{service,quota,inbox}.ts`, `subscription/plans.ts`, `lib/afip*.ts`, `lib/invoice-pdf.ts`.

- `src/lib/supabase.ts` — **dos clientes**: `supabaseForUser(authHeader)` (RLS activo; **solo lecturas** en rutas autenticadas, cacheado por token) y `supabaseAdmin` (service_role, **bypassa RLS**). Desde la 087 `authenticated` no tiene escritura en tablas de negocio: **toda escritura va con `supabaseAdmin`**, con `.eq('clinic_id', …)` en update/delete, `clinic_id` del JWT en insert, y validación de las FKs que manda el cliente con `invalidTenantRef` (`src/lib/tenantRefs.ts`) — imprescindible antes de un upsert con ON CONFLICT.
- `src/lib/redis.ts` — `redisGet/Set/Del`, **fail-soft** (si Redis cae, devuelven null/no-op y el caller va a la DB).
- `src/lib/afip-wsaa.ts` (ticket WSAA), `afip-wsfev1.ts` (CAE), `afip.ts`, `invoice-pdf.ts` (PDF+QR).
- `src/lib/crypto/*` — envelope encryption (AES-256-GCM, DEK por clínica en AWS KMS). `src/lib/appointmentNotes.ts` — cifrado de notas de turnos (escribe `*_enc` + plano NULL; lee con fallback a plano hasta el contract).
- `src/lib/accessPolicy.ts` — permisos por rol/ruta + revocación (`401 USER_INACTIVE` si el profesional está desactivado o no existe). `src/lib/accessLog.ts` — registro de lecturas clínicas en `access_log` (`LOGGED_ROUTES`).
- `src/lib/sanitizeHtml.ts` — sanitizador del HTML de consentimientos. `src/lib/fileType.ts` — content-type de uploads por magic bytes. `src/lib/email.ts` — confirmación de cuenta vía `auth.admin.generateLink` + Resend (el signup público de Supabase está deshabilitado).
- `src/types/database.ts` — tipos TS de las tablas.

## Auth y multi-tenancy (lo más importante)

- `authenticate` verifica el JWT de Supabase con **jose + JWKS**, exigiendo `iss` = `<SUPABASE_URL>/auth/v1` (override `SUPABASE_JWT_ISSUER`) y `aud` = `authenticated`, y extrae a `request` desde **`app_metadata`** (solo lo escribe el service_role): `clinicId`, `professionalId` (o `sub`), `userRole`. El fallback a `user_metadata` está apagado (`AUTH_ALLOW_USER_METADATA=false`). Luego `accessPolicy` toma rol/permisos/`is_active` de la base (cache 60 s).
- **Toda query de tenant filtra por el `clinic_id` del JWT**, nunca por valores del cliente.
- Roles: `owner`, `admin`, `professional`, `receptionist`.

## Módulos (prefijo de ruta)

`auth`, `patients`, `appointments`, `payments` (+quotes legacy), `quotes`, `treatments` (odontograma/sesiones/diagnósticos), `invoices` (AFIP), `finance` (KPIs/analytics/movimientos vía RPC), `expenses`, `professionals` (+invites, settings WhatsApp, config AFIP), `subscription`, `notifications` (+inbox in-app +webhooks Twilio), `consents`, `schedule-blocks`, `integrations` (Zapier), `booking` (**público** `/public/booking`), `mercadopago`, `nave`. Catálogo de rutas: `../reference/api-map.md`.

## Convenciones de la API

- Validación con **zod** en cada handler (`Schema.parse(request.body/query)`).
- Respuestas `{ data, meta? }`; errores `reply.code(n).send({ error })`.
- Soft-delete con `deleted_at` (pacientes, pagos). Filtrar `.is('deleted_at', null)`.
- Paginación `limit`/`offset` con `range()`; columnas explícitas en listados (no `SELECT *`).
- Zona horaria de negocio hardcodeada **America/Argentina/Buenos_Aires** (UTC-3). Cuidado al armar rangos de día (deuda D3).

## Booking atómico / concurrencia

Crear turnos **siempre** vía RPC `book_appointment` (migración 029): `SELECT … FOR UPDATE` sobre el profesional + chequeo de disponibilidad + insert en una transacción → sin doble-booking. Error `P0001` = slot ocupado → responder 409. Lo usan `appointments`, `booking` e `integrations`.

## Caches Redis (clave → TTL)

`dash:<clinic>:<prof>:<date>` 2min · `me:<prof>:<clinic>` 5min · `sub:<clinic>` 24h · `prof:list:<clinic>` 5min · `wa:<clinic>` 5min · `patient:*` 2–30min · cuota WhatsApp (contador atómico). Al mutar, invalidar con `redisDel`.

## Variables de entorno (solo nombres)

`SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `REDIS_URL`, `ALLOWED_ORIGINS`, `APP_URL`/`FRONTEND_URL`, `API_BASE_URL`, `PORT`, `NODE_ENV`, `LOG_LEVEL`, `TWILIO_*`, `MP_ACCESS_TOKEN`/`MP_WEBHOOK_SECRET`, `NAVE_*`, `ZAPIER_API_KEY`/`ZAPIER_CLINIC_ID`, `WHATSAPP_SHARED_BRAND`. `.env` no trackeado.

## Deuda técnica (de la auditoría)

God routes (D1), `request as any` sin tipar (D2), timezone hardcodeada (D3), lógica duplicada quotes↔payments (D4), Zapier fuera de alcance. Detalle en `../dentalos-api/.claude/auditoria_tecnica.md`.
