import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BCV_SOURCE_URL = 'https://ve.dolarapi.com/v1/dolares/oficial';
export const RATE_SCALE = 10000;
const MAX_DAILY_VARIATION_PCT = 25n;
const HEARTBEAT_REFRESH_MS = 12 * 60 * 60 * 1000;

/**
 * Decide si vale la pena reescribir public/bcv-rate.json (evita gastar builds
 * gratuitos de Cloudflare Pages cuando tasa y fecha no cambiaron recientemente).
 */
export function shouldWritePayload(previousPayload, nextPayload, nowMs = Date.now()) {
  if (!previousPayload || typeof previousPayload !== 'object') {
    return true;
  }
  if (previousPayload.source === 'initial_seed') {
    return true;
  }
  if (
    previousPayload.rate_scaled !== nextPayload.rate_scaled ||
    previousPayload.effective_date !== nextPayload.effective_date ||
    previousPayload.is_manual_override !== nextPayload.is_manual_override ||
    previousPayload.source !== nextPayload.source
  ) {
    return true;
  }
  const prevFetchedMs = Date.parse(String(previousPayload.fetched_at ?? ''));
  if (!Number.isFinite(prevFetchedMs)) {
    return true;
  }
  return nowMs - prevFetchedMs >= HEARTBEAT_REFRESH_MS;
}

/**
 * Parsea una cadena decimal positiva a entero escalado x10000 sin aritmética flotante.
 * Acepta '.' o ',' como separador decimal único. Redondeo half-up en el 5to decimal.
 */
