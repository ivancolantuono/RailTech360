import 'dotenv/config';
import { chromium } from 'playwright';
import { createClient } from '@supabase/supabase-js';
import fs from 'node:fs/promises';
import path from 'node:path';

// ======================================================
// 1. CONFIGURAZIONE
// ======================================================

const train = String(
  process.argv[2] || process.env.TELEDIA_TRAIN || '102'
).replace(/\D/g, '');

if (!train) throw new Error('Numero treno non valido.');

const vehicleId = `etr1001cst${train}`;
const loginUrl = process.env.TELEDIA_LOGIN_URL;
const fleetUrl = process.env.TELEDIA_FLEET_URL;
const username = process.env.TELEDIA_USERNAME;
const password = process.env.TELEDIA_PASSWORD;

if (!loginUrl) throw new Error('TELEDIA_LOGIN_URL mancante.');
if (!fleetUrl) throw new Error('TELEDIA_FLEET_URL mancante.');
if (!username || !password) {
  throw new Error('TELEDIA_USERNAME o TELEDIA_PASSWORD mancanti.');
}


const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey =
  process.env.SUPABASE_SERVICE_KEY ||
  process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!supabaseUrl || !supabaseKey) {
  throw new Error('Credenziali Supabase mancanti: impossibile caricare i filtri.');
}

const supabaseConfigClient = createClient(
  supabaseUrl,
  supabaseKey,
  { auth: { persistSession: false } }
);

console.log('Caricamento filtri da Supabase...');

const { data: filterConfig, error: filterError } =
  await supabaseConfigClient
    .from('telediagnostica_config')
    .select('id, attiva, ricerche')
    .eq('id', 1)
    .single();

if (filterError) {
  throw new Error(
    `Errore lettura configurazione Supabase: ${filterError.message}`
  );
}

if (!filterConfig || filterConfig.attiva === false) {
  throw new Error('Configurazione Telediagnostica non attiva.');
}

const searches = Array.isArray(filterConfig.ricerche)
  ? filterConfig.ricerche
  : [];

const primarySearch = searches.find(
  item =>
    String(item?.id || '') === 'principale' &&
    item?.attiva !== false
);

if (!primarySearch) {
  throw new Error('Ricerca principale non trovata o disattivata.');
}

const configuredDescriptions = Array.isArray(primarySearch.descrizioni)
  ? primarySearch.descrizioni
  : (String(primarySearch.descrizione ?? '').trim()
      ? [primarySearch.descrizione]
      : []);

const cfg = {
  // Sottosistema e periodo vengono letti dalla configurazione salvata
  // dalla pagina RailTech360. Le variabili ambiente restano solo fallback
  // per configurazioni precedenti che non contengono ancora questi campi.
  subsystem: String(
    primarySearch.sottosistema ?? process.env.FILTER_SUBSYSTEM ?? 'Trazione'
  ).trim(),
  eventName: String(primarySearch.nome_evento ?? '').trim(),
  descriptions: [...new Set(configuredDescriptions
    .map(value => String(value ?? '').trim())
    .filter(Boolean))],
  // Mantiene il campo singolo per compatibilità con i file di debug e i flussi precedenti.
  description: configuredDescriptions.length === 1
    ? String(configuredDescriptions[0] ?? '').trim()
    : '',
  days: 5
};

if (!cfg.subsystem) {
  throw new Error('Sottosistema non configurato su Supabase.');
}

if (!cfg.eventName && !cfg.descriptions.length) {
  throw new Error('Nessun criterio di ricerca configurato su Supabase.');
}

cfg.days = 5;

console.log('FILTRI CARICATI DA SUPABASE:');
console.log('Nome evento:', cfg.eventName);
console.log('Descrizioni (OR):', cfg.descriptions.length ? cfg.descriptions : '(nessun filtro descrizione)');
console.log('Sottosistema:', cfg.subsystem);
console.log('Giorni:', cfg.days);


const now = new Date();
const cutoff = new Date(
  now.getTime() - cfg.days * 24 * 60 * 60 * 1000
);

// IDENTIFICATIVI REALI RILEVATI DAL PORTALE

