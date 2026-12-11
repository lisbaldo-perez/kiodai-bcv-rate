# Kiodai — Micro-servicio Público de Tasa BCV

Repositorio público independiente (sin código de la app ni datos de usuarios).
Publica `public/bcv-rate.json` cada 3 horas (con refuerzo de 4:00 PM a 7:00 PM VET días hábiles) desde `https://ve.dolarapi.com/v1/dolares/oficial` con validaciones estrictas de integridad y respaldo manual en 10 segundos.

## Uso de emergencia desde el celular (`manual-override.json`)
1. Abre `manual-override.json` en GitHub móvil y toca editar.
2. Cambia `"active": true`, coloca `"rate_str"` con el valor oficial y ajusta `"effective_date"` y `"expires_at"`.
3. Haz commit en `main`: el Action se dispara automáticamente y publica el valor en segundos.

## Endpoints esperados
- Primario (Cloudflare Pages, directorio `public`): `https://kiodai-bcv-rate.pages.dev/bcv-rate.json`
- Espejo (GitHub Pages): `https://lisbaldo-perez.github.io/kiodai-bcv-rate/bcv-rate.json`
