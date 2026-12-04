# Plan — Recordatorios WhatsApp inteligentes (franja horaria)

> Estado: **fase 1 implementada en `dentalos-api`, sin commit ni deploy** (2026-12-03). Default de R4 = **8h** (no 12h, ver §7). Incluye además, de la fase 2: recalcular al cambiar la política y demorar en el worker los jobs que llegan antes de `scheduled_for`. Pendiente: el despachador desde la base, la columna `booked_at` y la UI (fase 3).
> Alcance: `../dentalos-api` (notificaciones + worker) y, en la fase 3, `web/` (Configuración).

## 1. Problema

Hoy un recordatorio se programa como `starts_at − N horas` (`N ∈ {24, 2}`), sin ninguna noción de horario aceptable. Un turno a las 08:00 dispara el aviso de 2h a las **06:00**, cuando el paciente probablemente duerme. El objetivo es avisar en momentos útiles, sobre todo la **noche anterior**, y no gastar cuota en mensajes redundantes.

## 2. Diagnóstico del flujo actual (verificado en código)

Flujo: `POST/PATCH /appointments` y `POST /booking` → `scheduleAppointmentNotifications` (`src/modules/notifications/service.ts:116`) → fila en `notifications` + job BullMQ con `delay` → worker (`startNotificationWorker`) → Twilio.

| # | Problema | Dónde |
|---|---|---|
| P1 | No hay franja silenciosa: turno 08:00 → aviso a las 06:00. **Nota (simulación §7):** desde el 2026-11-03 (migración 076) todas las clínicas están en `[24]` y no se crean avisos de 2h, así que hoy este caso no ocurre. Volvería a ocurrir si alguna clínica reactiva el de 2h | `service.ts:146-154` |
| P2 | Si el turno se da con menos de 24h, se descarta el aviso de "mañana" (`scheduledFor <= now → continue`), aunque todavía se pudiera mandar esa noche | `service.ts:157` |
| P3 | En turnos tempranos llegan dos avisos con pocas horas de diferencia (08:00 del día previo + 06:00): consume 2 unidades de cuota y aporta poco | idem |
| P4 | Solo funcionan los valores `24` y `2` (`REMINDER_TYPE_BY_HOURS`), pero el zod de settings acepta de 1 a 168 → cualquier otro valor se ignora sin aviso | `service.ts:67`, `professionals/routes.ts:54` |
| P5 | La hora de envío queda fijada como `delay` en Redis al crear el turno: un cambio de configuración no reprograma los turnos ya cargados, y si se pierde Redis se pierden los avisos sin dejar rastro | `service.ts:169` |
| P6 | El worker no controla si el aviso llega tarde: si estuvo caído puede mandar "hoy a las 8:00" a las 9:30 | `renderAppointmentNotification` |
| P7 | `POST /notifications/reminders/bulk` calcula "mañana" en **UTC** y filtra `T00:00:00+00:00…T23:59:59+00:00` → desde las 21:00 AR apunta a pasado mañana y el rango está corrido 3h | `notifications/routes.ts:304-322` |
| P8 | `queueConfirmationNotification` no se llama desde ningún lado → la confirmación al crear un turno nunca se envía | `service.ts:176` |

**Limitación a respetar:** las plantillas de Twilio/Meta ya aprobadas dicen literalmente **"mañana"** (`reminder_24h`) y **"hoy"** (`reminder_2h`), y no incluyen fecha (`buildContentVariables`). Por eso:

- `appointment_reminder_24h` ⇒ **solo** se envía cuando la fecha AR de envío es el día anterior al turno.
- `appointment_reminder_2h` ⇒ **solo** se envía cuando la fecha AR de envío es el mismo día del turno.

Con esto **no hace falta aprobar plantillas nuevas** ni cambiar tipos, contadores de cuota o columnas `reminder_sent_*`.

## 3. Diseño

### 3.1 Configuración por clínica

Nuevo bloque en `clinics.settings.whatsapp.reminders` (JSONB, **sin migración**). Todas las horas son `America/Argentina/Buenos_Aires`:

```ts
type ReminderPolicy = {
  day_before: { enabled: boolean; at: string }        // 'HH:mm', default '20:00'
  same_day:   { enabled: boolean; hours_before: number } // default 2
  quiet_hours: { start: string; end: string }          // default '21:30' → '08:00'
  min_lead_minutes: number                              // default 45 (solo para el control en el worker)
  min_hours_since_booking: number                       // default 12 — ver R4 (0 = desactivado)
}
```

