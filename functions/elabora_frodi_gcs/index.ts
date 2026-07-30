import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
// Import moduli ESISTENTI
import { trovaCsvPiuRecente, leggiDaGCS } from "./gcs.ts";
import { filtraCSV, filtraCSVConDeduplicazione } from "./csv.ts";
import { salvaInSupabaseStorage, salvaLogDB } from "./supabase.ts";
import { inviaEmailResend, extractDateRangeFromFilename } from "./email.ts";
// Import NEW deduplication module
import { getProcessedContracts, saveProcessedContracts, cleanupOldContracts } from "./deduplication.ts";
// Import storico estrazioni (rolling 30gg)
import { cleanupFrodiEstrazioni, extractionDateFromFilename, saveFrodiEstrazioni } from "./frodi_estrazioni.ts";
// Environment variables
const sbUrl = Deno.env.get("SB_URL");
const sbServiceRoleKey = Deno.env.get("SB_SERVICE_ROLE_KEY");
const gcsBucket = Deno.env.get("GCS_BUCKET");
const gcsKeyJson = Deno.env.get("GCS_KEY_JSON");
const resendApiKey = Deno.env.get("RESEND_API_KEY");
const emailSender = Deno.env.get("EMAIL_SENDER");
const nMinimo = parseInt(Deno.env.get("N_MINIMO", "2"));
const emailRecipients = Deno.env.get("EMAIL_RECIPIENTS", "").split(",").map((e)=>e.trim()).filter((e)=>e);
// Feature flag per deduplicazione
const DEDUPLICATION_ENABLED = Deno.env.get("DEDUPLICATION_ENABLED", "true") === "true";
const supabase = createClient(sbUrl, sbServiceRoleKey);
/**
 * Rileva se la richiesta viene dal cron-job.org
 * Il cron invia un body con { "trigger": "daily_0030" }
 * Le richieste manuali di solito non hanno body
 */ async function isCronRequest(req) {
  try {
    const contentType = req.headers.get("content-type");
    // Se non è JSON, non è dal cron
    if (!contentType || !contentType.includes("application/json")) {
      return false;
    }
    const body = await req.text();
    // Se il body contiene "trigger", è dal cron
    if (body && body.includes("trigger")) {
      console.log("✅ Richiesta dal CRON-JOB rilevata");
      return true;
    }
    return false;
  } catch (error) {
    console.warn("⚠️ Errore rilevamento cron:", error);
    return false;
  }
}
/**
 * Handler principale - CON DEDUPLICAZIONE, DATE RANGE E CRON DETECTION
 */ serve(async (req)=>{
  const startTime = Date.now();
  const timestamp = new Date().toISOString();
  const outputFile = `output_filtrato_${timestamp.split("T")[0]}.csv`;
  // Rileva se è richiesta dal cron
  const isCron = await isCronRequest(req);
  let inputFile = "";
  const log = {
    timestamp,
    status: "inizio",
    file_input: "",
    file_output: outputFile,
    id_validi: 0,
    righe_elaborate: 0,
    righe_escluse_duplicati: 0,
    deduplicazione_abilitata: DEDUPLICATION_ENABLED
  };
  try {
    console.log("🚀 INIZIO ELABORAZIONE");
    console.log(`🔧 Config: N_MINIMO=${nMinimo}, Dedup=${DEDUPLICATION_ENABLED ? "ON" : "OFF"}`);
    console.log(`📡 Request type: ${isCron ? "CRON" : "MANUAL TEST"}`);
    // Cleanup storico estrazioni > 30gg (non bloccante)
    await cleanupFrodiEstrazioni(supabase);
    // ============================================
    // STEP 0: Setup deduplicazione
    // ============================================
    let processedContractHashes = new Set();
    let cleanedRecords = 0;
    if (DEDUPLICATION_ENABLED) {
      console.log("\n[0/7] Setup deduplicazione...");
      try {
        cleanedRecords = await cleanupOldContracts(supabase);
        log.cleaned_records = cleanedRecords;
        const processedMap = await getProcessedContracts(supabase);
        processedContractHashes = processedMap;
      } catch (error) {
        console.warn("⚠️ Errore setup dedup, continuo senza:", error.message);
        DEDUPLICATION_ENABLED = false;
      }
    }
    await salvaLogDB(supabase, log);
    // ============================================
    // STEP 1: Ricerca file
    // ============================================
    console.log(`\n[1/7] Ricerca file...`);
    inputFile = await trovaCsvPiuRecente(gcsBucket, gcsKeyJson);
    log.file_input = inputFile;
    // ============================================
    // STEP 2: Lettura file
    // ============================================
    console.log(`[2/7] Lettura file...`);
    const contenutoCsv = await leggiDaGCS(gcsBucket, inputFile, gcsKeyJson);
    // ============================================
    // STEP 3: Filtraggio [CON DEDUP se abilitato]
    // ============================================
    console.log(`[3/7] Filtraggio...`);
    let filteredResult;
    if (DEDUPLICATION_ENABLED) {
      // Usa nuova funzione con dedup
      filteredResult = await filtraCSVConDeduplicazione(contenutoCsv, nMinimo, processedContractHashes);
    } else {
      // Fallback: versione legacy
      filteredResult = filtraCSV(contenutoCsv, nMinimo);
    }
    const stats = filteredResult.stats;
    log.righe_escluse_duplicati = stats.righeEsclusePerDuplicato || 0;
    // Persisti TUTTE le righe grezze in frodi_estrazioni (dedup per canale+data)
    if (stats.righeAll && stats.righeAll.length) {
      try {
        await saveFrodiEstrazioni(
          supabase,
          stats.righeAll,
          'daily',
          extractionDateFromFilename(inputFile),
          inputFile,
        );
      } catch (err) {
        console.warn("⚠️ saveFrodiEstrazioni daily fallito:", err.message);
      }
    }
    if (emailRecipients.length === 0) {
      throw new Error("EMAIL_RECIPIENTS non configurato");
    }
    // ============================================
    // STEP 4: Estrazione date range dal filename
    // ============================================
    console.log(`[4/7] Estrazione date dal filename...`);
    const dateRange = extractDateRangeFromFilename(inputFile);
    console.log(`✓ Date range: "${dateRange}"`);
    // ============================================
    // VERIFICA: Contratti validi?
    // ============================================
    if (stats.idValidi === 0) {
      console.log("✅ Nessun contratto fraudolento rilevato!");
      log.status = "completato";
      log.id_validi = 0;
      log.righe_elaborate = 0;
      await inviaEmailResend(emailRecipients, stats, "nessun_sospetto", "", resendApiKey, emailSender, dateRange);
      await salvaLogDB(supabase, log);
      const elapsed = Date.now() - startTime;
      console.log(`\n✅ COMPLETATO in ${elapsed}ms (NESSUN SOSPETTO)\n`);
      // Response diversa se è cron
      if (isCron) {
        return new Response(JSON.stringify({
          status: "success",
          id_validi: 0,
          message: "OK - Nessun sospetto"
        }), {
          headers: {
            "Content-Type": "application/json"
          },
          status: 200
        });
      } else {
        return new Response(JSON.stringify({
          status: "success",
          message: "Elaborazione completata - Nessun contratto fraudolento rilevato",
          stats,
          elapsed_ms: elapsed,
          deduplication_enabled: DEDUPLICATION_ENABLED,
          date_range: dateRange
        }), {
          headers: {
            "Content-Type": "application/json"
          },
          status: 200
        });
      }
    }
    // ============================================
    // STEP 5: Salva contratti elaborati
    // ============================================
    let savedContracts = 0;
    if (DEDUPLICATION_ENABLED && stats.newContracts && stats.newContracts.length > 0) {
      console.log(`[5/7] Salvataggio ${stats.newContracts.length} nuovi contratti in DB...`);
      try {
        savedContracts = await saveProcessedContracts(supabase, stats.newContracts);
        log.saved_contracts = savedContracts;
      } catch (error) {
        console.warn("⚠️ Errore salvataggio, continuo:", error.message);
      }
    }
    // ============================================
    // STEP 6: Salvataggio file
    // ============================================
    console.log(`[6/7] Salvataggio file...`);
    const fileUrl = await salvaInSupabaseStorage(supabase, "frodi-output", outputFile, filteredResult.contenuto);
    log.status = "completato";
    log.id_validi = stats.idValidi;
    log.righe_elaborate = stats.righeElaborate;
    // ============================================
    // STEP 7: Invio email
    // ============================================
    console.log(`[7/7] Invio email...`);
    await inviaEmailResend(emailRecipients, stats, outputFile, fileUrl, resendApiKey, emailSender, dateRange);
    await salvaLogDB(supabase, log);
    const elapsed = Date.now() - startTime;
    console.log(`\n✅ COMPLETATO in ${elapsed}ms\n`);
    // Response diversa se è cron
    if (isCron) {
      // Response leggera per cron-job.org
      return new Response(JSON.stringify({
        status: "success",
        id_validi: stats.idValidi,
        righe_elaborate: stats.righeElaborate,
        righe_escluse_duplicati: log.righe_escluse_duplicati,
        elapsed_ms: elapsed
      }), {
        headers: {
          "Content-Type": "application/json"
        },
        status: 200
      });
    } else {
      // Response completa per test manuale
      return new Response(JSON.stringify({
        status: "success",
        file_input: inputFile,
        file_output: outputFile,
        stats,
        file_url: fileUrl,
        elapsed_ms: elapsed,
        deduplication_enabled: DEDUPLICATION_ENABLED,
        saved_contracts: savedContracts,
        cleaned_records: cleanedRecords,
        date_range: dateRange
      }), {
        headers: {
          "Content-Type": "application/json"
        },
        status: 200
      });
    }
  } catch (error) {
    console.error("❌ ERRORE:", error);
    log.status = "errore";
    log.errore = error.message;
    await salvaLogDB(supabase, log);
    // Response error (leggera sia per cron che per test)
    return new Response(JSON.stringify({
      status: "error",
      message: error.message,
      elapsed_ms: Date.now() - startTime
    }), {
      headers: {
        "Content-Type": "application/json"
      },
      status: 500
    });
  }
});
