#!/usr/bin/env node

/**
 * Backfill storico frodi_estrazioni dagli input GCS degli ultimi N giorni.
 *
 * - Legge input_7days_web_*.csv e input_7days_app_*.csv (bisettimanale)
 * - Legge file daily (qualunque .csv non output_*) se --include-daily
 * - Estrae (marketing_id, contratto, geo_*) per ogni riga
 * - Upsert in frodi_estrazioni con ON CONFLICT DO NOTHING (canale+data)
 *
 * Uso:
 *   node scripts/backfill-frodi-estrazioni.mjs [--days 30] [--source web|app|daily|all] [--dry-run]
 *
 * Env richieste (caricate da .env.frodi-combined.local di default):
 *   SB_URL, SB_SERVICE_ROLE_KEY, GCS_BUCKET, GCS_KEY_JSON
 */

import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

const DEFAULT_ENV_FILE = ".env.frodi-combined.local";
const DEFAULT_DAYS = 30;
const BATCH_SIZE = 1000;

function stripWrappingQuotes(value) {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function loadEnvFile(filePath) {
  try {
    const raw = readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const value = stripWrappingQuotes(trimmed.slice(eq + 1).trim());
      if (key && process.env[key] === undefined) process.env[key] = value;
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
}

function parseArgs(argv) {
  const args = {
    envFile: DEFAULT_ENV_FILE,
    days: DEFAULT_DAYS,
    source: "all", // web|app|daily|all
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    const next = argv[i + 1];
    switch (t) {
      case "--env-file": args.envFile = next; i++; break;
      case "--days": args.days = Number(next); i++; break;
      case "--source": args.source = next; i++; break;
      case "--dry-run": args.dryRun = true; break;
      case "--help":
      case "-h":
        printHelp(0);
        break;
      default:
        throw new Error(`Argomento non riconosciuto: ${t}`);
    }
  }
  if (!Number.isFinite(args.days) || args.days < 1) {
    throw new Error("--days deve essere >= 1");
  }
  if (!["web", "app", "daily", "all"].includes(args.source)) {
    throw new Error(`--source non valido: ${args.source}`);
  }
  return args;
}

function printHelp(code = 0) {
  console.log(`
Uso:
  node scripts/backfill-frodi-estrazioni.mjs [opzioni]

Opzioni:
  --env-file <path>   Default: .env.frodi-combined.local
  --days <n>          Finestra in giorni (default: 30)
  --source <canale>   web | app | daily | all (default: all)
  --dry-run           Lista e parsa i file ma non scrive in DB
`);
  process.exit(code);
}

// ============================================
// GCS auth (JWT RS256)
// ============================================
function base64url(buf) {
  return Buffer.from(buf).toString("base64")
    .replace(/=+$/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

async function getGcsAccessToken(keyJson) {
  const sa = JSON.parse(keyJson);
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const payload = {
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/devstorage.read_only",
    aud: "https://oauth2.googleapis.com/token",
    exp: now + 3600,
    iat: now,
  };
  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const sig = createSign("RSA-SHA256").update(unsigned).sign(sa.private_key);
  const jwt = `${unsigned}.${base64url(sig)}`;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }).toString(),
  });
  const data = await res.json();
  if (data.error) throw new Error(`GCS auth: ${data.error}: ${data.error_description}`);
  return data.access_token;
}

async function listGcsFiles(bucket, token) {
  const res = await fetch(
    `https://storage.googleapis.com/storage/v1/b/${bucket}/o?pageSize=1000`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) throw new Error(`GCS list error: ${res.status}`);
  const data = await res.json();
  return data.items || [];
}

async function downloadGcsFile(bucket, fileName, token) {
  const url = `https://storage.googleapis.com/storage/v1/b/${bucket}/o/${encodeURIComponent(fileName)}?alt=media`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`GCS download error ${res.status}: ${fileName}`);
  return await res.text();
}

// ============================================
// Selezione file
// ============================================
function filterFiles(items, source, days) {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const out = [];
  for (const it of items) {
    const name = it.name;
    if (!name.toLowerCase().endsWith(".csv")) continue;
    if (name.startsWith("output_")) continue;
    if (name.toUpperCase().includes("STORICO")) continue;
    if (new Date(it.updated).getTime() < cutoff) continue;

    let canale = null;
    if (name.startsWith("input_7days_web_")) canale = "web";
    else if (name.startsWith("input_7days_app_")) canale = "app";
    else canale = "daily";

    if (source !== "all" && source !== canale) continue;

    out.push({ name, updated: it.updated, canale });
  }
  return out.sort((a, b) => new Date(a.updated) - new Date(b.updated));
}

function extractionDateFromFilename(name) {
  const range = name.match(/(\d{8})-(\d{8})/);
  if (range) {
    const end = range[2];
    return `${end.substring(0, 4)}-${end.substring(4, 6)}-${end.substring(6, 8)}`;
  }
  const single = name.match(/(\d{8})(?!-)/);
  if (single) {
    const d = single[1];
    return `${d.substring(0, 4)}-${d.substring(4, 6)}-${d.substring(6, 8)}`;
  }
  return new Date().toISOString().split("T")[0];
}