**Compatibilidad**, si la clínica no tiene `reminders` se deduce de `reminder_hours_before`:

| Configuración vieja | Política equivalente |
|---|---|
| `[24]` (default) | `day_before` on, `same_day` off |
| `[24, 2]` | ambos on |
| `[2]` | `day_before` off, `same_day` on |
| otros valores | se ignoran (como hoy) y se loguea un warning |

### 3.2 Reglas — `computeReminderSchedule`

Nuevo módulo puro **`src/modules/notifications/reminderSchedule.ts`** (sin I/O; testeable con vitest):

```ts
export function computeReminderSchedule(input: {
  startsAt: Date
  now: Date
  bookedAt: Date   // creación o última reprogramación del turno (R4)
  policy: ReminderPolicy
}): Array<{ type: 'appointment_reminder_24h' | 'appointment_reminder_2h'; sendAt: Date }>

export function resolveReminderPolicy(whatsappSettings: unknown, legacySettings: unknown): ReminderPolicy
export function isWithinQuietHours(at: Date, policy: ReminderPolicy): boolean
export function argDate(at: Date): string   // 'YYYY-MM-DD' en hora AR
```

Siendo `D` la fecha AR del turno:

**R1 · Aviso de "mañana" (`appointment_reminder_24h`)**
- `sendAt = D−1 a las day_before.at`.
- Si `sendAt > now` → se programa.
- Si `sendAt ≤ now` pero `argDate(now) == D−1` y `now` está fuera de la franja silenciosa → se envía **ahora** (`sendAt = now`). Caso típico: el turno se carga a las 20:30 para mañana.
- En cualquier otro caso → no se manda.

**R2 · Aviso de "hoy" (`appointment_reminder_2h`)**
- `sendAt = startsAt − hours_before`.
- Se programa **solo si** `argDate(sendAt) == D`, `sendAt` está fuera de la franja silenciosa y `sendAt > now`.
- Si cae dentro de la franja silenciosa, **se omite** y no se corre de horario: el aviso de la noche anterior ya cubrió ese turno. Correrlo a las 08:00 haría que un turno a las 09:00 reciba un aviso una hora antes, lo cual aporta poco.
- Si ya pasó, se omite (igual que hoy; la confirmación de la fase 3 cubre los turnos que se dan sobre la hora).

**R4 · Turno recién dado (anti-redundancia)** — pedido de un profesional: *"si le doy turno para mañana, sale del consultorio y ya le llega el recordatorio"*.
- Cada recordatorio se descarta si `sendAt − bookedAt < min_hours_since_booking`, donde `bookedAt` es el momento en que el paciente se enteró del horario: creación del turno o última reprogramación.
- Se aplica a **cada aviso por separado**, no al turno entero. Ejemplo: turno mañana a las 15:00, cargado hoy a las 16:00:
  - el aviso de las 20:00 de hoy sale 4h después de cargar el turno → se descarta;
  - el aviso de mañana a las 13:00 sale 21h después → se envía.

  El paciente recibe un solo aviso, el día del turno.
- Con este criterio, la rama "enviar **ahora**" de R1 queda anulada sola cuando `min_hours_since_booking > 0`, porque al enviar en el momento pasan 0h desde la carga. Solo vale con la regla desactivada.
- Se descartó medir la anticipación del turno respecto de la carga (`starts_at − bookedAt ≥ 36h`), que fue la primera idea. La métrica que importa es cuánto tiempo pasó desde que el paciente se enteró hasta que le llega el mensaje. Con la de 36h, un turno a las 15:00 cargado el día anterior a las 16:00 (23h) perdería también el aviso del mismo día, que sí es útil.
- Si R4 descarta todos los avisos, el turno queda sin recordatorio. Ejemplo: turno a las 09:00 cargado el día anterior a las 16:00; el aviso de la noche se descarta por R4 y el de las 07:00 por la franja silenciosa. Es aceptable porque el paciente se enteró hace menos de un día, y la clínica lo puede desactivar con `0`. Ver la decisión en §5.
- El envío manual (`/reminders/bulk`, `/notifications/send`) **no** aplica R4, porque es una acción explícita del staff.