const FIELD_IDS = {
  from: 'ctl00_MainContent_filtro_rpbFiltro_i0_rdpDaData_dateInput',
  to: 'ctl00_MainContent_filtro_rpbFiltro_i0_rdpAData_dateInput',
  subsystem: 'ctl00_MainContent_filtro_rpbFiltro_i0_rtbSubSystem'
};

// ======================================================
// 2. FUNZIONI GENERALI
// ======================================================

function normalize(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\*/g, '')
    .trim();
}

function formatDate(date) {
  const pad = n => String(n).padStart(2, '0');

  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function parseItalianDate(value) {
  const m = String(value || '').match(
    /(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?:(\d{2}))?/
  );

  if (!m) return null;

  return new Date(
    Number(m[3]),
    Number(m[2]) - 1,
    Number(m[1]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6] || 0)
  );
}

async function saveDebug(filename, data) {
  await fs.mkdir('output', { recursive: true });

  await fs.writeFile(
    path.join('output', filename),
    JSON.stringify(data, null, 2)
  );
}

// ======================================================
// 3. AVVIO BROWSER E LOGIN AUTOMATICO
// ======================================================

const browser = await chromium.launch({
  headless: String(process.env.HEADLESS).toLowerCase() === 'true'
});

// GitHub Actions invia SIGINT/SIGTERM quando l'utente annulla il workflow.
// Chiude Chromium subito, evitando che il browser resti aperto sul runner.
let shutdownSignalReceived = false;
const closeBrowserOnCancellation = async signal => {
  if (shutdownSignalReceived) return;
  shutdownSignalReceived = true;
  console.warn(`Interruzione richiesta (${signal}): chiusura immediata del browser.`);
  await browser.close().catch(() => {});
  process.exit(signal === 'SIGINT' ? 130 : 143);
};
process.once('SIGINT', () => { void closeBrowserOnCancellation('SIGINT'); });
process.once('SIGTERM', () => { void closeBrowserOnCancellation('SIGTERM'); });

const context = await browser.newContext({
  ignoreHTTPSErrors: true
});

const page = await context.newPage();
page.setDefaultTimeout(15000);

async function loginToTelediagnostica() {
  console.log('Apro la pagina di login Telediagnostica...');

  await page.goto(loginUrl, {
    waitUntil: 'domcontentloaded',
    timeout: 60000
  });

  await page.locator('#LoginUser_UserName').fill(username);
  await page.locator('#LoginUser_Password').fill(password);

  console.log('Invio le credenziali al portale...');

  await page.locator('#LoginUser_LoginButton').click();

  await page.waitForLoadState('domcontentloaded')
    .catch(() => {});

  await page.waitForTimeout(1500);

  if (/login\.aspx/i.test(page.url())) {
    throw new Error(
      'Login non riuscito: il portale mostra ancora la pagina di accesso.'
    );
  }

  console.log('Login completato.');
}

// ======================================================
// 4. SCORRIMENTO E RICERCA TRENO
// ======================================================

async function scrollFrame(frame) {
  try {
    return await frame.evaluate(() => {
      const elements = [
        document.scrollingElement,
        ...document.querySelectorAll('*')
      ].filter(Boolean);

      const candidates = elements.filter(el => {
        const style = getComputedStyle(el);

        return el.scrollHeight > el.clientHeight + 10 &&
          /(auto|scroll)/.test(
            `${style.overflow} ${style.overflowY}`
          );
      });

      candidates.sort((a, b) =>
        (b.scrollHeight - b.clientHeight) -
        (a.scrollHeight - a.clientHeight)
      );

      for (const el of candidates) {
        const before = el.scrollTop;

        el.scrollTop = Math.min(
          before + Math.max(300, el.clientHeight * 0.7),
          el.scrollHeight
        );

        if (el.scrollTop > before) return true;
      }

      const root = document.scrollingElement;

      if (root && root.scrollTop < root.scrollHeight) {
        const before = root.scrollTop;
        root.scrollTop += window.innerHeight * 0.7;
        return root.scrollTop > before;
      }

      return false;
    });
  } catch {
    return false;
  }
}

