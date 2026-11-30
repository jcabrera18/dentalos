# Desarrollo — Testing y validación

## Estado actual (verificado)
- **Backend: 121 tests unitarios** con `vitest` (`npm test` → `vitest run`, 2026-11-30), sin red ni base (Supabase y Redis mockeados). Cubren: cripto (envelope, keyService, enc-only, notas de turnos), política de acceso por rol + revocación (`accessPolicy*.test.ts`), registro de accesos, sanitizador de HTML, detección de tipo de archivo, huella de consentimientos, permisos, capacidades, reglas de firmante (`patientContact`), AFIP receptor.
- **No hay tests de integración contra una base** (RLS, GRANTs, RPCs, concurrencia de `book_appointment`) ni del frontend. Esas áreas se validan a mano o con SQL de solo lectura. Plan de tests de seguridad pendientes: `docs/security/pentest-2026-11/SECURITY_REGRESSION_TESTS.md`.
- ⚠ El `.env` local apunta a la base de **producción**: no corras pruebas que escriban datos sin un proyecto Supabase de desarrollo.

## Cómo validar un cambio hoy
1. **Lint**: `npm run lint` en `web/` y en `../dentalos-api/`.
2. **Type-check / build**: `npm run build` (web → `next build`; API → `tsc`). El build de la API falla ante errores de tipos aunque `strict: false`.
3. **Prueba manual**:
   - Levantá API (`npm run dev`) + worker (`npm run dev:worker`) + web (`npm run dev`).
   - Usá Swagger (`/docs`) para probar endpoints sueltos.
   - Para flujos con sesión, logueate en la web y ejercé el flujo end-to-end.
4. **Multi-tenant**: ante cambios que tocan queries de tenant, verificá con dos clínicas distintas que no haya fuga de datos (es la clase de bug más grave acá).
5. **Rutas nuevas**: regla en `ROUTE_RULES` (el test lo exige) y, si devuelve información clínica, entrada en `LOGGED_ROUTES` (el test exige que exista en `ROUTE_RULES`).

## Si agregás tests (recomendado para áreas críticas)
- Backend: Vitest ya está. Priorizá `book_appointment` (concurrencia), reglas de planes/downgrade, cuota WhatsApp, idempotencia de webhooks y policies RLS.
- Apuntá a tests de integración sobre los handlers más que unitarios de "god routes" (ver deuda D1).
