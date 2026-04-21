import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// Import moduli
import { trovaCsvPerCanale, leggiDaGCS } from "./gcs.ts";
import { filtraCSVBisettimanale } from "./csv.ts";
import { salvaInSupabaseStorage, salvaLogDB } from "./supabase.ts";
import { inviaEmailResend, extractDateRangeFromFilename } from "./email.ts";
import {
  cleanupFrodiEstrazioni,
  extractionDateFromFilename,
  saveFrodiEstrazioni,
} from "./frodi_estrazioni.ts";

// Environment variables
const sbUrl = Deno.env.get("SB_URL")!;
const sbServiceRoleKey = Deno.env.get("SB_SERVICE_ROLE_KEY")!;
const gcsBucket = Deno.env.get("GCS_BUCKET")!;
const gcsKeyJson = Deno.env.get("GCS_KEY_JSON")!;
const resendApiKey = Deno.env.get("RESEND_API_KEY")!;
const emailSender = Deno.env.get("EMAIL_SENDER")!;
const emailRecipients = Deno.env.get("EMAIL_RECIPIENTS")!
  .split(",")
  .filter((e) => e.trim());

// Soglia fissa: >= N_MINIMO+1 contratti
const N_MINIMO = 2;

const supabase = createClient(sbUrl, sbServiceRoleKey);

/**
 * Rileva se la richiesta viene dal cron-job.org e estrae parametri
 */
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

    if (isCron) {
      console.log("✅ Richiesta dal CRON-JOB rilevata");
    }

    return { isCron, skipEmail };
  } catch (error) {
    console.warn("⚠️ Errore parsing body:", error);
    return { isCron: false, skipEmail: false };
  }
}

/**
 * Handler principale - ELABORAZIONE BI-SETTIMANALE
 *
 * Caratteristiche:
 * - Ultimi 7 giorni (gestito da Adobe Analytics nel CSV)
 * - Soglia >= N_MINIMO+1 contratti
 * - NO deduplicazione tra lunedì/giovedì
 * - Include campi geografici nell'output
 */