async function findAndClickText(text, maxScrolls = 60) {
  for (let step = 0; step <= maxScrolls; step++) {
    for (const frame of page.frames()) {
      try {
        const locator = frame.getByText(text, { exact: true });
        const count = await locator.count();

        for (let i = 0; i < count; i++) {
          const item = locator.nth(i);

          if (await item.isVisible().catch(() => false)) {
            await item.scrollIntoViewIfNeeded().catch(() => {});
            await item.click({ timeout: 7000 });
            return true;
          }
        }
      } catch {
        // Prova il frame successivo.
      }
    }

    if (step === maxScrolls) break;

    let moved = false;

    for (const frame of page.frames()) {
      if (await scrollFrame(frame)) moved = true;
    }

    if (!moved) break;

    await page.waitForTimeout(300);
  }

  return false;
}

// ======================================================
// 5. CLIC SU SCHEDE E CRITERI
// ======================================================

async function clickVisibleText(text) {
  for (const frame of page.frames()) {
    try {
      const result = await frame.evaluate(text => {
        const clean = value => String(value || '')
          .replace(/\s+/g, ' ')
          .trim();

        const elements = [
          ...document.querySelectorAll(
            'a, span, button, div, li, td, [role="tab"]'
          )
        ];

        const candidates = elements.filter(el =>
          clean(el.innerText || el.textContent) === text &&
          el.getClientRects().length > 0
        );

        candidates.sort((a, b) =>
          a.getBoundingClientRect().width *
          a.getBoundingClientRect().height -
          b.getBoundingClientRect().width *
          b.getBoundingClientRect().height
        );

        for (const el of candidates) {
          const clickable = el.closest(
            'a, button, [role="tab"], .rtsLink, .rmLink'
          ) || el;

          const style = getComputedStyle(clickable);

          if (
            style.display === 'none' ||
            style.visibility === 'hidden'
          ) continue;

          clickable.click();
          return true;
        }

        return false;
      }, text);

      if (result) return true;
    } catch {
      // Continua con il frame successivo.
    }
  }

  return false;
}

async function clickTab(name) {
  console.log(`Apro scheda ${name}...`);

  if (!(await clickVisibleText(name))) {
    throw new Error(`Scheda ${name} non trovata.`);
  }

  await page.waitForTimeout(800);
}

async function openCriterion(name) {
  console.log(`Apro criterio ${name}...`);

  if (!(await clickVisibleText(name))) {
    throw new Error(`Criterio ${name} non trovato.`);
  }

  await page.waitForTimeout(600);
}

async function closeCriterion(name) {
  console.log(`Richiudo criterio ${name}...`);

  if (!(await clickVisibleText(name))) {
    throw new Error(`Impossibile richiudere ${name}.`);
  }

  await page.waitForTimeout(600);
}
// ======================================================
// 6. COMPILAZIONE DATE E SOTTOSISTEMA
// ======================================================

async function setKnownField(fieldId, value, label) {
  const diagnostics = [];

  for (const frame of page.frames()) {
    try {
      const locator = frame.locator(
        `input[id="${fieldId}"]`
      ).first();

      const count = await locator.count();

      const visible = count
        ? await locator.isVisible().catch(() => false)
        : false;

      diagnostics.push({
        frame: frame.url(),
        count,
        visible
      });

      if (count && visible) {
        await locator.fill(value);
        await locator.press('Tab').catch(() => {});

        await page.waitForTimeout(250);

        const actual = await locator.inputValue();

        console.log(`Campo ${label}:`, {
          id: await locator.getAttribute('id'),
          value: actual
        });

        if (actual !== value) {
          throw new Error(
            `Valore errato nel campo ${label}: atteso "${value}", trovato "${actual}".`
          );
        }

        return true;
      }
    } catch (error) {
      if (error.message.includes('Valore errato')) {
        throw error;
      }
    }
  }

  await saveDebug(
    `debug-campo-${label.replace(/\s+/g, '-')}.json`,
    diagnostics
  );

  throw new Error(
    `Campo ${label} non trovato o non visibile. ID cercato: ${fieldId}`
  );
}

async function readKnownField(fieldId) {
  for (const frame of page.frames()) {
    try {
      const locator = frame.locator(
        `input[id="${fieldId}"]`
      ).first();

      if (
        await locator.count() &&
        await locator.isVisible().catch(() => false)
      ) {
        return await locator.inputValue();
      }
    } catch {
      // Continua con il frame successivo.
    }
  }

  return null;
}

// ======================================================
// 7. COMPILAZIONE NOME PARZIALE E DESCRIZIONE PARZIALE
// ======================================================

