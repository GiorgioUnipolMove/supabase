import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// Import moduli
import { trovaCsvPiuRecente, leggiDaGCS } from "./gcs.ts";
import { filtraCSVBisettimanale } from "./csv.ts";
import { salvaInSupabaseStorage, salvaLogDB } from "./supabase.ts";
import { inviaEmailResend, extractDateRangeFromFilename } from "./email.ts";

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

// Soglia fissa: >= 3 contratti (quindi nMinimo = 2)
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
 * - Soglia >= 3 contratti
 * - NO deduplicazione tra lunedì/giovedì
 * - Include campi geografici nell'output
 */
serve(async (req) => {
  const startTime = Date.now();
  const timestamp = new Date().toISOString();
  const outputFile = `output_bisettimanale_${timestamp.split("T")[0]}.csv`;

  // Leggi parametri dal body
  const { isCron, skipEmail } = await parseRequestBody(req);

  let inputFile = "";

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
    console.log("🚀 INIZIO ELABORAZIONE BI-SETTIMANALE");
    console.log(`🔧 Config: Soglia >= ${N_MINIMO + 1} contratti (ultimi 7 giorni)`);
    if (skipEmail) {
      console.log("ℹ️ Modalità TEST: Email disabilitata (skip_email=true)");
    }
    console.log(`📡 Request type: ${isCron ? "CRON" : "MANUAL TEST"}`);

    // ============================================
    // STEP 1: Ricerca file CSV più recente
    // ============================================
    console.log(`\n[1/5] Ricerca file...`);
    inputFile = await trovaCsvPiuRecente(gcsBucket, gcsKeyJson);
    log.file_input = inputFile;

    // ============================================
    // STEP 2: Lettura file da GCS
    // ============================================
    console.log(`[2/5] Lettura file...`);
    const contenutoCsv = await leggiDaGCS(gcsBucket, inputFile, gcsKeyJson);

    // ============================================
    // STEP 3: Filtraggio (>= 3 contratti, con campi geo)
    // ============================================
    console.log(`[3/5] Filtraggio (NO deduplicazione)...`);
    const filteredResult = filtraCSVBisettimanale(contenutoCsv, N_MINIMO);
    const stats = filteredResult.stats;

    if (emailRecipients.length === 0) {
      throw new Error("EMAIL_RECIPIENTS non configurato");
    }

    // ============================================
    // STEP 4: Estrazione date range dal filename
    // ============================================
    console.log(`[4/5] Estrazione date dal filename...`);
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

      if (!skipEmail) {
        await inviaEmailResend(
          emailRecipients,
          stats,
          "nessun_sospetto",
          "",
          resendApiKey,
          emailSender,
          dateRange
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
        dateRange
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
          file_input: inputFile,
          file_output: outputFile,
          stats,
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
