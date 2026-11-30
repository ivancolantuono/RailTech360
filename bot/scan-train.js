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

const cfg = {
  subsystem: process.env.FILTER_SUBSYSTEM || 'Trazione',
  eventName: process.env.FILTER_EVENT_NAME || '*dia*',
  description: process.env.FILTER_DESCRIPTION || '*apertura*',
  days: Number(process.env.FILTER_DAYS || 10)
};

if (!Number.isFinite(cfg.days) || cfg.days <= 0) {
  throw new Error('FILTER_DAYS non valido.');
}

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