async function setPartialField(caption, value) {
  for (const frame of page.frames()) {
    try {
      const result = await frame.evaluate(
        ({ caption, value }) => {
          const norm = text => String(text || '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();

          const walker = document.createTreeWalker(
            document.body,
            NodeFilter.SHOW_TEXT
          );

          const labels = [];

          while (walker.nextNode()) {
            const node = walker.currentNode;

            if (norm(node.nodeValue) !== norm(caption)) {
              continue;
            }

            const element = node.parentElement;
            if (!element) continue;

            const rect = element.getBoundingClientRect();

            if (rect.width > 0 && rect.height > 0) {
              labels.push(rect);
            }
          }

          const inputs = [
            ...document.querySelectorAll(
              'input:not([type="hidden"]), textarea'
            )
          ].filter(input => {
            const rect = input.getBoundingClientRect();
            const style = getComputedStyle(input);
            const type = (input.type || '').toLowerCase();

            return rect.width > 0 &&
              rect.height > 0 &&
              style.display !== 'none' &&
              style.visibility !== 'hidden' &&
              ![
                'button',
                'submit',
                'checkbox',
                'radio',
                'image'
              ].includes(type);
          });

          let best = null;
          let bestScore = Infinity;

          for (const label of labels) {
            for (const input of inputs) {
              const rect = input.getBoundingClientRect();

              const verticalGap = rect.top - label.bottom;
              const horizontalGap = Math.abs(
                rect.left - label.left
              );

              if (
                verticalGap < -8 ||
                verticalGap > 100 ||
                horizontalGap > 350
              ) continue;

              const score =
                Math.max(0, verticalGap) * 3 +
                horizontalGap;

              if (score < bestScore) {
                bestScore = score;
                best = input;
              }
            }
          }

          if (!best) {
            return {
              success: false,
              reason: 'Campo non trovato sotto etichetta'
            };
          }

          best.focus();

          const prototype =
            best.tagName === 'TEXTAREA'
              ? HTMLTextAreaElement.prototype
              : HTMLInputElement.prototype;

          const setter = Object.getOwnPropertyDescriptor(
            prototype,
            'value'
          ).set;

          setter.call(best, value);

          best.dispatchEvent(
            new Event('input', { bubbles: true })
          );

          best.dispatchEvent(
            new Event('change', { bubbles: true })
          );

          best.blur();

          return {
            success: best.value === value,
            id: best.id,
            name: best.name,
            value: best.value
          };
        },
        { caption, value }
      );

      console.log(`Campo ${caption}:`, result);

      if (result.success) {
        return result.value;
      }

      await saveDebug(
        `debug-${caption.replace(/\s+/g, '-')}.json`,
        result
      );

    } catch (error) {
      console.log(
        `Errore campo ${caption}:`,
        error.message
      );
    }
  }

  throw new Error(
    `Impossibile compilare il campo ${caption}.`
  );
}

// ======================================================
// 8. PULSANTE CERCA
// ======================================================

async function clickSearchButton() {
  for (const frame of page.frames()) {
    try {
      const clicked = await frame.evaluate(() => {
        const clean = text => String(text || '')
          .replace(/\s+/g, ' ')
          .trim();

        const elements = [
          ...document.querySelectorAll(
            'button, input[type="button"], input[type="submit"], a'
          )
        ];

        const target = elements.find(el => {
          const text = clean(
            el.innerText || el.value || el.textContent
          );

          return text === 'Cerca' &&
            el.getClientRects().length > 0 &&
            !el.disabled;
        });

        if (!target) return false;

        target.click();
        return true;
      });

      if (clicked) return true;

    } catch {
      // Continua con il frame successivo.
    }
  }

  return false;
}
// ======================================================
// 9. ESTRAZIONE EVENTI CON TENTATIVI AUTOMATICI
// ======================================================

async function readEvents() {
  const maxAttempts = 5;
  const collected = new Map();
  const attemptsDebug = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    console.log(
      `Estrazione eventi: tentativo ${attempt}/${maxAttempts}`
    );

    const frameDebug = [];
    let navigationError = false;

    // Riacquisisce i frame ad ogni tentativo.
    // Un frame precedente potrebbe essere stato sostituito.
    const currentFrames = page.frames();

    for (const frame of currentFrames) {
      try {
        const result = await frame.evaluate(vehicleId => {
          const clean = value => String(value ?? '')
            .replace(/\u00a0/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();

          const datePattern =
            /\b\d{1,2}\/\d{1,2}\/\d{4}\s+\d{1,2}:\d{2}/;

          const found = [];

          for (const tr of document.querySelectorAll('tr')) {
            const cells = [
              ...tr.querySelectorAll(':scope > td, :scope > th')
            ].map(cell => clean(cell.innerText));

            if (cells.length < 18) continue;

            const hasVehicle = cells.some(value =>
              value.toLowerCase() === vehicleId.toLowerCase()
            );

            const hasDate = cells.some(value =>
              datePattern.test(value)
            );

            if (hasVehicle && hasDate) {
              found.push(cells);
            }
          }

          return {
            url: location.href,
            title: document.title,
            rows: found,
            tableCount: document.querySelectorAll('table').length
          };
        }, vehicleId);

        frameDebug.push({
          url: result.url,
          title: result.title,
          rows: result.rows.length,
          tables: result.tableCount
        });

        for (const row of result.rows) {
          collected.set(row.join('|'), row);
        }

      } catch (error) {
        const message = error.message || String(error);

        frameDebug.push({
          url: frame.url(),
          error: message
        });

        if (
          /Execution context was destroyed/i.test(message) ||
          /Frame was detached/i.test(message) ||
          /Target closed/i.test(message) ||
          /Cannot find context/i.test(message)
        ) {
          navigationError = true;
        }
      }
    }

    attemptsDebug.push({
      attempt,
      frames: frameDebug,
      rowsFound: collected.size,
      navigationError
    });

    console.log(
      `Tentativo ${attempt}: ${collected.size} righe individuate.`
    );

    // Se abbiamo trovato almeno una riga, non serve riprovare.
    if (collected.size > 0) {
      break;
    }

    // Se non ci sono errori di navigazione, probabilmente
    // la ricerca ha restituito realmente zero risultati.
    if (!navigationError) {
      console.log(
        'Nessun errore di navigazione rilevato. Interrompo i tentativi.'
      );
      break;
    }

    // Se il frame è stato distrutto o sostituito,
    // aspettiamo il caricamento e riproviamo.
    if (attempt < maxAttempts) {
      console.log(
        'Frame modificato durante la lettura. Attendo e riprovo...'
      );

      await page.waitForLoadState('domcontentloaded')
        .catch(() => {});

      await page.waitForTimeout(2000);
    }
  }

  await saveDebug(
    `train-${train}-frames-debug.json`,
    attemptsDebug
  );

  console.log(
    `Estrazione completata: ${collected.size} righe totali.`
  );

  return [...collected.values()];
}
// ======================================================
// 10. AVVIO DELLA SCANSIONE
// ======================================================

try {
  console.log('');
  console.log('====================================');
  console.log('RAILTECH360 - TELEDIAGNOSTICA');
  console.log('====================================');

  console.log(`Treno richiesto: ${train}`);
  console.log(`Veicolo: ${vehicleId}`);
  console.log(`Sottosistema: ${cfg.subsystem}`);
  console.log(`Periodo: ultimi ${cfg.days} giorni`);

  // LOGIN AUTOMATICO E APERTURA FLOTTA
  await loginToTelediagnostica();

  await page.goto(fleetUrl, {
    waitUntil: 'domcontentloaded',
    timeout: 60000
  });

  await page.waitForTimeout(1500);

  if (/login\.aspx/i.test(page.url())) {
    throw new Error('Il portale ha richiesto nuovamente il login.');
  }

  // RICERCA TRENO
  console.log(`Cerco automaticamente ${vehicleId}...`);

  const vehicleFound = await findAndClickText(
    vehicleId,
    Number(process.env.MAX_VEHICLE_SCROLLS || 60)
  );

  if (!vehicleFound) {
    throw new Error(`Treno ${vehicleId} non trovato.`);
  }

  console.log(`Treno ${vehicleId} selezionato.`);

  await page.waitForLoadState('domcontentloaded')
    .catch(() => {});

  await page.waitForTimeout(1200);

  // APERTURA DIAGNOSTICA STORICA
  const historyUrl = new URL(
    '/TeleDia.Portal.Web/Portal/DiagnosticaStorica.aspx',
    new URL(fleetUrl).origin
  );

  historyUrl.searchParams.set('fleet', 'ETR1000');
  historyUrl.searchParams.set('loco', vehicleId);
  historyUrl.searchParams.set('locale', 'it');

  console.log('Apro Diagnostica Storica.');

  await page.goto(historyUrl.toString(), {
    waitUntil: 'domcontentloaded',
    timeout: 60000
  });

  await page.waitForTimeout(1500);

  if (/login\.aspx/i.test(page.url())) {
    throw new Error(
      'Sessione non valida durante apertura Diagnostica Storica.'
    );
  }

  if (!page.url().toLowerCase().includes('diagnosticastorica.aspx')) {
    throw new Error(
      `Non sono arrivato alla Diagnostica Storica. URL: ${page.url()}`
    );
  }

  // ----------------------------------------------------
  // FASE 1: DATE E SOTTOSISTEMA
  // ----------------------------------------------------

  console.log('');
  console.log('FASE 1 - DATE E SOTTOSISTEMA');

  const dateFrom = formatDate(cutoff);
  const dateTo = formatDate(now);

  console.log('Da:', dateFrom);
  console.log('A:', dateTo);
  console.log('Sottosistema:', cfg.subsystem);

  await setKnownField(
    FIELD_IDS.from,
    dateFrom,
    'Da'
  );

  await setKnownField(
    FIELD_IDS.to,
    dateTo,
    'A'
  );

  await setKnownField(
    FIELD_IDS.subsystem,
    cfg.subsystem,
    'Sottosistema'
  );

  const initialChecks = [
    {
      field: 'Da',
      expected: dateFrom,
      actual: await readKnownField(FIELD_IDS.from)
    },
    {
      field: 'A',
      expected: dateTo,
      actual: await readKnownField(FIELD_IDS.to)
    },
    {
      field: 'Sottosistema',
      expected: cfg.subsystem,
      actual: await readKnownField(FIELD_IDS.subsystem)
    }
  ].map(item => ({
    ...item,
    matches: item.expected === item.actual
  }));

  console.log('Verifica date e sottosistema:', initialChecks);

  if (!initialChecks.every(item => item.matches)) {
    await saveDebug(
      'teledia-initial-check.json',
      initialChecks
    );

    throw new Error(
      'Date o sottosistema non verificati. Procedura interrotta.'
    );
  }

  // ----------------------------------------------------
  // FASE 2: FILTRI EVENTI
  // ----------------------------------------------------

  console.log('');
  console.log('FASE 2 - FILTRI EVENTI');

  await clickTab('Eventi');

  // NOME EVENTO: criterio facoltativo.
  // Se vuoto, non apriamo il pannello e non applichiamo il filtro.
  let nameActual = '';
  if (cfg.eventName) {
    await openCriterion('Nome evento');

    console.log('Inserisco Nome parziale:', cfg.eventName);

    nameActual = await setPartialField(
      'Nome parziale',
      cfg.eventName
    );

    if (nameActual !== cfg.eventName) {
      throw new Error('Nome parziale non verificato.');
    }

    await closeCriterion('Nome evento');
  } else {
    console.log('Nome evento non impostato: criterio facoltativo saltato.');
  }

  // DESCRIZIONE EVENTO: una ricerca separata per ogni filtro selezionato.
  // Il portale può richiudere il pannello dopo ogni ricerca: lo riapro
  // all'inizio di ogni iterazione prima di compilare il campo.
  const descriptionsToSearch = cfg.descriptions.length
    ? cfg.descriptions
    : [''];

  const collectedRows = new Map();
  const descriptionChecks = [];

  for (let index = 0; index < descriptionsToSearch.length; index++) {
    const description = descriptionsToSearch[index];

    console.log(
      `Ricerca descrizione ${index + 1}/${descriptionsToSearch.length}:`,
      description || '(nessun filtro descrizione)'
    );

    // Dopo ogni ricerca il portale può riportare a un'altra vista.
    // Torno esplicitamente su Eventi e riapro il criterio prima del filtro successivo.
    await clickTab('Eventi');
    await openCriterion('Descrizione evento');

    const descriptionActual = await setPartialField(
      'Descrizione parziale',
      description
    );

    const descriptionCheck = {
      field: `Descrizione parziale ${index + 1}`,
      expected: description,
      actual: descriptionActual,
      matches: descriptionActual === description
    };
    descriptionChecks.push(descriptionCheck);

    if (!descriptionCheck.matches) {
      throw new Error(
        `Verifica descrizione ${index + 1} non superata. Ricerca interrotta.`
      );
    }

    if (!(await clickSearchButton())) {
      throw new Error(
        `Pulsante Cerca non trovato per la descrizione ${index + 1}.`
      );
    }

    console.log('Pulsante Cerca premuto per la descrizione:', description || '(vuota)');

    await page.waitForLoadState('domcontentloaded')
      .catch(() => {});
    await page.waitForTimeout(8000);

    const rowsForDescription = await readEvents();
    console.log(
      `Righe trovate per questa descrizione: ${rowsForDescription.length}`
    );

    for (const row of rowsForDescription) {
      collectedRows.set(row.join('|'), row);
    }
  }

  const rawRows = [...collectedRows.values()];
  console.log(
    `Righe totali unite (senza duplicati): ${rawRows.length}`
  );

  // ----------------------------------------------------
  // VERIFICA DEI CRITERI
  // ----------------------------------------------------

  const finalChecks = [
    ...initialChecks,
    {
      field: 'Nome parziale',
      expected: cfg.eventName,
      actual: nameActual,
      matches: nameActual === cfg.eventName
    },
    ...descriptionChecks
  ];

  console.log('VERIFICA COMPLETA DEI FILTRI:');
  console.log(finalChecks);

  await saveDebug(
    'teledia-filter-check.json',
    finalChecks
  );

  if (!finalChecks.every(item => item.matches)) {
    throw new Error(
      'Verifica dei filtri non superata. Ricerca non completata.'
    );
  }

  console.log('TUTTI I CRITERI SONO STATI VERIFICATI.');

  // ----------------------------------------------------
  // MAPPATURA COLONNE
  // ----------------------------------------------------

  const events = rawRows.map(row => ({
    vehicle: row[3] || vehicleId,
    train_number: train,
    composition: row[4] || '',
    coach: row[6] || '',
    processor: row[8] || '',
    event_id: row[9] || '',
    subsystem: row[10] || '',
    start_at_raw: row[11] || '',
    end_at_raw: row[12] || '',
    duration_seconds: row[13] || '',
    error_code: row[14] || '',
    priority: row[15] || '',
    event_name: row[16] || '',
    description: row[17] || '',
    position: row[18] || '',
    speed_kmh: row[19] || '',
    raw_row: row
  }));

  // ----------------------------------------------------
  // FILTRO FINALE LOCALE
  // ----------------------------------------------------

  const matches = events.filter(event => {
    const nameOk = !cfg.eventName ||
      normalize(event.event_name).includes(normalize(cfg.eventName));

    const descriptionOk = !cfg.descriptions.length ||
      cfg.descriptions.some(description =>
        normalize(event.description).includes(normalize(description))
      );

    const subsystemOk =
      normalize(event.subsystem) === normalize(cfg.subsystem);

    const startDate = parseItalianDate(event.start_at_raw);

    const dateOk = startDate &&
      startDate >= cutoff &&
      startDate <= now;

    return nameOk &&
      descriptionOk &&
      subsystemOk &&
      dateOk;

  }).map(event => ({
    ...event,
    status: 'Da validare',
    source: 'Telediagnostica',
    captured_at: new Date().toISOString()
  }));

  // ----------------------------------------------------
  // SALVATAGGIO JSON
  // ----------------------------------------------------

  await fs.mkdir('output', { recursive: true });

  await fs.writeFile(
    `output/train-${train}-raw.json`,
    JSON.stringify({
      capturedAt: new Date().toISOString(),
      vehicleId,
      url: page.url(),
      rowCount: events.length,
      rows: events
    }, null, 2)
  );

  await fs.writeFile(
    `output/train-${train}-filtered.json`,
    JSON.stringify({
      train,
      criteria: cfg,
      cutoff: cutoff.toISOString(),
      totalRows: events.length,
      matched: matches.length,
      events: matches
    }, null, 2)
  );

  await page.screenshot({
    path: `output/train-${train}-results.png`,
    fullPage: true
  });
    // ----------------------------------------------------
  // RIEPILOGO
  // ----------------------------------------------------

  console.log('');
  console.log('====================================');
  console.log(`TRENO: ${train}`);
  console.log(`RIGHE LETTE: ${events.length}`);
  console.log(`EVENTI TROVATI: ${matches.length}`);
  console.log('====================================');

  for (const event of matches) {
    console.log(
      `${event.event_id} | ${event.event_name} | ${event.description}`
    );
  }

  console.log('JSON salvati nella cartella output.');

  // ----------------------------------------------------
  // SUPABASE OPZIONALE
  // ----------------------------------------------------

  if (
    String(process.env.SAVE_TO_SUPABASE).toLowerCase() === 'true'
  ) {
    if (
      !process.env.SUPABASE_URL ||
      !(process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)
    ) {
      throw new Error('Configurazione Supabase incompleta.');
    }

    const supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY,
      {
        auth: { persistSession: false }
      }
    );

    // RAGGRUPPAMENTO EVENTI: MANTIENE SEMPRE LA RIGA PIÙ AGGIORNATA
    const latestById = new Map();

    for (const event of matches) {
      if (!event.event_id) continue;

      const id = String(event.event_id);

      const currentEnd = parseItalianDate(event.end_at_raw)?.getTime() ?? -1;
      const currentStart = parseItalianDate(event.start_at_raw)?.getTime() ?? -1;

      const previous = latestById.get(id);

      if (!previous) {
        latestById.set(id, {
          event,
          endTime: currentEnd,
          startTime: currentStart
        });
        continue;
      }

      // Prima confronta la fine evento, poi l'inizio evento.
      if (
        currentEnd > previous.endTime ||
        (
          currentEnd === previous.endTime &&
          currentStart > previous.startTime
        )
      ) {
        latestById.set(id, {
          event,
          endTime: currentEnd,
          startTime: currentStart
        });
      }
    }

    const payload = [...latestById.values()].map(({ event }) => ({
      source_event_id: event.event_id,
      vehicle: event.vehicle,
      train_number: event.train_number,
      composition: event.composition,
      coach: event.coach,
      subsystem: event.subsystem,
      processor: event.processor,
      error_code: event.error_code,
      priority: event.priority,
      event_name: event.event_name,
      description: event.description,
      start_at_raw: event.start_at_raw,
      end_at_raw: event.end_at_raw,
      duration_seconds: event.duration_seconds,
      position: event.position,
      speed_kmh: event.speed_kmh,
      status: 'Da validare',
      raw_data: event.raw_row
    }));

    console.log(
      `Deduplicazione completata: ${matches.length} righe iniziali, ${payload.length} eventi univoci.`
    );

    
    if (payload.length) {
      const table = process.env.SUPABASE_TABLE || 'telediagnostica_eventi';
      const scanAt = new Date().toISOString();
      const sourceIds = [...new Set(payload.map(event => event.source_event_id))];
    
      const { data: existingRows, error: readError } = await supabase
        .from(table)
        .select('vehicle,source_event_id,status,first_seen_at')
        .eq('vehicle', vehicleId)
        .in('source_event_id', sourceIds);
    
      if (readError) throw readError;
    
      const existingById = new Map(
        (existingRows || []).map(row => [
          String(row.source_event_id),
          row
        ])
      );
    
      const rowsToSave = payload.map(event => {
        const existing = existingById.get(
          String(event.source_event_id)
        );
    
        return {
          ...event,
          status: existing?.status ?? event.status,
          first_seen_at: existing?.first_seen_at || scanAt,
          last_seen_at: scanAt,
          last_scan_at: scanAt
        };
      });
    
      const { error } = await supabase
        .from(table)
        .upsert(rowsToSave, {
          onConflict: 'vehicle,source_event_id',
          ignoreDuplicates: false
        });
    
      if (error) throw error;
    
      console.log(
        `Inseriti/aggiornati ${rowsToSave.length} eventi su Supabase. Timestamp scansione: ${scanAt}`
      );
    }
  }

} catch (error) {
  console.error('');
  console.error('ERRORE DURANTE LA RICERCA:');
  console.error(error);

  await fs.mkdir('output', { recursive: true });

  await page.screenshot({
    path: `output/train-${train}-error.png`,
    fullPage: true
  }).catch(() => {});

  throw error;

} finally {
  await browser.close();
}