**R3 · Franja silenciosa:** intervalo `[start, end)` que cruza la medianoche. Argentina tiene una sola zona horaria y no usa horario de verano, así que el cálculo es `UTC−3` fijo. Igual conviene usar `Intl` para no hardcodear el offset.

#### Casos de prueba (política por defecto: 20:00 / 2h / 21:30–08:00 / 12h desde la carga)

"Carga" = `bookedAt` (= `now` al crear o reprogramar el turno).

| Turno | Carga | Esperado |
|---|---|---|
| D 08:00 | D−3 | `24h` D−1 20:00 · sin `2h` (06:00 en franja silenciosa) |
| D 09:30 | D−3 | `24h` D−1 20:00 · sin `2h` (07:30) |
| D 10:00 | D−3 | `24h` D−1 20:00 · `2h` D 08:00 |
| D 15:00 | D−3 | `24h` D−1 20:00 · `2h` D 13:00 |
| D 23:00 | D−3 | `24h` D−1 20:00 · `2h` D 21:00 |
| D 00:30 | D−3 | `24h` D−1 20:00 · sin `2h` (cae en D−1) |
| D 10:00 | D−1 07:00 | `24h` D−1 20:00 (13h ≥ 12) · `2h` D 08:00 *(hoy se perdía el de 24h — P2)* |
| D 10:00 | D−1 15:00 | sin `24h` (R4: 5h) · `2h` D 08:00 (17h) |
| D 15:00 | D−1 16:00 | sin `24h` (R4: 4h) · `2h` D 13:00 (21h) |
| D 09:00 | D−1 16:00 | **nada**: `24h` por R4, `2h` por franja silenciosa (ver §5) |
| D 10:00 | D−1 20:30 | sin `24h` (R4: 0h) · `2h` D 08:00 |
| D 10:00 | D−1 20:30, `min_hours_since_booking=0` | `24h` **ahora** · `2h` D 08:00 |
| D 10:00 | D−1 22:00 | sin `24h` (franja silenciosa) · `2h` D 08:00 (10h < 12 → **R4 lo descarta**) |
| D 12:00 | D 07:00 | sin `24h` · sin `2h` (R4: 3h) |
| D 12:00 | D 07:00, `min_hours_since_booking=0` | sin `24h` · `2h` D 10:00 |
| D 12:00 | D 11:00 | nada (2h ya pasó) |
| D 10:00, reprogramado en D−1 18:00 (cargado D−5) | — | `bookedAt` = D−1 18:00 → sin `24h` (2h) · `2h` D 08:00 (14h) |
| D 10:00 con `same_day` off | D−3 | solo `24h` D−1 20:00 |
| D 10:00 con `day_before` off | D−3 | solo `2h` D 08:00 |
| Turno en el pasado | — | nada |

### 3.3 Control al enviar (worker)

En `startNotificationWorker`, **antes** de los controles de plan/cuota y solo para tipos de recordatorio, se recalcula si el aviso sigue teniendo sentido. Se lee `appointments.starts_at` y `status`, que `renderAppointmentNotification` ya consulta, así que se puede factorizar para no hacer dos lecturas.

- Turno cancelado, completado o ausente → `cancelled` (ya existe, vía throw; conviene convertirlo en skip explícito sin reintentos).
- `now ≥ starts_at − min_lead_minutes` → `skipped`, `failure_reason='stale'`.
- `now` dentro de la franja silenciosa → `skipped`, `'quiet_hours'`.
- `appointment_reminder_24h` y `argDate(now) ≠ D−1` → `skipped`, `'stale'` (la plantilla dice "mañana").
- `appointment_reminder_2h` y `argDate(now) ≠ D` → `skipped`, `'stale'`.

Ampliar el tipo de `markNotificationSkipped` a `'plan_no_whatsapp' | 'quota_exceeded' | 'stale' | 'quiet_hours'`. `failure_reason` es texto y `skipped` ya existe en el enum (047) → **sin migración**. Un skip **no** consume cuota.

### 3.4 Programación con la base como fuente de verdad (fase 2)

Hoy la hora de envío vive en el `delay` de BullMQ. Se pasa a que la fuente de verdad sea `notifications.scheduled_for` (ya existe, con índice `idx_notifications_status_scheduled`):

