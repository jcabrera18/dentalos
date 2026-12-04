# Arquitectura — Base de datos (Supabase/Postgres)

Fuente de verdad: `../dentalos-api/src/supabase/migrations/*.sql` (numeradas 001→050, aplicadas con `npm run migrate`). Las migraciones en `dentalos/{supabase/` son histórico espejo — **no** son las vivas.

## Tablas (todas con `clinic_id` salvo las globales)

| Tabla | Rol |
|-------|-----|
| `clinics` | Tenant raíz. `settings` JSONB incluye config WhatsApp. |
| `professionals` | Usuarios/profesionales de la clínica. Guarda `afip_cert`/`afip_key` (**sensible**). |
| `professional_invites` | Invitaciones por token para sumar profesionales. |
| `patients` | Pacientes. Historia clínica como JSONB (alerts + notas). Soft-delete `deleted_at`. Contacto/responsable único en `contact_*` (078; identidad en claro como el resto de la identidad del paciente, F3). Constancia de autorización de avisos al contacto: `contact_reminders_authorized_at/_by` (079). Vínculos `contact_relationship` ampliados con cónyuge/conviviente/curador/apoyo (080). |
| `appointments` | Turnos. Estados vía enum `appointment_status`. Motivo, notas clínicas y notas internas **cifrados** en `chief_complaint_enc`/`clinical_notes_enc`/`internal_notes_enc` (086, AAD = id del turno); las columnas en claro quedan vacías hasta el contract. |
| `schedule_blocks` | Bloqueos de agenda (no disponible). |
| `treatments`, `treatment_sessions` | Tratamientos y sus sesiones. |
| `odontogram`, `tooth_diagnostics` | Odontograma por diente y diagnósticos (`tooth_diagnostics` creada fuera de migraciones; RLS asegurada en 027). |
| `payments` | Libro contable. **Soft-delete** (30) — nunca se borra físico. |
| `quotes` | Presupuestos (módulo 026). Numeración vía `generate_quote_number`. |
| `invoices` + items | Facturas AFIP con CAE (034/038). |
| `expenses` | Egresos. |
| `indication_templates`, `patient_indications` | Indicaciones al paciente (081). Plantillas por clínica y `discipline` (`items` jsonb, `**negrita**`, `footer_note`, `appointment_types` para sugerir; base en código, copia perezosa). Envíos: `content_enc` cifrado (AEAD, columna `content`), `professional_id` tratante y `sent_by`; solo INSERT/SELECT para `authenticated`. No están en la barrera RLS clínica de 077: el Administrativo puede enviar. |
| `consents`, `consent_templates`, `global_consent_templates` | Consentimientos informados y plantillas (globales + por clínica). Firmante y constancias CCyC art. 26: `signer_type` (`patient`/`guardian`/`patient_and_guardian`), `signer_*_enc`, `guardian_signature_data_enc`, `treatment_invasive` (078/079), `patient_heard`, `signer_identity_verified`, `signer_bond_evidence` (080). |
| `clinical_history_signatures` | Firmas de historia clínica (036). |
| `notifications` | Historial de notificaciones enviadas. |
| `app_notifications` | Inbox in-app (campana del staff, 048–050, con realtime). |
| `mp_payments`, `nave_payments` | Idempotencia de webhooks de cobro de suscripción. |
| `audit_log` | Auditoría de **escrituras** vía `audit_trigger_fn` (patients, payments, appointments, clinical_encounters), diffs sin PHI (denylist; 086 excluye también los `*_enc` de turnos). Solo SELECT para usuarios. |
| `appointment_status_events` | Historial de cambios de estado de turnos (089): estado anterior/nuevo, `is_revert`, quién y rol. Sin PHI, sin FK. Append‑only (trigger); SELECT solo owner/admin de la clínica. Lo escribe la API (fire-and-forget). |
| `access_log` | Registro de **lecturas** de información clínica (085): actor, rol, paciente, recurso, IP, UA, request‑id, status. Sin PHI. Append‑only (trigger, también para service_role); SELECT solo owner/admin de la clínica. Lo escribe la API (`src/lib/accessLog.ts`). |

### Enums
`appointment_status`, `payment_method`, `payment_status`, `treatment_status`, `tooth_condition`, `quote_status`, `consent_status`, `notification_channel`, `plan_type` (free/basic/pro/clinic/enterprise), `subscription_status` (trialing/active/past_due/canceled/paused), `user_role` (owner/admin/professional/receptionist).