serve(async (req) => {
  const startTime = Date.now();
  const timestamp = new Date().toISOString();
  const outputFile = `output_bisettimanale_${timestamp.split("T")[0]}.csv`;

  // Leggi parametri dal body
  const { isCron, skipEmail } = await parseRequestBody(req);

  let inputFileWeb = "";
  let inputFileApp = "";

  const log = {
    timestamp,
    status: "inizio",
    file_input: "",
    file_output: outputFile,
    id_validi: 0,
    righe_elaborate: 0,
    tipo: "bisettimanale",
  };

  try {
    console.log("🚀 INIZIO ELABORAZIONE BI-SETTIMANALE (WEB + APP)");
    console.log(`🔧 Config: Soglia >= ${N_MINIMO + 1} contratti (ultimi 7 giorni)`);
    if (skipEmail) {
      console.log("ℹ️ Modalità TEST: Email disabilitata (skip_email=true)");
    }
    console.log(`📡 Request type: ${isCron ? "CRON" : "MANUAL TEST"}`);

    // Cleanup storico estrazioni > 30gg (non bloccante)
    await cleanupFrodiEstrazioni(supabase);

    // ============================================
    // STEP 1: Ricerca file CSV per entrambi i canali
    // ============================================
    console.log(`\n[1/5] Ricerca file WEB e APP...`);
    inputFileWeb = await trovaCsvPerCanale(gcsBucket, gcsKeyJson, 'web') || "";
    inputFileApp = await trovaCsvPerCanale(gcsBucket, gcsKeyJson, 'app') || "";

    if (!inputFileWeb && !inputFileApp) {
      throw new Error("Nessun file CSV trovato per WEB o APP. Assicurati che i file inizino con 'input_7days_web_' o 'input_7days_app_'");
    }

    const inputFiles: string[] = [];
    if (inputFileWeb) inputFiles.push(inputFileWeb);
    if (inputFileApp) inputFiles.push(inputFileApp);
    log.file_input = inputFiles.join(" | ");

    console.log(`✓ File trovati: ${inputFiles.length}`);
    if (inputFileWeb) console.log(`  - WEB: ${inputFileWeb}`);
    if (inputFileApp) console.log(`  - APP: ${inputFileApp}`);

    // ============================================
    // STEP 2: Lettura file da GCS
    // ============================================
    console.log(`[2/5] Lettura file...`);
    let contenutoCsvWeb = "";
    let contenutoCsvApp = "";

    if (inputFileWeb) {
      contenutoCsvWeb = await leggiDaGCS(gcsBucket, inputFileWeb, gcsKeyJson);
    }
    if (inputFileApp) {
      contenutoCsvApp = await leggiDaGCS(gcsBucket, inputFileApp, gcsKeyJson);
    }

    // ============================================
    // STEP 3: Filtraggio (>= N_MINIMO+1 contratti, con campi geo) per ogni canale
    // ============================================
    console.log(`[3/5] Filtraggio (NO deduplicazione)...`);

    // Stats per canale
    let statsWeb = { idValidi: 0, righeElaborate: 0 };
    let statsApp = { idValidi: 0, righeElaborate: 0 };
    let combinedContent = "";
    let headerSet = false;

    // Elabora WEB
    if (contenutoCsvWeb) {
      console.log(`\n📊 Elaborazione WEB...`);
      const filteredWeb = filtraCSVBisettimanale(contenutoCsvWeb, N_MINIMO, 'web');
      statsWeb = filteredWeb.stats;

      if (filteredWeb.stats.righeElaborate > 0) {
        const webLines = filteredWeb.contenuto.split("\n");
        combinedContent = webLines.join("\n"); // Include header con colonna Canale
        headerSet = true;
      }

      try {
        await saveFrodiEstrazioni(
          supabase,
          filteredWeb.righeAll,
          'web',
          extractionDateFromFilename(inputFileWeb),
          inputFileWeb,
        );
      } catch (err) {
        console.warn("⚠️ saveFrodiEstrazioni web fallito:", (err as Error).message);
      }
    }

    // Elabora APP
    if (contenutoCsvApp) {
      console.log(`\n📊 Elaborazione APP...`);
      const filteredApp = filtraCSVBisettimanale(contenutoCsvApp, N_MINIMO, 'app');
      statsApp = filteredApp.stats;

      if (filteredApp.stats.righeElaborate > 0) {
        const appLines = filteredApp.contenuto.split("\n");
        if (headerSet) {
          // Skip header (prima riga) se già presente
          combinedContent += "\n" + appLines.slice(1).join("\n");
        } else {
          combinedContent = appLines.join("\n");
          headerSet = true;
        }
      }

      try {
        await saveFrodiEstrazioni(
          supabase,
          filteredApp.righeAll,
          'app',
          extractionDateFromFilename(inputFileApp),
          inputFileApp,
        );
      } catch (err) {
        console.warn("⚠️ saveFrodiEstrazioni app fallito:", (err as Error).message);
      }
    }

    // Stats combinate con dettaglio per canale
    const stats = {
      idValidi: statsWeb.idValidi + statsApp.idValidi,
      righeElaborate: statsWeb.righeElaborate + statsApp.righeElaborate,
      web: statsWeb,
      app: statsApp
    };
    const filteredResult = { contenuto: combinedContent, stats };

    if (emailRecipients.length === 0) {
      throw new Error("EMAIL_RECIPIENTS non configurato");
    }

    // ============================================
    // STEP 4: Estrazione date range dal filename
    // ============================================
    console.log(`[4/5] Estrazione date dal filename...`);
    // Usa il primo file disponibile per estrarre il date range
    const filePerDate = inputFileWeb || inputFileApp;
    const dateRange = extractDateRangeFromFilename(filePerDate);
    console.log(`✓ Date range: "${dateRange}"`);

    // ============================================
    // VERIFICA: Contratti validi?
    // ============================================
    if (stats.idValidi === 0) {
      console.log("✅ Nessun contratto fraudolento rilevato!");

      log.status = "completato";
      log.id_validi = 0;
      log.righe_elaborate = 0;

      if (!skipEmail) {
        await inviaEmailResend(
          emailRecipients,
          stats,
          "nessun_sospetto",
          "",
          resendApiKey,
          emailSender,
          dateRange,
          N_MINIMO
        );
        console.log("✓ Email inviata");
      } else {
        console.log("⚠️ Email skippata (modalità TEST)");
      }

      await salvaLogDB(supabase, log);

      const elapsed = Date.now() - startTime;
      console.log(`\n✅ COMPLETATO in ${elapsed}ms (NESSUN SOSPETTO)\n`);

      if (isCron) {
        return new Response(
          JSON.stringify({
            status: "success",
            id_validi: 0,
            message: "OK - Nessun sospetto",
          }),
          {
            headers: { "Content-Type": "application/json" },
            status: 200,
          }
        );
      } else {
        return new Response(
          JSON.stringify({
            status: "success",
            message: "Elaborazione completata - Nessun contratto fraudolento rilevato",
            stats,
            elapsed_ms: elapsed,
            date_range: dateRange,
            tipo: "bisettimanale",
          }),
          {
            headers: { "Content-Type": "application/json" },
            status: 200,
          }
        );
      }
    }

    // ============================================
    // STEP 5: Salvataggio file e invio email
    // ============================================
    console.log(`[5/5] Salvataggio file e invio email...`);

    const fileUrl = await salvaInSupabaseStorage(
      supabase,
      "frodi-output",
      outputFile,
      filteredResult.contenuto
    );

    log.status = "completato";
    log.id_validi = stats.idValidi;
    log.righe_elaborate = stats.righeElaborate;

    if (!skipEmail) {
      await inviaEmailResend(
        emailRecipients,
        stats,
        outputFile,
        fileUrl,
        resendApiKey,
        emailSender,
        dateRange,
        N_MINIMO
      );
      console.log("✓ Email inviata");
    } else {
      console.log("⚠️ Email skippata (modalità TEST)");
      console.log(`ℹ️ File disponibile: ${fileUrl}`);
    }

    await salvaLogDB(supabase, log);

    const elapsed = Date.now() - startTime;
    console.log(`\n✅ COMPLETATO in ${elapsed}ms\n`);

    // Response
    if (isCron) {
      return new Response(
        JSON.stringify({
          status: "success",
          id_validi: stats.idValidi,
          righe_elaborate: stats.righeElaborate,
          elapsed_ms: elapsed,
        }),
        {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }
      );
    } else {
      return new Response(
        JSON.stringify({
          status: "success",
          file_input_web: inputFileWeb || null,
          file_input_app: inputFileApp || null,
          file_output: outputFile,
          stats: {
            totale: {
              idValidi: stats.idValidi,
              righeElaborate: stats.righeElaborate
            },
            web: stats.web,
            app: stats.app
          },
          file_url: fileUrl,
          elapsed_ms: elapsed,
          date_range: dateRange,
          tipo: "bisettimanale",
        }),
        {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }
      );
    }
  } catch (error) {
    console.error("❌ ERRORE:", error);

    log.status = "errore";
    log.errore = (error as Error).message;
    await salvaLogDB(supabase, log);

    return new Response(
      JSON.stringify({
        status: "error",
        message: (error as Error).message,
        elapsed_ms: Date.now() - startTime,
      }),
      {
        headers: { "Content-Type": "application/json" },
        status: 500,
      }
    );
  }
});