- `scheduleAppointmentNotifications` solo hace upsert de las filas con `scheduled_for = sendAt` (y cancela las que ya no corresponden). **Ya no encola jobs con delay** para los recordatorios. Los avisos con `sendAt = now` se encolan directo.
- **Despachador** dentro de `src/worker.ts` (mismo patrón que `reconcileTimer`), cada 60s:
  ```sql
  select id, type, appointment_id from notifications
  where status = 'queued' and scheduled_for <= now()
    and type in ('appointment_reminder_24h','appointment_reminder_2h')
  order by scheduled_for limit 200
  ```
  → `queueNotification(id, { jobId: NOTIFICATION_JOB_IDS[type](appointment_id) })`. El `jobId` determinístico evita duplicados mientras el job sigue en la cola. Si el job ya terminó, la fila deja de estar `queued` y el despachador no la vuelve a tomar.
- **Reprogramar al cambiar la configuración**: en `PATCH /professionals/clinic-settings/whatsapp`, si cambió `reminders` o `reminder_hours_before`, ejecutar fire-and-forget `rescheduleClinicReminders(clinicId)`. Recorre los turnos futuros `pending/confirmed` de la clínica (paginado) y vuelve a llamar a `scheduleAppointmentNotifications`. Ya se invalida la caché `wa:<clinic>` (`clearClinicWhatsappConfigCache`); verificar que se llame antes de reprogramar.
- Beneficios: P5 resuelto, menos jobs con delay en Upstash, y la cola se puede reconstruir desde la base.
- Consideración: con un solo worker no hay carrera. Si se escala a varios, el `jobId` evita duplicados, pero conviene un lock Redis (`SET NX EX 55`) alrededor de cada pasada del despachador.

## 4. Plan de implementación

### Fase 1 — Reglas nuevas (sin cambiar la arquitectura)

API (`../dentalos-api`):
1. [ ] Crear `src/modules/notifications/reminderSchedule.ts` con `resolveReminderPolicy`, `computeReminderSchedule`, `isWithinQuietHours`, `argDate` y una función de control para el worker (`isReminderStillValid`).
2. [ ] Tests en `src/lib/__tests__/reminderSchedule.test.ts` (o junto al módulo, según cómo lo tome vitest) con todos los casos de §3.2 + compatibilidad de §3.1 + bordes de la franja silenciosa (21:29, 21:30, 07:59, 08:00).
3. [ ] `scheduleAppointmentNotifications`: reemplazar el cálculo de `notificationsToSchedule` (`service.ts:134-173`) por `computeReminderSchedule`. Mantener `cancelAppointmentNotifications` al principio y el mismo `jobId`. Agregar el parámetro opcional `bookedAt` (default `now`): en `POST /appointments`, `POST /booking` y `PATCH` con `starts_at`, `now` **es** el momento de la carga o reprogramación, así que no hace falta pasarlo.
4. [ ] `parseClinicWhatsappConfig`: agregar `reminderPolicy: ReminderPolicy` al tipo `ClinicWhatsappConfig`. Ojo: se cachea en Redis 5 min y la forma nueva convive con entradas viejas en caché → tratar `reminderPolicy` ausente como "resolver desde la configuración vieja".
5. [ ] Worker: control de §3.3 + ampliar `markNotificationSkipped`.
6. [ ] `ClinicWhatsappSettingsSchema` (`professionals/routes.ts:54`): aceptar `reminders` opcional (zod: `HH:mm` con regex, `hours_before` 1–12, `min_lead_minutes` 0–240, `min_hours_since_booking` 0–48). Restringir `reminder_hours_before` a `24 | 2` (P4) o documentar que es legacy. Devolver `reminders` resuelto en el GET `clinic-settings`. **Sin rutas nuevas** → no hace falta tocar `ROUTE_RULES`.
7. [ ] Corregir P7 en `POST /notifications/reminders/bulk`: calcular `date` con `argDate(now + 1 día)` y filtrar `gte ${date}T00:00:00-03:00` / `lte ${date}T23:59:59-03:00`. Además, si `now` está en franja silenciosa, devolver 409 o avisar en la respuesta (decisión menor).
8. [ ] Script de única vez `src/scripts/rescheduleReminders.ts`: para turnos futuros `pending/confirmed`, llamar a `scheduleAppointmentNotifications` con `bookedAt = appointments.created_at`. Es una aproximación: para un turno reprogramado no refleja la última reprogramación, pero en turnos viejos el error es irrelevante. Así los jobs con delay viejos (p. ej. los de las 06:00) se reemplazan al desplegar. Correrlo **después** de desplegar API + worker.
9. [ ] `npm test`, `npm run lint`, `npm run build`.