### Relaciones clave
`clinics 1─N professionals / patients / appointments / …`. `patients 1─N appointments / treatments / payments / consents / odontogram`. `treatments 1─N treatment_sessions`. FKs con `ON DELETE CASCADE` desde `clinics`/`patients`.

## Vistas (todas `security_invoker = true`)

`v_daily_agenda` (expone `chief_complaint_enc`, 086), `v_daily_cash`, `v_patient_balance`, `v_patient_account_summary`. Todas `security_invoker = true` y solo lectura (083).
⚠ **`CREATE OR REPLACE VIEW` resetea `security_invoker`** → hay que re-aplicarlo (migración 042). Si tocás una vista, verificá que quede en `true` o filtrará sin RLS.

## Funciones RPC

- `book_appointment_v2` (086) — alta de turno atómica con **id generado en la app** y notas ya cifradas (`*_enc`); exige que el profesional sea de `p_clinic_id` y valida el tratamiento. Solo `authenticated`/`service_role`. La v1 (029/043) queda hasta el contract de turnos; `anon` ya no la ejecuta (083).
- `search_patients` (022) — búsqueda con prefix matching.
- `finance_kpis`/`finance_analytics`/`finance_movements` (032) · `payments_summary_period` (015) · `clinical_stats`/`clinical_period_kpis` (046) · `get_dashboard_summary` (044).
- `current_clinic_id()` / `current_user_role()` — leen el claim top‑level o `app_metadata` del JWT (**082 eliminó el fallback a `user_metadata`**, que el usuario podía escribir: pentest VOS‑01). Base de todas las policies RLS.
- `current_app_role()` (077) — rol leído **solo** de `app_metadata`. Usar este en policies: `current_user_role()` toma primero el claim top-level `role` (`authenticated`), que no castea a `user_role`.
- `assert_clinic_access`, `onboard_clinic`, triggers `set_updated_at`/`audit_trigger_fn`/`update_patient_last_appointment`/`update_treatment_*`.

⚠ Las funciones **`SECURITY DEFINER` bypassan RLS**: deben validar `p_clinic_id` internamente, no confiar en el parámetro del cliente. Aplica a `search_patients`, `finance_*`, `payments_summary_period`, `book_appointment`. Ver endurecimiento en 043.

## RLS

Activo en todas las tablas de tenant. Policies filtran por `current_clinic_id()`. **077**: policies `RESTRICTIVE` `no_clinical_for_receptionist` en tablas clínicas (`patient_clinical_histories`, `clinical_history_signatures`, `clinical_encounters`, `clinical_encounter_signatures`, `odontogram`, `tooth_diagnostics`, `treatments`, `treatment_sessions`, `consents`) → el rol Administrativo no lee ni escribe filas aunque sea de la clínica. Migraciones de seguridad relevantes: **016** (fixes iniciales), **027** (hardening + fallbacks del claim), **042** (security_invoker en vistas), **043** (secure definer), **082** (sin `user_metadata` en RLS + cierre de Storage), **083** (`authenticated` sin INSERT/UPDATE/DELETE en tablas de gestión, legales y borrados físicos; vistas solo lectura; default privileges sin escritura → toda tabla nueva necesita `GRANT` explícito), **084** (consentimientos inmutables + `content_sha256`), **085** (`access_log`), **086** (notas de turnos cifradas), **087** (`authenticated` sin INSERT/UPDATE/DELETE en ninguna tabla de negocio: la API escribe todo con service_role; los usuarios solo leen, con RLS). Índices de performance: **031**.

## Storage

Bucket privado **`patient-files`** (045) para archivos clínicos (radiografías, PDFs). **Sin políticas RLS para usuarios** → solo `service_role` (la API) opera el bucket y sirve URLs firmadas. Nunca exponer al cliente. ⚠ En prod existían 3 políticas creadas a mano desde el dashboard que abrían el bucket a cualquier `authenticated`; se eliminaron el 2026‑11‑30 (082). **No crear políticas de Storage desde el dashboard.** Content‑type de los uploads decidido por magic bytes (`src/lib/fileType.ts`).

## Al cambiar el esquema

1. Nueva migración numerada en `../dentalos-api/src/supabase/migrations/`. 2. `npm run migrate`. 3. Si creás/reemplazás una vista, re-aplicá `security_invoker=true`. 4. Si es `SECURITY DEFINER`, validá `p_clinic_id` dentro. 5. Actualizá este archivo.
