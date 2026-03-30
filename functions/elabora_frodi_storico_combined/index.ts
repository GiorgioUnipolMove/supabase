import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { zipSync, unzipSync } from "https://esm.sh/fflate@0.8.1";

// Import local modules
import { trovaFileStorico, scaricaFileBinario } from "./gcs.ts";
import { parseCSVLine } from "./csv.ts";
import { salvaInSupabaseStorage, salvaLogDB } from "./supabase.ts";
import { inviaEmailStoricoConLink } from "./email_storico.ts";
import { detectSource, findColumnIndexes, getSourceLabel, type DataSource } from "./csv-harmonizer.ts";

// --- Config ---
const sbUrl = Deno.env.get("SB_URL")!;
const sbServiceRoleKey = Deno.env.get("SB_SERVICE_ROLE_KEY")!;
const gcsBucket = Deno.env.get("GCS_BUCKET")!;
const gcsKeyJson = Deno.env.get("GCS_KEY_JSON")!;
const resendApiKey = Deno.env.get("RESEND_API_KEY")!;
const emailSender = Deno.env.get("EMAIL_SENDER")!;
const emailRecipients = Deno.env.get("EMAIL_RECIPIENTS")!.split(",").filter((e) => e.trim());
const supabase = createClient(sbUrl, sbServiceRoleKey);

const CHUNK_SIZE = 10000; // Process 10,000 rows per invocation (optimized for 2-sec CPU limit)
const BATCH_SIZE = 5000;  // Insert 5,000 rows per transaction within a chunk
const TEMP_TABLE_NAME = "storico_temp";
const FUNCTION_NAME = "elabora_frodi_storico_combined";
const OUTPUT_HEADER = "Device ID,Contratto,Countries,States,Cities,Canale";

// --- ChunkState type ---
interface ChunkState {
  phase: 'web' | 'app';
  webFile: string;         // web CSV filename in frodi-input storage
  appFile: string;         // app CSV filename in frodi-input storage
  inputFile: string;       // current file being processed
  totalRows: number;
  chunkNumber: number;
  headerLine: string;      // header of current file being processed
  webHeaderLine: string;   // web file header (saved for reference)
  appHeaderLine: string;   // app file header
  appTotalRows: number;    // app total rows (needed when transitioning)
  minContracts: number;
  maxContracts: number | null;
  source: 'web' | 'mobile_app';
}

// --- Main Handler ---
serve(async (req) => {
  const body = await req.json().catch(() => ({}));
  const {
    chunkState,
    skip_email,
    skip_import,
    min_contracts = 1,
    max_contracts = 2,
    webFile,
    appFile,
    minContracts: bodyMinContracts,
    maxContracts: bodyMaxContracts,
  } = body;

  // Resolve maxContracts: explicit null means no upper limit
  const maxContracts = max_contracts === undefined ? 2 : max_contracts;

  // If skip_import is true, run only the final aggregation using existing data in storico_temp
  if (skip_import) {
    console.log("⚡ MODALITÀ SKIP IMPORT: uso dati esistenti in storico_temp");

    const minC: number = bodyMinContracts ?? min_contracts ?? 1;
    const maxC: number | null = bodyMaxContracts !== undefined ? bodyMaxContracts : maxContracts;

    try {
      await runFinalAggregation(skip_email || false, undefined, minC, maxC);
      return new Response(
        JSON.stringify({ status: "success", message: "Aggregazione combined completata usando dati esistenti" }),
        { status: 200 }
      );
    } catch (error) {
      console.error("❌ ERRORE in skip_import mode:", error);
      return new Response(
        JSON.stringify({ status: "error", message: error.message }),
        { status: 500 }
      );
    }
  }

  // If chunkState is missing, this is the initial call to start the process.
  if (!chunkState) {
    return await handleInitialRequest(skip_email, min_contracts, maxContracts);
  }
  // Otherwise, this is a subsequent call to process a specific chunk.
  else {
    return await handleChunkProcessing(chunkState as ChunkState, skip_email);
  }
});

// ---------------------------------------------------------------------------
// handleInitialRequest
// ---------------------------------------------------------------------------