Orden de deploy: API + worker juntos → script de reprogramación → revisar logs `[Twilio Worker] skipped` del primer día.

### Fase 2 — Programación desde la base

10. [ ] `scheduleAppointmentNotifications` sin delay para recordatorios (§3.4).
11. [ ] Despachador en `src/worker.ts` + lock Redis.
12. [ ] Migración `0xx_appointments_booked_at.sql`:
    - `ALTER TABLE appointments ADD COLUMN booked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`;
    - backfill `booked_at = created_at`;
    - el `PATCH` con `starts_at` setea `booked_at = now()`. Escribe `supabaseAdmin` y la RPC de creación usa el default, así que no hacen falta grants nuevos.

    Hace falta porque al recalcular **después** (cambio de configuración, despachador) `now` ya no es el momento de la carga. Las migraciones se aplican a mano (no hay tabla `_migrations`).
12b. [ ] `rescheduleClinicReminders(clinicId)` + llamada desde el PATCH de settings, pasando `bookedAt = appointments.booked_at`.
13. [ ] Test unitario del armado de la consulta / selección del despachador (sin red, con mocks como en el resto de los tests).
14. [ ] Transición: los jobs con delay que sigan en Redis al desplegar siguen funcionando (mismo `jobId`, el worker valida). No hace falta vaciar la cola.

### Fase 3 — UI y confirmación

Web (`web/`):
15. [ ] `app/(app)/settings/page.tsx`: sección "Recordatorios por WhatsApp" (solo owner/admin) con:
    - Toggle "Aviso la noche anterior" + selector de hora (19:00–21:00).
    - Toggle "Aviso el mismo día" + horas antes (1–4), con un texto aclaratorio: *"No se envía si cae antes de las 8:00; el paciente ya recibió el aviso la noche anterior."*
    - "No avisar turnos recién dados": selector 0 / 8 / 12 / 24h con el texto *"Si el turno se dio hace menos de 12 h, no se envía ese recordatorio: el paciente lo acaba de agendar."*
    - Franja silenciosa (avanzado, valores por defecto).
    - Vista previa: "Un turno a las 9:00 recibe: …" (reusar `computeReminderSchedule` copiándolo a `web/lib/` o exponerla desde el GET de settings; preferible duplicar la función pura con un bloque `<SYNC:reminderSchedule>` como `permissions.ts`).
    - Hook en `lib/queries.ts` (`useClinicWhatsappSettings` si no existe) + mutación vía `authedApiFetch`.
16. [ ] (Opcional, decisión de producto) Conectar `queueConfirmationNotification` (P8) al crear un turno **solo si** la plantilla de confirmación está configurada. Variante económica: solo cuando ningún recordatorio va a llegar (`computeReminderSchedule` devuelve vacío), p. ej. un turno dado a la mañana para el mediodía. No consume cuota (`isReminderType` = false), pero sí tiene costo en Twilio.

### Documentación (al terminar cada fase)

- `docs/architecture/integrations.md` § WhatsApp: reglas de programación, despachador, `skipped/stale|quiet_hours`.
- `docs/business/business-rules.md`: regla de recordatorios (noche anterior, mismo día, franja silenciosa).
- `docs/reference/api-map.md`: nuevo campo `reminders` en `clinic-settings/whatsapp`.

## 5. Decisiones pendientes (se usan los defaults si no se definen)

| Decisión | Default propuesto |
|---|---|
| Hora del aviso de la noche anterior | **20:00** |
| Aviso del mismo día activo por defecto | Se mantiene lo que la clínica tenga (`[24]` → off, `[24,2]` → on); con R2 solo aplica a turnos desde las 10:00 |
| Franja silenciosa | **21:30 – 08:00** |
| ¿Saltear el aviso de "mañana" los domingos (turnos de lunes)? | No: se envía el domingo a las 20:00 |
| Mínimo de horas entre la carga y cada aviso (R4) | **12h** (configurable; `0` = desactivado). Con 12h, un turno para mañana dado en horario de consultorio (después de las 08:00) no recibe el aviso de esa noche. Un turno muy temprano dado la tarde anterior queda sin ningún aviso: si se quiere evitar, agregar la excepción "si R4 deja el turno sin avisos, conservar el `24h`" |
| ¿R4 también para turnos que el paciente reservó por el booking público? | Sí: lo reservó él mismo, mismo criterio |
| Confirmación al crear el turno (P8) | Fase 3, opcional, solo cuando no hay recordatorio programado |

