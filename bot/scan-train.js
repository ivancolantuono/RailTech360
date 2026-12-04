
import 'dotenv/config';
import { chromium } from 'playwright';
import { createClient } from '@supabase/supabase-js';
import fs from 'node:fs/promises';
import path from 'node:path';

// ======================================================
// SCAN TRAIN - TELEDIAGNOSTICA
// ======================================================

// CONFIGURAZIONE
const trains = String(
  process.env.TELEDIA_TRAINS ||
  '101,102,103,104,105,106,107,108,109,110,111,112,113'
)
  .split(',')
  .map(x => x.trim().replace(/\D/g, ''))
  .filter(Boolean);

const loginUrl = process.env.TELEDIA_LOGIN_URL;
const fleetUrl = process.env.TELEDIA_FLEET_URL;
const username = process.env.TELEDIA_USERNAME;
const password = process.env.TELEDIA_PASSWORD;

const subsystem = process.env.FILTER_SUBSYSTEM || 'Trazione';
const days = Number(process.env.FILTER_DAYS || 10);

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

const outputDir = './reports';

if (!loginUrl || !fleetUrl || !username || !password) {
  throw new Error('Configurazione Telediagnostica incompleta.');
}

if (!supabaseUrl || !supabaseKey) {
  throw new Error('Configurazione Supabase incompleta.');
}

if (!Number.isInteger(days) || days < 1) {
  throw new Error('FILTER_DAYS deve essere un intero positivo.');
}

const supabase = createClient(supabaseUrl, supabaseKey);

await fs.mkdir(outputDir, { recursive: true });

// ======================================================
// UTILITÀ
// ======================================================

function log(message) {
  console.log(`[${new Date().toLocaleString('it-IT')}] ${message}`);
}