/**
 * Handles the very first request:
 * 1. Finds/prepares both web and app CSV files in storage
 * 2. Truncates the staging table
 * 3. Kicks off chunk 0 of the web phase
 */
async function handleInitialRequest(
  skipEmail: boolean,
  minContracts: number = 1,
  maxContracts: number | null = 2
) {
  console.log("🚀 INIZIO ELABORAZIONE STORICA COMBINED (Web + App)");
  const rangeLabel = maxContracts === null ? `${minContracts}+` : `${minContracts}-${maxContracts}`;
  console.log(`📊 Filtro: ${rangeLabel} contratti per dispositivo`);
  if (skipEmail) console.log("ℹ️ Modalità TEST: Email disabilitata");

  try {
    // Step 1: Find/prepare both files
    console.log("\n[1/3] Ricerca e preparazione file Web...");
    const webFile = await findOrPrepareInputFile('web');
    console.log(`✓ File Web pronto: ${webFile}`);

    console.log("\n[2/3] Ricerca e preparazione file App...");
    const appFile = await findOrPrepareInputFile('mobile_app');
    console.log(`✓ File App pronto: ${appFile}`);

    // Step 2: Get row counts and headers for both files
    console.log("\n[3/3] Lettura header e conteggio righe...");

    const { data: webCsvData, error: webDownloadError } = await supabase.storage
      .from("frodi-input")
      .download(webFile);
    if (webDownloadError || !webCsvData) {
      throw new Error(`Download Web fallito: ${webDownloadError?.message}`);
    }
    const webRows = (await webCsvData.text()).trim().split("\n");
    const webTotalRows = webRows.length - 1;
    const webHeaderLine = webRows[0];
    console.log(`✓ File Web: ${webTotalRows.toLocaleString()} righe, header OK`);

    if (webTotalRows <= 0) {
      return new Response(
        JSON.stringify({ message: "File CSV Web vuoto o non valido." }),
        { status: 400 }
      );
    }

    const { data: appCsvData, error: appDownloadError } = await supabase.storage
      .from("frodi-input")
      .download(appFile);
    if (appDownloadError || !appCsvData) {
      throw new Error(`Download App fallito: ${appDownloadError?.message}`);
    }
    const appRows = (await appCsvData.text()).trim().split("\n");
    const appTotalRows = appRows.length - 1;
    const appHeaderLine = appRows[0];
    console.log(`✓ File App: ${appTotalRows.toLocaleString()} righe, header OK`);

    if (appTotalRows <= 0) {
      return new Response(
        JSON.stringify({ message: "File CSV App vuoto o non valido." }),
        { status: 400 }
      );
    }

    // Step 3: Truncate staging tables ONCE at the start
    console.log("\n🧹 Pulizia tabelle staging...");
    const { error: truncateError } = await supabase.rpc('truncate_staging_tables');
    if (truncateError) {
      throw new Error(`Impossibile pulire le tabelle: ${truncateError.message}`);
    }
    console.log("✓ Tabelle staging pulite.");

    // Step 4: Kick off web phase chunk 0
    const firstChunkState: ChunkState = {
      phase: 'web',
      webFile,
      appFile,
      inputFile: webFile,
      totalRows: webTotalRows,
      chunkNumber: 0,
      headerLine: webHeaderLine,
      webHeaderLine,
      appHeaderLine,
      appTotalRows,
      minContracts,
      maxContracts,
      source: 'web',
    };

    console.log("Avvio fase WEB - chunk 1...");
    try {
      const { error } = await supabase.functions.invoke(FUNCTION_NAME, {
        body: { chunkState: firstChunkState, skip_email: skipEmail },
      });
      if (error) {
        throw new Error(`Errore durante l'invocazione della funzione: ${error.message}`);
      }
      console.log("✓ Fase WEB avviata in background.");
    } catch (e) {
      console.error(`❌ Fallimento critico nell'avvio del processo: ${e.message}`);
      await salvaLogDB(supabase, {
        timestamp: new Date().toISOString(),
        status: "errore",
        errore: `Fallimento nell'avvio del processo combined: ${e.message}`,
      });
      throw e;
    }

    return new Response(
      JSON.stringify({
        message: `Processo combined avviato in background. Web: ${webTotalRows.toLocaleString()} righe, App: ${appTotalRows.toLocaleString()} righe. Riceverai un'email al termine.`,
      }),
      { status: 202 }
    );
  } catch (error) {
    console.error("❌ ERRORE nell'avvio del processo combined:", error);
    return new Response(
      JSON.stringify({ status: "error", message: error.message }),
      { status: 500 }
    );
  }
}