## 6. Riesgos

- **Caché de configuración** en Redis (5 min) con la forma vieja → cubierto en el paso 4.
- **Doble envío durante la transición** (job con delay viejo + nuevo): mismo `jobId` + `cancelAppointmentNotifications` al reprogramar + control en el worker → mitigado.
- **Cuota**: el aviso de "mañana" para turnos cargados después de las 20:00 suma envíos que antes se perdían. En contrapartida, se eliminan los avisos del mismo día en turnos tempranos. Efecto neto esperado: igual o menor consumo.
- **Local usa la base de prod** (ver memoria del entorno): probar el script de reprogramación con `TWILIO_ACCOUNT_SID` vacío (modo dev, no envía) y sobre una clínica de prueba antes de correrlo en general.

## 7. Simulación con datos reales (2026-12-03)

Lectura agregada de prod, solo lectura y sin datos de pacientes. Turnos con `starts_at` entre 2026-10-04 y 2026-12-03 (**763 turnos**, 5 clínicas con actividad). Se aplicó la configuración actual de cada clínica, que en todas es `[24]`. La política nueva no tiene aviso del mismo día, porque se deduce de `[24]`. Los turnos cancelados solo cuentan los avisos que habrían salido antes de la cancelación.

**Anticipación con la que se dan los turnos:** <12h: 107 · 12–24h: 65 · 24–36h: 38 · 36h–7d: 204 · >7d: 349.
→ El **23 %** de los turnos se da con menos de 24h de anticipación, y con la política actual no recibe ningún aviso.

| Escenario | Mensajes (60 días) | vs actual | Avisos en franja silenciosa | Turnos sin aviso | Turnos que hoy reciben aviso y lo perderían |
|---|---|---|---|---|---|
| Actual (`starts − 24h`) | 550 | — | 8 | 163 | — |
| Nueva R1–R3 (20:00, sin R4) | 565 | +3 % | 0 | 102 | 0 |
| Nueva + R4 **8h** | 500 | −9 % | 0 | 162 | 10 |
| Nueva + R4 **12h** | 466 | −15 % | 0 | 192 | 29 |

Conclusiones:
- Con la configuración actual, R1–R3 **no ahorran mensajes**. Mueven el aviso a las 20:00 y recuperan 61 turnos que hoy quedan sin aviso (los cargados el día anterior antes de las 20:00).
- El ahorro viene de **R4**: entre 9 % y 15 %, es decir, unos 25–42 mensajes por mes sumando todas las clínicas. En plata es poco. El valor está en no mandar mensajes que el paciente percibe como redundantes.
- Como ninguna clínica tiene activo el aviso del mismo día, R4 deja **sin ningún aviso** a los turnos dados el día anterior durante el horario de consultorio. Con 12h son 29 turnos en 60 días que hoy sí reciben aviso; con 8h, 10.
- Limitaciones: `bookedAt` se aproxima con `created_at` (no considera reprogramaciones), y el período es corto y concentrado en una clínica (≈80 % del volumen).

Script (no está en el repo): `computeReminderSchedule` simplificado sobre `appointments(starts_at, created_at, status, cancelled_at)` + `clinics.settings`.

## 8. Línea base para medir (antes del deploy)

Turnos entre 2026-11-03 y 2026-12-03 (desde la 076, todas las clínicas solo con aviso de 24h): **359 turnos**, 236 avisos de 24h enviados.

| Métrica | Valor |
|---|---|
| Estados | completed 190 · absent 13 · cancelled 68 · confirmed 27 · **pending 60 (ya pasados, sin cerrar)** |
| Turnos con `confirmed_at` | 185 |
| Ausentismo (absent / completed+absent) | 6,4 % |
| … con aviso enviado | 6,2 % (n=162) |
| … sin aviso | 7,3 % (n=41) |

Repetir la misma consulta 30 días después del deploy. Hay un límite: 60 turnos pasados siguen en `pending` porque nadie marcó si vino o no, así que el ausentismo real puede ser mayor y la comparación tiene ruido. Con este volumen, una diferencia de 1–2 puntos no es significativa.