function normalize(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function dateFromDaysAgo(numberOfDays) {
  const date = new Date();
  date.setDate(date.getDate() - numberOfDays);
  return date;
}

function isRelevantEvent(event) {
  const name = normalize(event.nome_evento);
  const description = normalize(event.descrizione_evento);

  return name.includes('dia') &&
         description.includes('apertura');
}

// ======================================================
// SUPABASE
// ======================================================

async function saveEvents(events) {
  if (!events.length) return 0;

  const { data, error } = await supabase
    .from('scan_train')
    .upsert(events, {
      onConflict: 'event_key',
      ignoreDuplicates: true
    })
    .select('event_key');

  if (error) {
    throw new Error(`Errore Supabase: ${error.message}`);
  }

  return data?.length || 0;
}

// ======================================================
// LOGIN
// ======================================================

async function login(page) {
  log('Accesso Telediagnostica...');

  await page.goto(loginUrl, {
    waitUntil: 'domcontentloaded'
  });

  // Adattare i selettori se il portale utilizza nomi differenti.
  await page.locator(
    process.env.SELECTOR_USERNAME || 'input[name="username"]'
  ).fill(username);

  await page.locator(
    process.env.SELECTOR_PASSWORD || 'input[name="password"]'
  ).fill(password);

  await page.locator(
    process.env.SELECTOR_LOGIN || 'button[type="submit"]'
  ).click();

  await page.waitForLoadState('domcontentloaded');

  log('Login completato.');
}

// ======================================================
// SELEZIONE TRENO
// ======================================================

async function selectTrain(page, vehicleId) {
  log(`Selezione veicolo ${vehicleId}`);

  await page.goto(fleetUrl, {
    waitUntil: 'domcontentloaded'
  });

  const selector =
    process.env.SELECTOR_TRAIN ||
    'input[name="vehicleId"]';

  await page.locator(selector).fill(vehicleId);

  const searchButton =
    process.env.SELECTOR_SEARCH ||
    'button[type="submit"]';

  await page.locator(searchButton).click();

  await page.waitForLoadState('domcontentloaded');
}

// ======================================================
// FILTRI EVENTI
// ======================================================

async function applyFilters(page) {
  log('Impostazione filtri eventi...');

  const selectors = {
    subsystem: process.env.SELECTOR_SUBSYSTEM || 'select[name="subsystem"]',
    eventName: process.env.SELECTOR_EVENT_NAME || 'input[name="eventName"]',
    description: process.env.SELECTOR_DESCRIPTION || 'input[name="description"]',
    dateFrom: process.env.SELECTOR_DATE_FROM || 'input[name="dateFrom"]',
    dateTo: process.env.SELECTOR_DATE_TO || 'input[name="dateTo"]',
    search: process.env.SELECTOR_EVENT_SEARCH || 'button[type="submit"]'
  };

  const start = dateFromDaysAgo(days);
  const end = new Date();

  const formatDate = date =>
    `${String(date.getDate()).padStart(2, '0')}/` +
    `${String(date.getMonth() + 1).padStart(2, '0')}/` +
    `${date.getFullYear()}`;

  await page.locator(selectors.subsystem).selectOption({
    label: subsystem
  });

  await page.locator(selectors.eventName).fill('*dia*');
  await page.locator(selectors.description).fill('*apertura*');

  await page.locator(selectors.dateFrom).fill(formatDate(start));
  await page.locator(selectors.dateTo).fill(formatDate(end));

  await page.locator(selectors.search).click();

  await page.waitForLoadState('domcontentloaded');
}

// ======================================================
// ESTRAZIONE EVENTI
// ======================================================

async function extractEvents(page, vehicleId) {
  log(`Estrazione eventi ${vehicleId}`);

  const rows = await page.locator(
    process.env.SELECTOR_EVENT_ROWS || 'table tbody tr'
  ).evaluateAll(elements =>
    elements.map(row =>
      Array.from(row.querySelectorAll('td'))
        .map(cell => cell.innerText.trim())
    )
  );

  const events = [];

  for (const cells of rows) {
    if (cells.length < 4) continue;

    const event = {
      vehicle_id: vehicleId,
      data_evento: cells[0],
      nome_evento: cells[1],
      descrizione_evento: cells[2],
      sottosistema: cells[3],
      dettagli: cells.slice(4).join(' | ')
    };

    if (!isRelevantEvent(event)) continue;

    event.event_key = [
      vehicleId,
      event.data_evento,
      event.nome_evento,
      event.descrizione_evento
    ].join('|');

    events.push(event);
  }

  return events;
}

// ======================================================
// REPORT
// ======================================================

async function saveReport(events) {
  const filename = path.join(
    outputDir,
    `scan-train-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
  );

  await fs.writeFile(
    filename,
    JSON.stringify(events, null, 2),
    'utf8'
  );

  log(`Report salvato: ${filename}`);
}

// ======================================================
// SCANSIONE SINGOLO TRENO
// ======================================================

async function scanTrain(page, trainNumber) {
  const vehicleId = `etr1001cst${trainNumber}`;

  log('--------------------------------------');
  log(`INIZIO SCANSIONE ${vehicleId}`);

  try {
    await selectTrain(page, vehicleId);
    await applyFilters(page);

    const events = await extractEvents(page, vehicleId);

    log(`Eventi rilevanti trovati: ${events.length}`);

    const saved = await saveEvents(events);

    log(`Nuovi eventi salvati: ${saved}`);

    return events;

  } catch (error) {
    log(`ERRORE ${vehicleId}: ${error.message}`);

    await page.screenshot({
      path: path.join(outputDir, `errore-${trainNumber}.png`),
      fullPage: true
    }).catch(() => {});

    return [];
  }
}

// ======================================================
// AVVIO PRINCIPALE
// ======================================================

async function main() {
  const browser = await chromium.launch({
    headless: process.env.HEADLESS !== 'false'
  });

  const context = await browser.newContext({
    viewport: {
      width: 1600,
      height: 1000
    }
  });

  const page = await context.newPage();

  const allEvents = [];

  try {
    await login(page);

    for (const train of trains) {
      const events = await scanTrain(page, train);
      allEvents.push(...events);
    }

    await saveReport(allEvents);

    log('======================================');
    log('SCANSIONE COMPLETATA');
    log(`Treni analizzati: ${trains.length}`);
    log(`Eventi rilevanti: ${allEvents.length}`);
    log('======================================');

  } finally {
    await context.close();
    await browser.close();
  }
}

main().catch(error => {
  console.error('ERRORE GENERALE:', error);
  process.exitCode = 1;
});

TELEDIA_LOGIN_URL=https://INDIRIZZO-PORTALE-LOGIN
TELEDIA_FLEET_URL=https://INDIRIZZO-PORTALE-FLOTTA

TELEDIA_USERNAME=TUO_USERNAME
TELEDIA_PASSWORD=TUA_PASSWORD

TELEDIA_TRAINS=101,102,103,104,105,106,107,108,109,110,111,112,113

FILTER_SUBSYSTEM=Trazione
FILTER_DAYS=10

SUPABASE_URL=https://TUO-PROGETTO.supabase.co
SUPABASE_SERVICE_ROLE_KEY=TUA_SERVICE_ROLE_KEY

HEADLESS=false

CREATE TABLE IF NOT EXISTS public.scan_train (
    id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    event_key TEXT UNIQUE NOT NULL,
    vehicle_id TEXT NOT NULL,
    data_evento TEXT,
    nome_evento TEXT,
    descrizione_evento TEXT,
    sottosistema TEXT,
    dettagli TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_scan_train_vehicle
ON public.scan_train(vehicle_id);

CREATE INDEX IF NOT EXISTS idx_scan_train_date
ON public.scan_train(data_evento);
npm install playwright @supabase/supabase-js dotenv
npx playwright install chromium
node scan-train.js