export function parseDecimalRateToScaled(rawInput) {
  if (typeof rawInput !== 'string' && typeof rawInput !== 'number') {
    throw new Error('La tasa debe ser cadena o número válido');
  }
  const normalized = String(rawInput).trim().replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(normalized)) {
    throw new Error(`Formato decimal inválido: "${rawInput}"`);
  }

  const [intPart = '0', fracRaw = ''] = normalized.split('.');
  const paddedFrac = fracRaw.padEnd(5, '0');
  const first4 = paddedFrac.slice(0, 4);
  const fifthDigit = Number(paddedFrac[4]);

  let scaled = BigInt(intPart) * 10000n + BigInt(first4);
  if (fifthDigit >= 5) {
    scaled += 1n;
  }

  if (scaled <= 0n) {
    throw new Error(`La tasa debe ser mayor a cero: "${rawInput}"`);
  }
  if (scaled > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Tasa fuera de rango seguro: "${rawInput}"`);
  }

  const rateScaled = Number(scaled);
  const whole = scaled / 10000n;
  const rem = (scaled % 10000n).toString().padStart(4, '0');
  return {
    rate_str: `${whole.toString()}.${rem}`,
    rate_scaled: rateScaled,
  };
}

/**
 * Verifica que la nueva tasa no varíe más de ±25% respecto a la anterior válida.
 * Usa exclusivamente BigInt.
 */
export function isWithinDailySanityBounds(newRateScaled, previousRateScaled) {
  if (!Number.isSafeInteger(newRateScaled) || newRateScaled <= 0) {
    return false;
  }
  if (!previousRateScaled || !Number.isSafeInteger(previousRateScaled) || previousRateScaled <= 0) {
    return true;
  }
  const curr = BigInt(newRateScaled);
  const prev = BigInt(previousRateScaled);
  const diff = curr >= prev ? curr - prev : prev - curr;
  return diff * 100n <= prev * MAX_DAILY_VARIATION_PCT;
}

/**
 * Evalúa si el override manual está activo y vigente.
 */
export function evaluateManualOverride(overrideObj, nowMs = Date.now()) {
  if (!overrideObj || overrideObj.active !== true) {
    return null;
  }
  const expiresMs = Date.parse(String(overrideObj.expires_at ?? ''));
  if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
    return null;
  }
  const { rate_str, rate_scaled } = parseDecimalRateToScaled(overrideObj.rate_str);
  const effectiveDate =
    typeof overrideObj.effective_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(overrideObj.effective_date)
      ? overrideObj.effective_date
      : new Date(nowMs).toISOString().slice(0, 10);

  return {
    schema_version: 1,
    rate_str,
    rate_scaled,
    scale: RATE_SCALE,
    effective_date: effectiveDate,
    source: 'manual_override',
    fetched_at: new Date(nowMs).toISOString(),
    is_manual_override: true,
  };
}

/**
 * Normaliza la respuesta JSON de ve.dolarapi.com/v1/dolares/oficial al contrato de SPEC.md § 6.4.
 */
export function buildAutomaticPayload(apiJson, previousRateScaled, nowMs = Date.now()) {
  if (!apiJson || typeof apiJson !== 'object') {
    throw new Error('Respuesta JSON inválida de dolarapi');
  }
  const rawPrice = apiJson.promedio ?? apiJson.venta ?? apiJson.compra;
  if (rawPrice === undefined || rawPrice === null || Number.isNaN(Number(rawPrice))) {
    throw new Error('Campo de tasa ausente o NaN en dolarapi');
  }

  const { rate_str, rate_scaled } = parseDecimalRateToScaled(String(rawPrice));
  if (!isWithinDailySanityBounds(rate_scaled, previousRateScaled)) {
    throw new Error(
      `Variación diaria superior a ±25% rechazada (prev=${previousRateScaled}, nueva=${rate_scaled})`,
    );
  }

  const rawDate = typeof apiJson.fechaActualizacion === 'string' ? apiJson.fechaActualizacion : '';
  const effectiveDate = /^\d{4}-\d{2}-\d{2}/.test(rawDate)
    ? rawDate.slice(0, 10)
    : new Date(nowMs).toISOString().slice(0, 10);

  return {
    schema_version: 1,
    rate_str,
    rate_scaled,
    scale: RATE_SCALE,
    effective_date: effectiveDate,
    source: 'dolarapi_bcv',
    fetched_at: new Date(nowMs).toISOString(),
    is_manual_override: false,
  };
}

async function main() {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const rootDir = resolve(scriptDir, '..');
  const overridePath = resolve(rootDir, 'manual-override.json');
  const outputPath = resolve(rootDir, 'public/bcv-rate.json');

  let previousPayload = null;
  if (existsSync(outputPath)) {
    try {
      previousPayload = JSON.parse(readFileSync(outputPath, 'utf8'));
    } catch {
      previousPayload = null;
    }
  }

  // 1. Verificar override manual (editable desde el celular en 10 s)
  if (existsSync(overridePath)) {
    const overrideObj = JSON.parse(readFileSync(overridePath, 'utf8'));
    const overridePayload = evaluateManualOverride(overrideObj);
    if (overridePayload) {
      mkdirSync(dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, `${JSON.stringify(overridePayload, null, 2)}\n`, 'utf8');
      console.log(`Publicado override manual: ${overridePayload.rate_str} Bs/USD`);
      return;
    }
  }

  // 2. Consultar fuente primaria
  const previousValidRate =
    previousPayload && previousPayload.source !== 'initial_seed' && Number.isSafeInteger(previousPayload.rate_scaled)
      ? previousPayload.rate_scaled
      : null;

  try {
    const res = await fetch(BCV_SOURCE_URL, {
      headers: { Accept: 'application/json', 'User-Agent': 'Kiodai-BCV-Service/1.0' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} al consultar ${BCV_SOURCE_URL}`);
    }
    const apiJson = await res.json();
    const payload = buildAutomaticPayload(apiJson, previousValidRate);

    if (!shouldWritePayload(previousPayload, payload)) {
      console.log(`Tasa sin cambios (${payload.rate_str} Bs/USD, vigencia ${payload.effective_date}); se omite reescritura.`);
      return;
    }

    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    console.log(`Publicado BCV oficial: ${payload.rate_str} Bs/USD (vigencia ${payload.effective_date})`);
  } catch (err) {
    console.error('[ERROR BCV] Se conserva intacto el último bcv-rate.json válido:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  }
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  await main();
}
