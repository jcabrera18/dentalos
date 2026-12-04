# Arquitectura — Integraciones externas

Detalle de implementación en el backend (`../dentalos-api/src/modules/` y `src/lib/`). Resumen y puntos críticos acá.

## Twilio — WhatsApp (recordatorios y mensajería)
- `notifications/service.ts` (worker) renderiza y envía; `notifications/routes.ts` expone envío manual, recordatorios masivos y webhooks.
- Cola BullMQ `appointment-notifications`. Tipos: `confirmation`, `reminder_24h`, `reminder_2h`, `cancelled`. Se programan al crear/reprogramar turno (`scheduleAppointmentNotifications`, fire-and-forget); `jobId` determinístico por turno+tipo para cancelar/reemplazar.
- **Cuándo se envían los recordatorios**: `src/lib/reminderSchedule.ts` (puro, con tests). `reminder_24h` = noche anterior (default 20:00) y `reminder_2h` = mismo día, solo fuera de la franja silenciosa (21:30–08:00); se descarta el aviso si sale menos de `min_hours_since_booking` (default 8h) después de dar el turno. Política en `clinics.settings.whatsapp.reminders` (si falta, se deduce de `reminder_hours_before`). El worker vuelve a validar al enviar: demora el job si llega antes de `scheduled_for` y lo marca `skipped` (`stale` | `quiet_hours` | `appointment_inactive`) si ya no tiene sentido. Al cambiar la política se recalculan los turnos futuros (`rescheduleClinicReminders`). Detalle en `docs/WHATSAPP_REMINDERS_PLAN.md`.
- Usa **Content Templates** de Twilio (`TWILIO_CONTENT_SID_*`). Config de WhatsApp por clínica en `clinics.settings.whatsapp`, cacheada en Redis 5min (`wa:v2:<clinic>`, se invalida al guardar).
- Avisos al contacto/tutor: variante opcional `TWILIO_CONTENT_SID_<TIPO>_CONTACT` (o `content_templates.<tipo>_contact` por clínica) con las mismas variables + `{{6}}` = nombre del paciente. Hay que crearlas y aprobarlas en Twilio/Meta; sin ellas el contacto recibe la plantilla estándar ("tu turno").
- **Webhooks**: `POST /notifications/inbound` (el paciente confirma/cancela su turno respondiendo) y `POST /notifications/status`. Firma `x-twilio-signature` validada (`validateTwilioWebhook`), exigida solo en producción.
- Cuota por plan: contador atómico en Redis (`notifications/quota.ts`), freno según `waMsgMonthlyQuota` del plan. Ver `business-rules.md`.
- Env: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_API_KEY_SID/SECRET`, `TWILIO_WHATSAPP_FROM`, `TWILIO_CONTENT_SID_*`, `TWILIO_WEBHOOK_BASE_URL`, `TWILIO_STATUS_CALLBACK_URL`, `WHATSAPP_SHARED_BRAND`.

## AFIP — Facturación electrónica (Argentina)
- `lib/afip-wsaa.ts` (ticket de acceso WSAA/SOAP), `afip-wsfev1.ts` (solicita CAE), `invoice-pdf.ts` (PDF con QR). Módulo `invoices`.
- **Credenciales por profesional**: `afip_cert` y `afip_key` en la tabla `professionals`. **Datos sensibles**: el `GET /professionals/me/afip-config` solo devuelve flags `has_cert/has_key`, nunca el material.
- Flujo: pago → `POST /invoices` emite CAE → PDF descargable (`GET /invoices/:id/pdf`).

## MercadoPago — Cobro de suscripción
- `POST /mercadopago/preference` crea la preferencia de pago. `POST /mercadopago/webhook`: **verifica firma HMAC** (`MP_WEBHOOK_SECRET`, **fail-closed**) + idempotencia vía tabla `mp_payments`.
- Env: `MP_ACCESS_TOKEN`, `MP_WEBHOOK_SECRET`.

## Nave (Naranja X / Ranty) — Cobro de suscripción (método activo)
- Método de pago **activo** en el frontend; MercadoPago queda como fallback en código. `POST /nave/preference`, `POST /nave/payment-status`, webhooks `POST /nave/webhook/{sandbox,prod}`.
- Idempotencia vía `nave_payments`; verifica el pago contra la API de Nave (estado `APPROVED`).
- Env: `NAVE_CLIENT_ID`, `NAVE_CLIENT_SECRET`, `NAVE_AUDIENCE`, `NAVE_POS_ID`, `NAVE_ENV`. Nota de integración: `.claude/nave-integration.md` (raíz del repo frontend).

## Zapier — Ingesta de turnos (fuera de alcance comercial)
- `POST /integrations/appointments` con header `x-api-key` (`ZAPIER_API_KEY`, comparación constante). `clinic_id` fijo de `ZAPIER_CLINIC_ID`.
- ⚠ Confía en `clinic_id` de env, no multi-tenant real. **No exponer a clientes** sin migrar a keys por clínica (ver auditoría).

## PostHog — Analytics (frontend)
- `app/providers/posthog.tsx` + `pageview.tsx`. Env: `NEXT_PUBLIC_POSTHOG_KEY`, `NEXT_PUBLIC_POSTHOG_HOST`.
- **Sin datos de pacientes** (pentest 2026-11, VOS-07): `autocapture` y session recording apagados, texto enmascarado, y `before_send` sanea las URLs (sin query string, UUIDs → `:id`). No reactivar autocapture/replay dentro de `(app)`.

## Google Ads (gtag)
- `components/GoogleAdsTag.tsx`, cargado **solo** en la landing y en `/register` (antes estaba en el layout raíz y enviaba a Google URLs internas con IDs de pacientes). No agregarlo al login ni a rutas de `(app)`.

## Resend (email transaccional desde la API)
- `../dentalos-api/src/lib/email.ts`: confirmación de cuenta de clínicas nuevas (`auth.admin.generateLink` + plantilla `email-templates/confirm-signup.html`). Necesario porque el signup público de Supabase está deshabilitado. Env: `RESEND_API_KEY` (restringida a envío), `EMAIL_FROM`, `APP_URL`.

## Supabase — Auth + DB + Storage
- Auth: el browser mantiene la sesión; la API verifica el JWT (ver `backend.md`). Storage: bucket `patient-files` (ver `database.md`).

---
**Regla transversal de webhooks**: firma/API-key verificada + idempotencia. No debilitar ni saltear esas comprobaciones al modificar.