// ============================================
// CSV parsing
// ============================================
function parseCSVLine(line) {
  const result = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1];
    if (ch === '"') {
      if (next === '"') { current += '"'; i++; }
      else { inQuotes = !inQuotes; }
    } else if (ch === "," && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current) result.push(current.trim());
  return result.map((c) => (c.startsWith('"') && c.endsWith('"')) ? c.slice(1, -1) : c);
}

function extractRowsFromCsv(csv) {
  const lines = csv.trim().split("\n");
  if (lines.length < 2) return [];
  const header = parseCSVLine(lines[0]);

  let iMkt = -1, iCtr = -1, iCountries = -1, iStates = -1, iCities = -1;
  header.forEach((col, idx) => {
    const cl = col.toLowerCase();
    if (iMkt === -1 && (
      cl.includes("marketing cloud id") || cl.includes("evar101") ||
      cl.includes("experience cloud id") || cl.includes("ecid") || cl.includes("evar25")
    )) iMkt = idx;
    if (iCtr === -1 && (
      (cl.includes("telepedaggio") && cl.includes("contratto")) ||
      cl.includes("evar186") ||
      cl.includes("order id") || cl.includes("evar17")
    )) iCtr = idx;
    if (iCountries === -1 && (cl.includes("geosegmentation countries") || cl === "countries")) iCountries = idx;
    if (iStates === -1 && (cl.includes("geosegmentation states") || cl === "states")) iStates = idx;
    if (iCities === -1 && cl === "cities") iCities = idx;
  });

  if (iMkt === -1 || iCtr === -1) {
    throw new Error(`Colonne Marketing ID o Contratto non trovate: ${header.join(", ")}`);
  }

  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const row = parseCSVLine(lines[i]);
    const marketingId = (row[iMkt] || "").trim();
    const contratto = (row[iCtr] || "").trim();
    if (!marketingId || !contratto) continue;
    rows.push({
      marketingId,
      contratto,
      countries: iCountries >= 0 ? (row[iCountries] || "").trim() : "",
      states: iStates >= 0 ? (row[iStates] || "").trim() : "",
      cities: iCities >= 0 ? (row[iCities] || "").trim() : "",
    });
  }
  return rows;
}

// ============================================
// Supabase REST insert
// ============================================
async function upsertBatch(sbUrl, sbKey, rows, canale, extractionDate, sourceFile) {
  const endpoint = `${sbUrl.replace(/\/$/, "")}/rest/v1/frodi_estrazioni?on_conflict=marketing_id,contratto,canale,extraction_date`;
  const payload = rows.map((r) => ({
    marketing_id: r.marketingId,
    contratto: r.contratto.toUpperCase(),
    canale,
    geo_countries: r.countries || null,
    geo_states: r.states || null,
    geo_cities: r.cities || null,
    extraction_date: extractionDate,
    source_file: sourceFile,
  }));
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      apikey: sbKey,
      authorization: `Bearer ${sbKey}`,
      Prefer: "resolution=ignore-duplicates,return=minimal",
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Supabase upsert ${res.status}: ${text}`);
  }
}

// ============================================
// Main
// ============================================
async function main() {
  const args = parseArgs(process.argv.slice(2));
  loadEnvFile(args.envFile);

  const sbUrl = process.env.SB_URL;
  const sbKey = process.env.SB_SERVICE_ROLE_KEY;
  const gcsBucket = process.env.GCS_BUCKET;
  const gcsKeyJson = process.env.GCS_KEY_JSON;

  if (!sbUrl || !sbKey) throw new Error("SB_URL / SB_SERVICE_ROLE_KEY mancanti");
  if (!gcsBucket || !gcsKeyJson) throw new Error("GCS_BUCKET / GCS_KEY_JSON mancanti");

  console.log(`📁 Backfill frodi_estrazioni (days=${args.days}, source=${args.source}, dry-run=${args.dryRun})`);

  const token = await getGcsAccessToken(gcsKeyJson);
  const all = await listGcsFiles(gcsBucket, token);
  const files = filterFiles(all, args.source, args.days);

  console.log(`✓ Trovati ${files.length} file da processare`);
  if (files.length === 0) return;

  let totalRows = 0;
  let totalSaved = 0;

  for (const f of files) {
    console.log(`\n▶ ${f.name} (canale=${f.canale}, updated=${f.updated})`);
    const csv = await downloadGcsFile(gcsBucket, f.name, token);
    let rows;
    try {
      rows = extractRowsFromCsv(csv);
    } catch (err) {
      console.warn(`  ⚠️ parsing fallito: ${err.message}`);
      continue;
    }
    const extractionDate = extractionDateFromFilename(f.name);
    console.log(`  ✓ ${rows.length} righe, extraction_date=${extractionDate}`);
    totalRows += rows.length;

    if (args.dryRun || rows.length === 0) continue;

    for (let i = 0; i < rows.length; i += BATCH_SIZE) {
      const batch = rows.slice(i, i + BATCH_SIZE);
      await upsertBatch(sbUrl, sbKey, batch, f.canale, extractionDate, f.name);
      totalSaved += batch.length;
      process.stdout.write(`\r  💾 inviate ${Math.min(i + BATCH_SIZE, rows.length)}/${rows.length}  `);
    }
    process.stdout.write("\n");
  }

  console.log(`\n✅ Completato: ${files.length} file, ${totalRows} righe parsate, ${totalSaved} inviate${args.dryRun ? " (dry-run)" : ""}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});
