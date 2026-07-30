import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

import { trovaCsvPerCanale, leggiDaGCS } from "./gcs.ts";
import { parsaRigheCSV, type RigaNormalizzata } from "./csv.ts";
import {
  salvaInSupabaseStorage,
  salvaLogDBStart,
  salvaLogDBUpdate,
} from "./supabase.ts";
import { inviaEmailResend, extractDateRangeFromFilename } from "./email.ts";
import {
  cleanupFrodiEstrazioni,
  extractionDateFromFilename,
  saveFrodiEstrazioni,
} from "./frodi_estrazioni.ts";

const sbUrl = Deno.env.get("SB_URL")!;
const sbServiceRoleKey = Deno.env.get("SB_SERVICE_ROLE_KEY")!;
const gcsBucket = Deno.env.get("GCS_BUCKET")!;
const gcsKeyJson = Deno.env.get("GCS_KEY_JSON")!;
const resendApiKey = Deno.env.get("RESEND_API_KEY")!;
const emailSender = Deno.env.get("EMAIL_SENDER")!;
const emailRecipients = Deno.env.get("EMAIL_RECIPIENTS")!
  .split(",")
  .map((e) => e.trim())
  .filter((e) => e);

// Soglia: contratti.size > N_MINIMO  →  effettiva >= N_MINIMO+1
// N_MINIMO=1 → flagga device/CF con >= 2 contratti
const N_MINIMO = 1;

const supabase = createClient(sbUrl, sbServiceRoleKey);

interface SuspectRow {
  marketing_id: string;
  contratto: string;
  canale: string;
  cf: string | null;
  geo_countries: string | null;
  geo_states: string | null;
  geo_cities: string | null;
}

async function parseRequestBody(req: Request): Promise<{ isCron: boolean; skipEmail: boolean }> {
  try {
    const contentType = req.headers.get("content-type");
    if (!contentType || !contentType.includes("application/json")) {
      return { isCron: false, skipEmail: false };
    }
    const bodyText = await req.text();
    const body = JSON.parse(bodyText);
    const isCron = !!body.trigger;
    const skipEmail = body.skip_email === true;
    if (isCron) console.log("✅ Richiesta dal CRON-JOB rilevata");
    return { isCron, skipEmail };
  } catch (error) {
    console.warn("⚠️ Errore parsing body:", error);
    return { isCron: false, skipEmail: false };
  }
}

/**
 * Ingestion per singolo canale: trova file → legge GCS → parsa righe → save in DB.
 * In try/catch isolato per tolleranza ai fallimenti per canale (se app fallisce,
 * web continua e l'analisi gira comunque sui dati disponibili).
 */
async function ingestChannel(
  canale: 'web' | 'app',
  runId: number | null,
): Promise<{ file: string; extractionDate: string | null; righe: RigaNormalizzata[] }> {
  try {
    const file = await trovaCsvPerCanale(gcsBucket, gcsKeyJson, canale) || "";
    if (!file) {
      console.log(`ℹ️ Nessun file trovato per canale=${canale}`);
      return { file: "", extractionDate: null, righe: [] };
    }
    console.log(`✓ File ${canale.toUpperCase()}: ${file}`);

    const csv = await leggiDaGCS(gcsBucket, file, gcsKeyJson);
    const righe = parsaRigheCSV(csv, canale);
    const extractionDate = extractionDateFromFilename(file);

    await saveFrodiEstrazioni(supabase, righe, canale, extractionDate, file, runId);

    return { file, extractionDate, righe };
  } catch (err) {
    console.error(`❌ Ingestion ${canale} fallita:`, (err as Error).message);
    return { file: "", extractionDate: null, righe: [] };
  }
}

/**
 * Build CSV unificato: device sospetti + CF sospetti, distinguibili dalla colonna
 * "Tipo Sospetto" (ultima). CF Hash sempre incluso (per device è info aggiuntiva,
 * per cf è la chiave di clustering visiva — utile per cross-canale).
 */
function buildCsvUnified(deviceRows: SuspectRow[], cfRows: SuspectRow[]): string {
  const header = `"Marketing Cloud ID","Telepedaggio Contratto","Canale","CF Hash","GeoSegmentation Countries","GeoSegmentation States","Cities","Tipo Sospetto"`;
  if (deviceRows.length === 0 && cfRows.length === 0) return header;

  const escape = (val: string | null) => `"${(val || "").replace(/"/g, '""')}"`;

  const buildRow = (r: SuspectRow, tipo: 'device' | 'cf') =>
    [
      escape(r.marketing_id),
      escape(r.contratto.toUpperCase()),
      escape(r.canale),
      escape(r.cf),
      escape(r.geo_countries),
      escape(r.geo_states),
      escape(r.geo_cities),
      escape(tipo),
    ].join(",");

  const dataRows = [
    ...deviceRows.map((r) => buildRow(r, 'device')),
    ...cfRows.map((r) => buildRow(r, 'cf')),
  ];

  return [header, ...dataRows].join("\n");
}