// ---------------------------------------------------------------------------
// handleChunkProcessing
// ---------------------------------------------------------------------------

/**
 * Handles the processing of a single chunk of the current phase's CSV file.
 *
 * Flow:
 * - Process chunk rows → insert into storico_temp
 * - If NOT last chunk → invoke next chunk (same phase)
 * - If last chunk + phase='web' → invoke first chunk of app phase (NO truncate)
 * - If last chunk + phase='app' → invoke skip_import aggregation
 */
async function handleChunkProcessing(chunkState: ChunkState, skipEmail: boolean) {
  const {
    phase,
    webFile,
    appFile,
    inputFile,
    totalRows,
    chunkNumber,
    headerLine,
    webHeaderLine,
    appHeaderLine,
    appTotalRows,
    minContracts = 1,
    maxContracts = 2,
    source,
  } = chunkState;

  const startRowIndex = chunkNumber * CHUNK_SIZE + 1; // +1 to skip header
  const endRowIndex = Math.min((chunkNumber + 1) * CHUNK_SIZE, totalRows);

  console.log(
    `--- [${phase.toUpperCase()}] Chunk ${chunkNumber + 1}: righe ${startRowIndex.toLocaleString()} - ${endRowIndex.toLocaleString()} / ${totalRows.toLocaleString()} ---`
  );

  try {
    const { data: csvData, error: downloadError } = await supabase.storage
      .from("frodi-input")
      .download(inputFile);
    if (downloadError || !csvData) {
      throw new Error(`Download fallito per chunk ${chunkNumber}: ${downloadError?.message}`);
    }

    const allRows = (await csvData.text()).trim().split("\n");
    const chunkRows = allRows.slice(startRowIndex, endRowIndex + 1);

    const header = parseCSVLine(headerLine);
    const { idxMarketingId, idxContratto, idxCountries, idxStates, idxCities } =
      findColumnIndexes(header, source);

    for (let i = 0; i < chunkRows.length; i += BATCH_SIZE) {
      const batchRows = chunkRows.slice(i, Math.min(i + BATCH_SIZE, chunkRows.length));
      const batchToInsert = batchRows
        .filter((line) => line.trim())
        .map((line) => {
          const row = parseCSVLine(line);
          return {
            marketing_id: row[idxMarketingId] || "",
            contratto: (row[idxContratto] || "").toUpperCase(),
            geo_countries: idxCountries >= 0 ? row[idxCountries] : "",
            geo_states: idxStates >= 0 ? row[idxStates] : "",
            geo_cities: idxCities >= 0 ? row[idxCities] : "",
            raw_line: line,
            source: source,
          };
        });

      if (batchToInsert.length > 0) {
        const { error: insertError } = await supabase.from(TEMP_TABLE_NAME).insert(batchToInsert);
        if (insertError) {
          throw new Error(`Errore DB nel chunk ${chunkNumber} (${phase}): ${insertError.message}`);
        }
      }
    }

    console.log(`✓ [${phase.toUpperCase()}] Chunk ${chunkNumber + 1} importato.`);

    const isLastChunk = endRowIndex >= totalRows;

    if (!isLastChunk) {
      // More chunks in the same phase
      const nextChunkState: ChunkState = { ...chunkState, chunkNumber: chunkNumber + 1 };
      console.log(`Avvio chunk ${chunkNumber + 2} (${phase})...`);
      try {
        const { error } = await supabase.functions.invoke(FUNCTION_NAME, {
          body: { chunkState: nextChunkState, skip_email: skipEmail },
        });
        if (error) {
          throw new Error(`Errore invocazione chunk ${chunkNumber + 2}: ${error.message}`);
        }
        console.log(`✓ Chunk ${chunkNumber + 2} avviato.`);
      } catch (e) {
        console.error(`❌ Fallimento critico nella catena chunk: ${e.message}`);
        await salvaLogDB(supabase, {
          timestamp: new Date().toISOString(),
          status: "errore",
          errore: `Fallimento catena chunk ${phase}: ${e.message}`,
        });
        throw e;
      }
    } else if (phase === 'web') {
      // Last web chunk → transition to app phase (NO truncate)
      console.log(`\n✅ Fase WEB completata. Transizione alla fase APP...`);
      console.log(`   App file: ${appFile}, righe: ${appTotalRows.toLocaleString()}`);

      const appChunkState: ChunkState = {
        phase: 'app',
        webFile,
        appFile,
        inputFile: appFile,
        totalRows: appTotalRows,
        chunkNumber: 0,
        headerLine: appHeaderLine,
        webHeaderLine,
        appHeaderLine,
        appTotalRows,
        minContracts,
        maxContracts,
        source: 'mobile_app',
      };

      console.log("Avvio fase APP - chunk 1...");
      try {
        const { error } = await supabase.functions.invoke(FUNCTION_NAME, {
          body: { chunkState: appChunkState, skip_email: skipEmail },
        });
        if (error) {
          throw new Error(`Errore avvio fase APP: ${error.message}`);
        }
        console.log("✓ Fase APP avviata.");
      } catch (e) {
        console.error(`❌ Fallimento critico nell'avvio della fase APP: ${e.message}`);
        await salvaLogDB(supabase, {
          timestamp: new Date().toISOString(),
          status: "errore",
          errore: `Fallimento avvio fase APP: ${e.message}`,
        });
        throw e;
      }
    } else {
      // Last app chunk → invoke final aggregation
      console.log("\n✅ Fase APP completata. Avvio aggregazione finale combined...");
      const { error: aggError } = await supabase.functions.invoke(FUNCTION_NAME, {
        body: {
          skip_import: true,
          skip_email: skipEmail,
          minContracts,
          maxContracts,
        },
      });
      if (aggError) {
        console.error(`❌ Errore durante l'invocazione aggregazione finale: ${aggError.message}`);
      } else {
        console.log("✓ Aggregazione finale combined avviata in background.");
      }
    }

    return new Response(
      JSON.stringify({
        status: "success",
        message: `[${phase.toUpperCase()}] Chunk ${chunkNumber + 1} processato.${isLastChunk && phase === 'app' ? ' Aggregazione finale avviata.' : ''}`,
      }),
      { status: 200 }
    );
  } catch (error) {
    console.error(`❌ ERRORE nel chunk ${chunkNumber + 1} (${phase}):`, error);
    await salvaLogDB(supabase, {
      timestamp: new Date().toISOString(),
      status: "errore",
      errore: `Chunk ${chunkNumber + 1} (${phase}): ${error.message}`,
    });
    return new Response(
      JSON.stringify({ status: "error", message: error.message }),
      { status: 500 }
    );
  }
}

// ---------------------------------------------------------------------------
// runFinalAggregation
// ---------------------------------------------------------------------------

/**
 * Runs the final combined aggregation after all web + app chunks have been imported.
 * Calls crea_output_storico_filtrato with source_filter: null to aggregate ALL sources,
 * then generates CSV with normalized columns and a "Canale" column (Web/App).
 */
async function runFinalAggregation(
  skipEmail: boolean,
  inputFileHint?: string,
  minContracts: number = 1,
  maxContracts: number | null = 2
) {
  const startTime = Date.now();
  console.log("--- Aggregazione Finale Combined ---");
  const rangeLabel = maxContracts === null ? `${minContracts}+` : `${minContracts}-${maxContracts}`;
  console.log(`[DEBUG] Filtro contratti: ${rangeLabel}`);
  console.log(`[DEBUG] Source filter: null (tutti i canali)`);

  try {
    // Step 1: Call DB function to populate filtered results — source_filter: null for all sources
    console.log(`\n[1/3] Popolamento tabella output filtrata (tutti i canali)...`);
    const rpc1StartTime = Date.now();

    const { data: rpcData, error: rpcError } = await supabase.rpc(
      'crea_output_storico_filtrato',
      {
        min_contracts: minContracts,
        max_contracts: maxContracts,
        source_filter: null,
      }
    );

    const rpc1Duration = Date.now() - rpc1StartTime;
    console.log(`[DEBUG] RPC duration: ${rpc1Duration}ms`);

    if (rpcError) {
      throw new Error(`Errore RPC 'crea_output_storico_filtrato': ${rpcError.message}`);
    }
    console.log(`✓ Tabella 'storico_output_temp' popolata in ${rpc1Duration}ms`);

    // Step 2: Count unique devices
    console.log(`\n[2/3] Conteggio device unici...`);
    const rpc2StartTime = Date.now();

    const { data: countData, error: countError } = await supabase.rpc('conta_device_unici_output');
    const rpc2Duration = Date.now() - rpc2StartTime;

    if (countError) {
      throw new Error(`Errore RPC 'conta_device_unici_output': ${countError.message}`);
    }

    const uniqueDeviceCount = countData[0].count;
    console.log(`✓ ${uniqueDeviceCount.toLocaleString()} device unici in ${rpc2Duration}ms`);

    // Step 3: Generate combined CSV with normalized columns + Canale
    console.log(`\n[3/3] Generazione CSV combined (con colonna Canale)...`);
    const csvStartTime = Date.now();

    const contractRange = maxContracts === null ? `${minContracts}plus` : `${minContracts}-${maxContracts}`;
    const outputFile = `output_storico_combined_${contractRange}-contratti_${new Date().toISOString().split("T")[0]}.csv`;

    // Start CSV with fixed normalized header
    const chunks: Uint8Array[] = [new TextEncoder().encode(OUTPUT_HEADER + "\n")];

    let offset = 0;
    const FETCH_BATCH = 1000; // Supabase API batch size
    let outputRows = 0;
    let batchCount = 0;

    while (true) {
      const batchStartTime = Date.now();
      const { data: batchData, error: fetchError } = await supabase
        .from('storico_output_temp')
        .select('marketing_id, contratto, geo_countries, geo_states, geo_cities, source')
        .order('id')
        .range(offset, offset + FETCH_BATCH - 1);

      const batchDuration = Date.now() - batchStartTime;

      if (fetchError) {
        throw new Error(`Errore fetch da 'storico_output_temp': ${fetchError.message}`);
      }

      if (!batchData || batchData.length === 0) {
        console.log(`[DEBUG] No more data at offset ${offset}. Total batches: ${batchCount}`);
        break;
      }

      // Build CSV lines with normalized columns + Canale
      const csvLines = batchData
        .map((row: any) => {
          const canale = row.source === 'mobile_app' ? 'App' : 'Web';
          // Escape fields that may contain commas
          const escape = (v: string) => {
            if (!v) return '';
            if (v.includes(',') || v.includes('"') || v.includes('\n')) {
              return `"${v.replace(/"/g, '""')}"`;
            }
            return v;
          };
          return [
            escape(row.marketing_id || ''),
            escape(row.contratto || ''),
            escape(row.geo_countries || ''),
            escape(row.geo_states || ''),
            escape(row.geo_cities || ''),
            canale,
          ].join(',') + '\n';
        })
        .join('');

      chunks.push(new TextEncoder().encode(csvLines));
      outputRows += batchData.length;
      batchCount++;

      // Log progress every 10 batches (10k rows)
      if (batchCount % 10 === 0) {
        console.log(
          `[DEBUG] ${outputRows.toLocaleString()} righe in ${batchCount} batch. Last batch: ${batchDuration}ms`
        );
      }

      offset += batchData.length;

      if (batchData.length < FETCH_BATCH) {
        console.log(
          `[DEBUG] Ultimo batch (${batchCount}): ${batchData.length} righe in ${batchDuration}ms`
        );
        break;
      }
    }

    const csvDuration = Date.now() - csvStartTime;
    console.log(
      `[DEBUG] CSV generato in ${csvDuration}ms. Batch: ${batchCount}, Righe: ${outputRows.toLocaleString()}`
    );

    const stats = {
      idValidi: uniqueDeviceCount,
      righeElaborate: outputRows,
    };

    console.log(`✓ ${outputRows.toLocaleString()} righe nel CSV combined output`);

    const csvBlob = new Blob(chunks);
    const csvSizeMB = (csvBlob.size / 1024 / 1024).toFixed(2);
    console.log(`✓ CSV generato: ${csvSizeMB} MB`);

    // Compress if > 5 MB
    const shouldCompress = csvBlob.size > 5 * 1024 * 1024;
    let finalBlob: Blob;
    let finalFileName: string;
    let finalSizeMB: string;

    if (shouldCompress) {
      console.log(`🗜️ Compressione in ZIP (file > 5 MB)...`);
      const csvBuffer = await csvBlob.arrayBuffer();
      const csvFileNameInsideZip = outputFile.replace('.csv', '') + '.csv';
      const zipped = zipSync(
        { [csvFileNameInsideZip]: new Uint8Array(csvBuffer) },
        { level: 6 }
      );
      const zipBlob = new Blob([zipped]);
      finalBlob = zipBlob;
      finalFileName = outputFile.replace('.csv', '.zip');
      finalSizeMB = (zipBlob.size / 1024 / 1024).toFixed(2);
      console.log(
        `✓ ZIP creato: ${finalSizeMB} MB (riduzione: ${((1 - zipBlob.size / csvBlob.size) * 100).toFixed(1)}%)`
      );
    } else {
      console.log(`✓ File piccolo (< 5 MB), CSV diretto senza compressione`);
      finalBlob = csvBlob;
      finalFileName = outputFile;
      finalSizeMB = csvSizeMB;
    }

    // Extract period from input filename hint or storage
    let periodo = "Dati Storici Combined";
    if (inputFileHint) {
      const dateMatch = inputFileHint.match(/(\d{8})-(\d{8})/);
      if (dateMatch) {
        const startDate = new Date(
          dateMatch[1].replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3')
        );
        const endDate = new Date(
          dateMatch[2].replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3')
        );
        periodo = `${startDate.toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric' })} - ${endDate.toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric' })}`;
      }
    } else {
      // Try to infer period from storage files
      const { data: files } = await supabase.storage
        .from("frodi-input")
        .list("", { sortBy: { column: "created_at", order: "desc" } });
      const webCsvFile = files?.find(
        (f) =>
          f.name.toLowerCase().includes("storico") &&
          f.name.toLowerCase().endsWith(".csv") &&
          !f.name.toLowerCase().includes("app")
      );
      if (webCsvFile) {
        const dateMatch = webCsvFile.name.match(/(\d{8})-(\d{8})/);
        if (dateMatch) {
          const startDate = new Date(
            dateMatch[1].replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3')
          );
          const endDate = new Date(
            dateMatch[2].replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3')
          );
          periodo = `${startDate.toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric' })} - ${endDate.toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric' })}`;
        }
      }
    }

    const sourceLabel = "Web + App";

    if (stats.idValidi === 0) {
      console.log("✅ Nessun device trovato. Invio notifica.");
      if (!skipEmail) {
        await inviaEmailStoricoConLink(
          emailRecipients,
          stats,
          "nessun_device",
          "",
          "0",
          resendApiKey,
          emailSender,
          periodo,
          sourceLabel,
          undefined,
          contractRange
        );
      }
    } else {
      const fileUrl = await salvaInSupabaseStorage(
        supabase,
        "frodi-output",
        finalFileName,
        finalBlob
      );
      console.log(`✓ File salvato: ${fileUrl}`);

      if (!skipEmail) {
        const fileContent =
          finalSizeMB && parseFloat(finalSizeMB) < 10
            ? new Uint8Array(await finalBlob.arrayBuffer())
            : undefined;

        await inviaEmailStoricoConLink(
          emailRecipients,
          stats,
          finalFileName,
          fileUrl,
          finalSizeMB,
          resendApiKey,
          emailSender,
          periodo,
          sourceLabel,
          fileContent,
          contractRange
        );
        console.log("✓ Email inviata con successo.");
      }
    }

    await salvaLogDB(supabase, {
      timestamp: new Date().toISOString(),
      status: "completato",
      file_input: inputFileHint || "combined_web+app",
      file_output: finalFileName,
      id_validi: stats.idValidi,
      righe_elaborate: stats.righeElaborate,
    });

    const elapsed = Date.now() - startTime;
    console.log(`\n✅ COMBINED COMPLETATO in ${elapsed}ms\n`);
  } catch (error) {
    console.error("❌ ERRORE nell'aggregazione finale combined:", error);
    await salvaLogDB(supabase, {
      timestamp: new Date().toISOString(),
      status: "errore",
      file_input: inputFileHint || "combined_web+app",
      file_output: "nessuno",
      id_validi: 0,
      righe_elaborate: 0,
      errore: `Aggregazione finale combined: ${error.message}`,
    });
    throw error;
  }
}