/**
 * Stats device sospetti (totale + per canale).
 * idValidi = device unici (per canale) sospetti.
 * righeElaborate = righe totali (1 per contratto).
 */
function computeStats(rows: SuspectRow[]) {
  const uniqueDevicesAll = new Set<string>();
  const uniqueDevicesWeb = new Set<string>();
  const uniqueDevicesApp = new Set<string>();
  let righeWeb = 0;
  let righeApp = 0;

  for (const r of rows) {
    const key = `${r.marketing_id}|${r.canale}`;
    uniqueDevicesAll.add(key);
    if (r.canale === 'web') {
      uniqueDevicesWeb.add(r.marketing_id);
      righeWeb++;
    } else if (r.canale === 'app') {
      uniqueDevicesApp.add(r.marketing_id);
      righeApp++;
    }
  }

  return {
    idValidi: uniqueDevicesAll.size,
    righeElaborate: rows.length,
    web: { idValidi: uniqueDevicesWeb.size, righeElaborate: righeWeb },
    app: { idValidi: uniqueDevicesApp.size, righeElaborate: righeApp },
  };
}

/**
 * Stats CF sospetti. cfSospetti = numero di CF Hash unici con > N contratti.
 * crossChannel = numero di CF presenti su entrambi i canali (web+app).
 */
function computeCfStats(rows: SuspectRow[]) {
  const cfCanali = new Map<string, Set<string>>();
  let righeWeb = 0;
  let righeApp = 0;

  for (const r of rows) {
    if (!r.cf) continue;
    if (!cfCanali.has(r.cf)) cfCanali.set(r.cf, new Set());
    cfCanali.get(r.cf)!.add(r.canale);
    if (r.canale === 'web') righeWeb++;
    else if (r.canale === 'app') righeApp++;
  }

  let crossChannel = 0;
  let cfWeb = 0;
  let cfApp = 0;
  for (const canali of cfCanali.values()) {
    if (canali.size > 1) crossChannel++;
    if (canali.has('web')) cfWeb++;
    if (canali.has('app')) cfApp++;
  }

  return {
    cfSospetti: cfCanali.size,
    righeElaborate: rows.length,
    crossChannel,
    web: { cfSospetti: cfWeb, righeElaborate: righeWeb },
    app: { cfSospetti: cfApp, righeElaborate: righeApp },
  };
}

serve(async (req) => {
  const startTime = Date.now();
  const timestamp = new Date().toISOString();
  const outputFile = `output_bisettimanale_${timestamp.split("T")[0]}.csv`;

  const { isCron, skipEmail } = await parseRequestBody(req);

  console.log("🚀 INIZIO ELABORAZIONE BI-SETTIMANALE (DB-based)");
  console.log(`🔧 Soglia: > ${N_MINIMO} contratti (>= ${N_MINIMO + 1}) — ultimi 7 giorni`);
  if (skipEmail) console.log("ℹ️ Modalità TEST: email disabilitata");
  console.log(`📡 Trigger: ${isCron ? "CRON" : "MANUAL"}`);

  // 1. LOG START → ottieni run_id
  const runId = await salvaLogDBStart(supabase, {
    timestamp,
    file_input: "",
    file_output: outputFile,
  });

  const log = {
    timestamp,
    status: "errore",
    file_input: "",
    file_output: outputFile,
    id_validi: 0,
    righe_elaborate: 0,
    errore: null as string | null,
  };

  try {
    // 2. Cleanup storico estrazioni > 30gg
    await cleanupFrodiEstrazioni(supabase);

    // 3. INGESTION per canale (in parallelo, isolato per tolleranza)
    console.log("\n[1/4] Ingestion web + app...");
    const [web, app] = await Promise.all([
      ingestChannel('web', runId),
      ingestChannel('app', runId),
    ]);

    if (!web.file && !app.file) {
      throw new Error("Nessun file CSV trovato per WEB o APP");
    }

    const inputFiles = [web.file, app.file].filter(Boolean);
    log.file_input = inputFiles.join(" | ");

    // 4. Determina extraction_date di riferimento (web e app coincidono in pratica)
    const extractionDate = web.extractionDate || app.extractionDate;
    if (!extractionDate) {
      throw new Error("Impossibile determinare extraction_date dai file");
    }

    // 5. ANALISI via 2 SQL function in parallelo (device + cf)
    console.log(`\n[2/4] Analisi SQL su extraction_date=${extractionDate}...`);
    const canaliPresenti = [web.file && 'web', app.file && 'app'].filter(Boolean) as string[];

    const [deviceRes, cfRes] = await Promise.all([
      supabase.rpc('frodi_get_suspect_devices', {
        p_extraction_date: extractionDate,
        p_min_contratti: N_MINIMO,
        p_canali: canaliPresenti,
      }),
      supabase.rpc('frodi_get_suspect_cf', {
        p_extraction_date: extractionDate,
        p_min_contratti: N_MINIMO,
        p_canali: canaliPresenti,
      }),
    ]);
    if (deviceRes.error) throw new Error(`SQL device error: ${deviceRes.error.message}`);
    if (cfRes.error) throw new Error(`SQL cf error: ${cfRes.error.message}`);

    const deviceRows: SuspectRow[] = deviceRes.data || [];
    const cfRows: SuspectRow[] = cfRes.data || [];
    const deviceStats = computeStats(deviceRows);
    const cfStats = computeCfStats(cfRows);
    const combinedStats = { ...deviceStats, cf: cfStats };

    console.log(`✓ Device sospetti: ${deviceStats.idValidi} (web=${deviceStats.web.idValidi}, app=${deviceStats.app.idValidi}), ${deviceStats.righeElaborate} righe`);
    console.log(`✓ CF sospetti: ${cfStats.cfSospetti} (cross-canale=${cfStats.crossChannel}), ${cfStats.righeElaborate} righe`);

    // 5b. ANALISI STORICA rolling 30gg — intercetta sospetti distribuiti su più estrazioni
    console.log(`\n[2b/4] Analisi storica rolling 30gg...`);
    const [deviceRollingRes, cfRollingRes] = await Promise.all([
      supabase.rpc('frodi_get_suspect_devices_rolling', {
        p_min_contratti: N_MINIMO,
        p_canali: canaliPresenti,
      }),
      supabase.rpc('frodi_get_suspect_cf_rolling', {
        p_min_contratti: N_MINIMO,
        p_canali: canaliPresenti,
      }),
    ]);
    if (deviceRollingRes.error) throw new Error(`SQL device rolling error: ${deviceRollingRes.error.message}`);
    if (cfRollingRes.error) throw new Error(`SQL cf rolling error: ${cfRollingRes.error.message}`);

    // Mantieni solo i nuovi sospetti non già presenti nell'estrazione corrente
    const currentDeviceKeys = new Set(deviceRows.map(r => `${r.marketing_id}|${r.canale}`));
    const currentCfKeys = new Set(cfRows.map(r => r.cf).filter(Boolean));

    const newDeviceRows: SuspectRow[] = (deviceRollingRes.data || [])
      .filter((r: SuspectRow) => !currentDeviceKeys.has(`${r.marketing_id}|${r.canale}`));
    const newCfRows: SuspectRow[] = (cfRollingRes.data || [])
      .filter((r: SuspectRow) => r.cf && !currentCfKeys.has(r.cf));

    const storicoDeviceStats = computeStats(newDeviceRows);
    const storicoCfStats = computeCfStats(newCfRows);
    const hasStorico = newDeviceRows.length > 0 || newCfRows.length > 0;

    console.log(`✓ Storico nuovi device: ${storicoDeviceStats.idValidi}, nuovi CF: ${storicoCfStats.cfSospetti}`);

    // 6. Date range dal filename per email
    console.log("[3/4] Estrazione date range...");
    const dateRange = extractDateRangeFromFilename(web.file || app.file);
    console.log(`✓ Date range: "${dateRange}"`);

    const totaleSospetti = deviceStats.idValidi + cfStats.cfSospetti;

    // 7. NESSUN SOSPETTO (né corrente né storico) → email "tutto ok" + log + return
    if (totaleSospetti === 0 && !hasStorico) {
      console.log("✅ Nessun sospetto (device + cf, corrente + storico)");

      log.status = "completato";
      log.id_validi = 0;
      log.righe_elaborate = 0;

      if (!skipEmail && emailRecipients.length > 0) {
        await inviaEmailResend(
          emailRecipients, combinedStats, "nessun_sospetto", "",
          resendApiKey, emailSender, dateRange, N_MINIMO,
        );
        console.log("✓ Email inviata");
      } else if (skipEmail) {
        console.log("⚠️ Email skippata (TEST)");
      }

      await salvaLogDBUpdate(supabase, runId, log);

      const elapsed = Date.now() - startTime;
      console.log(`\n✅ COMPLETATO in ${elapsed}ms (NESSUN SOSPETTO)\n`);

      return jsonOk({
        status: "success",
        run_id: runId,
        message: "Nessun sospetto",
        stats: combinedStats,
        elapsed_ms: elapsed,
        date_range: dateRange,
        tipo: "bisettimanale",
      });
    }

    // 8. CSV unificato (corrente) + eventuale CSV storico + email
    console.log("[4/4] Build CSV + invio email...");

    // File corrente (solo se ci sono sospetti nell'estrazione attuale)
    let fileUrl = "";
    if (totaleSospetti > 0) {
      const csvContent = buildCsvUnified(deviceRows, cfRows);
      fileUrl = await salvaInSupabaseStorage(
        supabase, "frodi-output", outputFile, csvContent,
      );
    }

    // File storico (solo se ci sono nuovi sospetti dallo storico 30gg)
    const storicoOutputFile = `output_storico_bisettimanale_${timestamp.split("T")[0]}.csv`;
    let storicoFileUrl = "";
    if (hasStorico) {
      const storicoCsvContent = buildCsvUnified(newDeviceRows, newCfRows);
      storicoFileUrl = await salvaInSupabaseStorage(
        supabase, "frodi-output", storicoOutputFile, storicoCsvContent,
      );
      console.log(`✓ File storico salvato: ${storicoOutputFile}`);
    }

    log.status = "completato";
    log.id_validi = deviceStats.idValidi;
    log.righe_elaborate = deviceStats.righeElaborate + cfStats.righeElaborate;

    const storicoOpts = hasStorico ? {
      fileOutput: storicoOutputFile,
      fileUrl: storicoFileUrl,
      deviceStats: storicoDeviceStats,
      cfStats: storicoCfStats,
    } : null;

    if (!skipEmail) {
      if (emailRecipients.length === 0) {
        throw new Error("EMAIL_RECIPIENTS non configurato");
      }
      await inviaEmailResend(
        emailRecipients, combinedStats, totaleSospetti > 0 ? outputFile : "nessun_sospetto", fileUrl,
        resendApiKey, emailSender, dateRange, N_MINIMO, storicoOpts,
      );
      console.log("✓ Email inviata");
    } else {
      console.log("⚠️ Email skippata (TEST)");
      if (fileUrl) console.log(`ℹ️ File corrente: ${fileUrl}`);
      if (storicoFileUrl) console.log(`ℹ️ File storico: ${storicoFileUrl}`);
    }

    await salvaLogDBUpdate(supabase, runId, log);

    const elapsed = Date.now() - startTime;
    console.log(`\n✅ COMPLETATO in ${elapsed}ms\n`);

    return jsonOk({
      status: "success",
      run_id: runId,
      file_input_web: web.file || null,
      file_input_app: app.file || null,
      file_output: totaleSospetti > 0 ? outputFile : null,
      file_output_storico: hasStorico ? storicoOutputFile : null,
      stats: {
        totale: {
          idValidi: deviceStats.idValidi,
          righeElaborate: deviceStats.righeElaborate,
          cfSospetti: cfStats.cfSospetti,
          righeCf: cfStats.righeElaborate,
          crossChannelCf: cfStats.crossChannel,
        },
        web: deviceStats.web,
        app: deviceStats.app,
        cf: cfStats,
        storico: hasStorico ? {
          deviceIdValidi: storicoDeviceStats.idValidi,
          deviceRighe: storicoDeviceStats.righeElaborate,
          cfSospetti: storicoCfStats.cfSospetti,
        } : null,
      },
      file_url: fileUrl || null,
      file_url_storico: storicoFileUrl || null,
      elapsed_ms: elapsed,
      date_range: dateRange,
      tipo: "bisettimanale",
    });
  } catch (error) {
    console.error("❌ ERRORE:", error);
    log.errore = (error as Error).message;
    await salvaLogDBUpdate(supabase, runId, log);

    return new Response(
      JSON.stringify({
        status: "error",
        run_id: runId,
        message: (error as Error).message,
        elapsed_ms: Date.now() - startTime,
      }),
      { headers: { "Content-Type": "application/json" }, status: 500 },
    );
  }
});

function jsonOk(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    headers: { "Content-Type": "application/json" },
    status: 200,
  });
}