// ---------------------------------------------------------------------------
// findOrPrepareInputFile
// ---------------------------------------------------------------------------

/**
 * Finds the latest "storico" CSV in storage for the given source,
 * or prepares it from GCS (download ZIP, extract CSV, upload) if not found.
 *
 * @param source - 'web' or 'mobile_app'
 * @returns Filename of the CSV in frodi-input storage
 */
async function findOrPrepareInputFile(source: 'web' | 'mobile_app'): Promise<string> {
  console.log(`\n[findOrPrepareInputFile] Ricerca CSV su Supabase Storage (source: ${source})...`);

  const { data: files, error: listError } = await supabase.storage
    .from("frodi-input")
    .list("", { sortBy: { column: "created_at", order: "desc" } });

  if (listError) throw new Error(`Errore lettura Storage: ${listError.message}`);

  // Helper: does filename match source?
  const matchesSource = (filename: string): boolean => {
    const hasApp =
      filename.toLowerCase().includes('app') ||
      filename.toLowerCase().includes('_app_');
    return source === 'mobile_app' ? hasApp : !hasApp;
  };

  const csvFile = files?.find(
    (f) =>
      f.name.toLowerCase().includes("storico") &&
      f.name.toLowerCase().endsWith(".csv") &&
      matchesSource(f.name)
  );

  if (csvFile) {
    console.log(`✓ CSV trovato in storage: ${csvFile.name}`);
    return csvFile.name;
  }

  console.log(`⚠️ CSV non trovato in storage per source '${source}', preparo da GCS...`);

  const gcsFile = await trovaFileStorico(gcsBucket, gcsKeyJson, source);

  if (gcsFile.tipo === 'csv') {
    // It's a plain CSV on GCS: download and upload directly
    console.log(`✓ CSV STORICO trovato su GCS: ${gcsFile.file}`);
    const csvData = await scaricaFileBinario(gcsBucket, gcsFile.file, gcsKeyJson);
    const csvFileName = gcsFile.file.includes('/') ? gcsFile.file.split('/').pop()! : gcsFile.file;
    const storedFileName = `storico_${csvFileName}`;
    const { error: uploadError } = await supabase.storage
      .from("frodi-input")
      .upload(storedFileName, csvData, { contentType: "text/csv", upsert: true });
    if (uploadError) throw new Error(`Errore upload CSV da GCS: ${uploadError.message}`);
    console.log(`✓ CSV salvato su Supabase Storage: ${storedFileName}`);
    return storedFileName;
  }

  // It's a ZIP: download, extract, upload CSV
  console.log(`✓ ZIP STORICO trovato su GCS: ${gcsFile.file}`);
  const zipData = await scaricaFileBinario(gcsBucket, gcsFile.file, gcsKeyJson);
  console.log(`✓ ZIP scaricato: ${(zipData.length / 1024 / 1024).toFixed(2)} MB`);

  const unzipped = unzipSync(zipData);
  let csvFileName: string | null = null;
  let csvContent: Uint8Array | null = null;

  for (const [fileName, fileData] of Object.entries(unzipped)) {
    if (fileName.toLowerCase().endsWith(".csv")) {
      csvFileName = fileName;
      csvContent = fileData as Uint8Array;
      break;
    }
  }

  if (!csvContent || !csvFileName) throw new Error("Nessun CSV trovato nello ZIP");
  console.log(`✓ CSV estratto dallo ZIP: ${csvFileName}`);

  const storedFileName = `storico_${csvFileName}`;
  const { error: uploadError } = await supabase.storage
    .from("frodi-input")
    .upload(storedFileName, csvContent, { contentType: "text/csv", upsert: true });
  if (uploadError) throw new Error(`Errore upload CSV estratto: ${uploadError.message}`);

  console.log(`✓ CSV salvato su Supabase Storage: ${storedFileName}`);
  return storedFileName;
}
