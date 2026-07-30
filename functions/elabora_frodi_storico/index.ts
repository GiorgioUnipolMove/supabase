import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { unzipSync, zipSync, strToU8 } from "https://esm.sh/fflate@0.8.1";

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
const emailRecipients = Deno.env.get("EMAIL_RECIPIENTS")!.split(",").map((e) => e.trim()).filter((e) => e);
const supabase = createClient(sbUrl, sbServiceRoleKey);

const CHUNK_SIZE = 10000; // Process 10,000 rows per invocation (optimized for 2-sec CPU limit)
const BATCH_SIZE = 5000; // Insert 5,000 rows per transaction within a chunk
const TEMP_TABLE_NAME = "storico_temp";
const FUNCTION_NAME = "elabora_frodi_storico";

// --- Main Handler ---
serve(async (req) => {
  const body = await req.json().catch(() => ({}));
  const { chunkState, skip_email, skip_import, send_email_only, min_contracts = 1, max_contracts, source } = body;
  // If max_contracts is not provided, default to 2 for backward compatibility
  const maxContracts = max_contracts === undefined ? 2 : max_contracts;

  // If send_email_only is true, just send email with the most recent output file
  if (send_email_only) {
    console.log("📧 MODALITÀ SEND EMAIL ONLY: invio email con file esistente");
    if (source) {
      const sourceLabel = source === 'mobile_app' ? 'Mobile App' : 'Web';
      console.log(`🎯 Filtro per source: ${sourceLabel}`);
    }

    const { data: outputFiles } = await supabase.storage.from("frodi-output").list("", { sortBy: { column: "created_at", order: "desc" } });

    // Filter by source if specified
    const matchesSource = (filename: string): boolean => {
      if (!source) return true; // No filter
      const sourcePrefix = source === 'mobile_app' ? '_app_' : '_web_';
      return filename.toLowerCase().includes(sourcePrefix);
    };

    const latestOutput = outputFiles?.find(f =>
      f.name.toLowerCase().includes("storico") &&
      (f.name.toLowerCase().endsWith(".zip") || f.name.toLowerCase().endsWith(".csv")) &&
      matchesSource(f.name)
    );

    if (!latestOutput) {
      const sourceMsg = source ? ` per source '${source}'` : '';
      return new Response(JSON.stringify({ error: `Nessun file output STORICO trovato in storage${sourceMsg}` }), { status: 400 });
    }

    console.log(`✓ File selezionato: ${latestOutput.name}`);

    // Create signed URL that expires in 7 days (604800 seconds)
    const { data: signedUrlData, error: signedUrlError } = await supabase.storage
      .from("frodi-output")
      .createSignedUrl(latestOutput.name, 604800);

    if (signedUrlError || !signedUrlData) {
      console.error("❌ Errore creazione signed URL:", signedUrlError);
      return new Response(JSON.stringify({ error: "Impossibile generare link download" }), { status: 500 });
    }

    const fileUrl = signedUrlData.signedUrl;
    const fileSizeMB = ((latestOutput.metadata?.size || 0) / 1024 / 1024).toFixed(2);

    // Download file content for potential attachment (if < 10 MB)
    let fileContent: Uint8Array | undefined;
    const fileSizeNum = parseFloat(fileSizeMB);
    if (fileSizeNum < 10) {
      console.log(`📎 File < 10 MB, preparazione allegato email...`);
      const { data: fileData, error: downloadError } = await supabase.storage
        .from("frodi-output")
        .download(latestOutput.name);

      if (!downloadError && fileData) {
        fileContent = new Uint8Array(await fileData.arrayBuffer());
        console.log(`✓ Contenuto file caricato per allegato (${fileSizeMB} MB)`);
      } else {
        console.log(`⚠️ Impossibile scaricare file per allegato, uso link: ${downloadError?.message}`);
      }
    } else {
      console.log(`📥 File >= 10 MB, invio link download invece di allegato`);
    }

    // Get stats from latest log
    const { data: logs, error: logsError } = await supabase
      .from("elaborazioni_frodi")
      .select("*")
      .order("timestamp", { ascending: false })
      .limit(1);

    if (logsError) {
      console.error("❌ Errore lettura log:", logsError);
      return new Response(JSON.stringify({
        error: "Impossibile leggere i log delle elaborazioni",
        details: logsError.message
      }), { status: 500 });
    }

    if (!logs || logs.length === 0) {
      console.error("❌ Nessun log trovato nel database");
      return new Response(JSON.stringify({
        error: "Nessuna elaborazione trovata. Esegui prima un'elaborazione completa."
      }), { status: 404 });
    }

    console.log(`[DEBUG] Latest log entry:`, logs[0]);

    const stats = {
      idValidi: logs[0].id_validi,
      righeElaborate: logs[0].righe_elaborate,
    };

    if (stats.idValidi === undefined || stats.righeElaborate === undefined) {
      console.error("❌ Log entry malformato:", logs[0]);
      return new Response(JSON.stringify({
        error: "Dati log incompleti"
      }), { status: 500 });
    }

    // Extract period from input filename (e.g., "storico_input_STORICO_20240101-20251209.csv")
    let periodo = "Dati Storici";
    const inputFileName = logs[0].file_input;
    if (inputFileName) {
      const dateMatch = inputFileName.match(/(\d{8})-(\d{8})/);
      if (dateMatch) {
        const startDate = new Date(dateMatch[1].replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3'));
        const endDate = new Date(dateMatch[2].replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3'));
        periodo = `${startDate.toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric' })} - ${endDate.toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric' })}`;
      }
    }
    console.log(`[DEBUG] Periodo estratto: ${periodo}`);

    if (skip_email) {
      // Dry run mode - show what email would contain without sending
      console.log("🧪 MODALITÀ TEST: Email NON inviata");
      console.log("📧 Contenuto email che sarebbe stata inviata:");
      console.log(`   A: ${emailRecipients.join(', ')}`);
      console.log(`   File: ${latestOutput.name}`);
      console.log(`   Link: ${fileUrl}`);
      console.log(`   Device: ${stats.idValidi.toLocaleString()}`);
      console.log(`   Righe: ${stats.righeElaborate.toLocaleString()}`);
      console.log(`   Dimensione: ${fileSizeMB} MB`);
      console.log(`   Periodo: ${periodo}`);
      return new Response(JSON.stringify({
        status: "success",
        message: "Test completato (email NON inviata)",
        preview: {
          recipients: emailRecipients,
          file: latestOutput.name,
          downloadUrl: fileUrl,
          stats: stats,
          size: fileSizeMB,
          period: periodo
        }
      }), { status: 200 });
    }

    // Determine source label from filename
    const detectedSource = detectSource(latestOutput.name);
    const sourceLabel = getSourceLabel(detectedSource);

    await inviaEmailStoricoConLink(emailRecipients, stats, latestOutput.name, fileUrl, fileSizeMB, resendApiKey, emailSender, periodo, sourceLabel, fileContent);
    console.log("✅ Email inviata con successo");

    return new Response(JSON.stringify({ status: "success", message: "Email inviata", file: latestOutput.name }), { status: 200 });
  }

  // If skip_import is true, run only the final aggregation using existing data in storico_temp
  if (skip_import) {
    console.log("⚡ MODALITÀ SKIP IMPORT: uso dati esistenti in storico_temp");

    try {
      // Get header from the most recent CSV in storage
      const { data: files } = await supabase.storage.from("frodi-input").list("", { sortBy: { column: "created_at", order: "desc" } });
      const csvFile = files?.find(f => f.name.toLowerCase().includes("storico") && f.name.toLowerCase().endsWith(".csv"));
      if (!csvFile) {
        return new Response(JSON.stringify({ error: "Nessun CSV storico trovato in storage" }), { status: 400 });
      }

      const { data: csvData } = await supabase.storage.from("frodi-input").download(csvFile.name);
      const headerLine = (await csvData!.text()).split("\n")[0];

      // Detect source from filename or use provided source
      const detectedSource = body.source || detectSource(csvFile.name);

      await runFinalAggregation(headerLine, skip_email || false, csvFile.name, min_contracts, maxContracts, detectedSource);
      return new Response(JSON.stringify({ status: "success", message: "Aggregazione completata usando dati esistenti" }), { status: 200 });
    } catch (error) {
      console.error("❌ ERRORE in skip_import mode:", error);
      return new Response(JSON.stringify({ status: "error", message: error.message }), { status: 500 });
    }
  }

  // If chunkState is missing, this is the initial call to start the process.
  if (!chunkState) {
    return await handleInitialRequest(skip_email, min_contracts, maxContracts, source);
  }
  // Otherwise, this is a subsequent call to process a specific chunk.
  else {
    return await handleChunkProcessing(chunkState, skip_email);
  }
});

/**
 * Streams and processes the entire CSV file in one pass (memory-efficient)
 */
async function handleStreamingImport(skipEmail: boolean, minContracts: number = 1, maxContracts: number | null = 2, requestedSource?: 'web' | 'mobile_app') {
  console.log("🚀 INIZIO ELABORAZIONE STORICA (MODALITÀ STREAMING)");
  const rangeLabel = maxContracts === null ? `${minContracts}+` : `${minContracts}-${maxContracts}`;
  console.log(`📊 Filtro: ${rangeLabel} contratti per dispositivo`);
  if (skipEmail) console.log("ℹ️ Modalità TEST: Email disabilitata");
  if (requestedSource) console.log(`🎯 Source richiesta: ${requestedSource}`);

  try {
    const inputFile = await findOrPrepareInputFile(requestedSource);
    console.log(`✓ File di input pronto: ${inputFile}`);

    // Detect source from filename (or use requested source)
    const source = requestedSource || detectSource(inputFile);
    const sourceLabel = getSourceLabel(source);
    console.log(`📱 Sorgente dati: ${sourceLabel}`);

    // Clean staging tables
    console.log(`🧹 Pulizia tabelle staging...`);
    const { error: truncateError } = await supabase.rpc('truncate_staging_tables');
    if (truncateError) {
      console.error(`❌ Errore durante la pulizia: ${truncateError.message}`);
      throw new Error(`Impossibile pulire le tabelle: ${truncateError.message}`);
    }
    console.log(`✓ Tabelle staging pulite.`);

    // Download CSV for streaming
    const { data: csvData, error: downloadError } = await supabase.storage.from("frodi-input").download(inputFile);
    if (downloadError || !csvData) throw new Error(`Download fallito: ${downloadError?.message}`);

    console.log(`📥 Streaming CSV file...`);
    const textDecoder = new TextDecoder();
    const reader = csvData.stream().getReader();

    let buffer = "";
    let headerLine = "";
    let rowCount = 0;
    let batch: any[] = [];
    const BATCH_SIZE = 5000; // Insert 5000 rows at a time
    let isFirstChunk = true;
    let columnIndexes: any;

    while (true) {
      const { done, value } = await reader.read();

      if (value) {
        buffer += textDecoder.decode(value, { stream: !done });
      }

      // Process complete lines in buffer
      const lines = buffer.split("\n");

      // Keep last incomplete line in buffer
      buffer = done ? "" : lines.pop() || "";

      for (const line of lines) {
        if (!line.trim()) continue;

        // First line is header
        if (isFirstChunk) {
          headerLine = line;
          const header = parseCSVLine(headerLine);
          columnIndexes = findColumnIndexes(header, source);
          console.log(`✓ Header parsed, starting data import...`);
          isFirstChunk = false;
          continue;
        }

        // Parse and add to batch
        const row = parseCSVLine(line);
        batch.push({
          marketing_id: row[columnIndexes.idxMarketingId] || "",
          contratto: (row[columnIndexes.idxContratto] || "").toUpperCase(),
          geo_countries: columnIndexes.idxCountries >= 0 ? row[columnIndexes.idxCountries] : "",
          geo_states: columnIndexes.idxStates >= 0 ? row[columnIndexes.idxStates] : "",
          geo_cities: columnIndexes.idxCities >= 0 ? row[columnIndexes.idxCities] : "",
          raw_line: line,
          source: source,
        });

        rowCount++;

        // Insert batch when full
        if (batch.length >= BATCH_SIZE) {
          const { error: insertError } = await supabase.from(TEMP_TABLE_NAME).insert(batch);
          if (insertError) throw new Error(`Errore inserimento batch: ${insertError.message}`);
          console.log(`✓ Importate ${rowCount.toLocaleString()} righe...`);
          batch = [];
        }
      }

      if (done) break;
    }

    // Insert remaining rows
    if (batch.length > 0) {
      const { error: insertError } = await supabase.from(TEMP_TABLE_NAME).insert(batch);
      if (insertError) throw new Error(`Errore inserimento batch finale: ${insertError.message}`);
    }

    console.log(`✅ Import completato: ${rowCount.toLocaleString()} righe totali`);

    // Run aggregation
    await runFinalAggregation(headerLine, skipEmail, inputFile, minContracts, maxContracts, source);

    return new Response(
      JSON.stringify({
        status: "success",
        message: `Elaborazione completata: ${rowCount.toLocaleString()} righe importate`
      }),
      { status: 200 }
    );

  } catch (error) {
    console.error("❌ ERRORE nell'elaborazione:", error);
    await salvaLogDB(supabase, {
      timestamp: new Date().toISOString(),
      status: "errore",
      file_input: "unknown",
      file_output: "nessuno",
      id_validi: 0,
      righe_elaborate: 0,
      errore: error.message
    });
    return new Response(JSON.stringify({ status: "error", message: error.message }), { status: 500 });
  }
}

/**
 * Handles the very first request. It finds the file, cleans the DB,
 * gets the total row count, and kicks off the first chunk processor.
 * [DEPRECATED - Using streaming import instead]
 */
async function handleInitialRequest(skipEmail: boolean, minContracts: number = 1, maxContracts: number | null = 2, requestedSource?: 'web' | 'mobile_app') {
  console.log("🚀 INIZIO ELABORAZIONE STORICA (MODALITÀ ASINCRONA)");
  const rangeLabel = maxContracts === null ? `${minContracts}+` : `${minContracts}-${maxContracts}`;
  console.log(`📊 Filtro: ${rangeLabel} contratti per dispositivo`);
  if (skipEmail) console.log("ℹ️ Modalità TEST: Email disabilitata");
  if (requestedSource) console.log(`🎯 Source richiesta: ${requestedSource}`);

  try {
    const inputFile = await findOrPrepareInputFile(requestedSource);
    console.log(`✓ File di input pronto: ${inputFile}`);

    // Detect source from filename (or use requested source)
    const source = requestedSource || detectSource(inputFile);
    const sourceLabel = getSourceLabel(source);
    console.log(`📱 Sorgente dati: ${sourceLabel}`);

    const { data: csvData, error: downloadError } = await supabase.storage.from("frodi-input").download(inputFile);
    if (downloadError || !csvData) throw new Error(`Download fallito: ${downloadError?.message}`);

    const fileContent = await csvData.text();
    const fileRows = fileContent.trim().split("\n");
    const totalRows = fileRows.length - 1; // Exclude header
    const headerLine = fileRows[0];
    console.log(`✓ Trovate ${totalRows.toLocaleString()} righe totali nel CSV.`);

    if (totalRows <= 0) {
      return new Response(JSON.stringify({ message: "File CSV vuoto o non valido." }), { status: 400 });
    }

    console.log(`🧹 Pulizia tabelle staging...`);
    const { error: truncateError } = await supabase.rpc('truncate_staging_tables');
    if (truncateError) {
      console.error(`❌ Errore durante la pulizia: ${truncateError.message}`);
      throw new Error(`Impossibile pulire le tabelle: ${truncateError.message}`);
    }
    console.log(`✓ Tabelle staging pulite.`);

    const firstChunkState = { inputFile, totalRows, chunkNumber: 0, headerLine, minContracts, maxContracts, source };

    // Asynchronously invoke the first chunk processor (separate invocation = separate CPU budget)
    console.log("Tentativo di chiamata per il chunk 1...");
    try {
      const { error } = await supabase.functions.invoke(FUNCTION_NAME, {
        body: { chunkState: firstChunkState, skip_email: skipEmail },
      });
      if (error) {
        throw new Error(`Errore durante l'invocazione della funzione: ${error.message}`);
      }
      console.log("✓ Processo avviato in background. La prima chiamata è stata eseguita con successo.");
    } catch (e) {
      console.error(`❌ Fallimento critico nell'avvio del processo: ${e.message}`);
      await salvaLogDB(supabase, { timestamp: new Date().toISOString(), status: "errore", errore: `Fallimento nell'avvio del processo: ${e.message}` });
      throw e;
    }

    return new Response(
      JSON.stringify({ message: `Processo avviato in background per ${totalRows.toLocaleString()} righe (${sourceLabel}). Riceverai un'email al termine.` }),
      { status: 202 } // 202 Accepted
    );

  } catch (error) {
    console.error("❌ ERRORE nell'avvio del processo:", error);
    return new Response(JSON.stringify({ status: "error", message: error.message }), { status: 500 });
  }
}

/**
 * Handles the processing of a single chunk of the CSV file.
 */
async function handleChunkProcessing(chunkState: any, skipEmail: boolean) {
  const { inputFile, totalRows, chunkNumber, headerLine, minContracts = 1, maxContracts = 2, source = 'web' } = chunkState;
  // maxContracts can be null for no upper limit
  const startRowIndex = chunkNumber * CHUNK_SIZE + 1; // +1 to skip header
  const endRowIndex = Math.min((chunkNumber + 1) * CHUNK_SIZE, totalRows);

  console.log(`--- Elaborazione chunk ${chunkNumber + 1}: righe da ${startRowIndex.toLocaleString()} a ${endRowIndex.toLocaleString()} (source: ${source}) ---`);

  try {
    const { data: csvData, error: downloadError } = await supabase.storage.from("frodi-input").download(inputFile);
    if (downloadError || !csvData) throw new Error(`Download fallito per il chunk ${chunkNumber}: ${downloadError.message}`);

    const allRows = (await csvData.text()).trim().split("\n");
    const chunkRows = allRows.slice(startRowIndex, endRowIndex + 1);

    const header = parseCSVLine(headerLine);

    // Use harmonizer to find column indexes based on source
    const { idxMarketingId, idxContratto, idxCountries, idxStates, idxCities } = findColumnIndexes(header, source);

    for (let i = 0; i < chunkRows.length; i += BATCH_SIZE) {
      const batchRows = chunkRows.slice(i, Math.min(i + BATCH_SIZE, chunkRows.length));
      const batchToInsert = batchRows.map(line => {
        const row = parseCSVLine(line);
        return {
          marketing_id: row[idxMarketingId] || "",
          contratto: (row[idxContratto] || "").toUpperCase(), // Normalize to uppercase
          geo_countries: idxCountries >= 0 ? row[idxCountries] : "",
          geo_states: idxStates >= 0 ? row[idxStates] : "",
          geo_cities: idxCities >= 0 ? row[idxCities] : "",
          raw_line: line,
          source: source,
        };
      }).filter(Boolean);

      if (batchToInsert.length > 0) {
        const { error: insertError } = await supabase.from(TEMP_TABLE_NAME).insert(batchToInsert);
        if (insertError) throw new Error(`Errore DB nel chunk ${chunkNumber}: ${insertError.message}`);
      }
    }
    console.log(`✓ Chunk ${chunkNumber + 1} importato con successo.`);

    const isLastChunk = endRowIndex >= totalRows;

    if (!isLastChunk) {
      const nextChunkState = { ...chunkState, chunkNumber: chunkNumber + 1 };
      console.log(`Tentativo di chiamata per il chunk ${chunkNumber + 2}...`);
      try {
        const { error } = await supabase.functions.invoke(FUNCTION_NAME, {
          body: { chunkState: nextChunkState, skip_email: skipEmail },
        });
        if (error) {
          throw new Error(`Errore durante l'invocazione della funzione: ${error.message}`);
        }
        console.log(`✓ Chiamata per il chunk ${chunkNumber + 2} eseguita con successo.`);
      } catch (e) {
        console.error(`❌ Fallimento critico nella chiamata al chunk successivo: ${e.message}`);
        await salvaLogDB(supabase, { timestamp: new Date().toISOString(), status: "errore", errore: `Fallimento nella catena di chunk: ${e.message}` });
        throw e;
      }
    } else {
      console.log("✅ Tutti i chunk sono stati importati. Avvio aggregazione finale...");

      // Invoke final aggregation as a separate function call to avoid timeout on this response
      console.log("Tentativo di chiamata per aggregazione finale...");
      const { error: aggError } = await supabase.functions.invoke(FUNCTION_NAME, {
        body: { skip_import: true, skip_email: skipEmail, min_contracts: minContracts, max_contracts: maxContracts, source: source },
      });
      if (aggError) {
        console.error(`❌ Errore durante l'invocazione aggregazione finale: ${aggError.message}`);
      } else {
        console.log("✓ Aggregazione finale avviata in background.");
      }
    }

    return new Response(JSON.stringify({ status: "success", message: `Chunk ${chunkNumber + 1} processato. ${isLastChunk ? 'Aggregazione finale avviata.' : ''}` }), { status: 200 });

  } catch (error) {
    console.error(`❌ ERRORE nel chunk ${chunkNumber + 1}:`, error);
    await salvaLogDB(supabase, { timestamp: new Date().toISOString(), status: "errore", errore: `Chunk ${chunkNumber + 1}: ${error.message}` });
    return new Response(JSON.stringify({ status: "error", message: error.message }), { status: 500 });
  }
}

/**
 * Runs the final part of the process after all chunks have been imported.
 * This version uses dedicated SQL functions to perform the filtering and aggregation,
 * which is much more efficient and avoids memory issues in the Deno function.
 */
async function runFinalAggregation(headerLine: string, skipEmail: boolean, inputFile?: string, minContracts: number = 1, maxContracts: number | null = 2, source: DataSource = 'web') {
  const startTime = Date.now();
  console.log("--- Aggregazione Finale ---");
  console.log(`[DEBUG] Function start time: ${new Date(startTime).toISOString()}`);
  const rangeLabel = maxContracts === null ? `${minContracts}+` : `${minContracts}-${maxContracts}`;
  const sourceLabel = getSourceLabel(source);
  console.log(`[DEBUG] Filtro contratti: ${rangeLabel}`);
  console.log(`[DEBUG] Sorgente dati: ${sourceLabel}`);

  try {
    // Step 1: Call the DB function to populate the filtered results table
    console.log(`\n[1/3] Popolamento tabella output filtrata...`);
    const rpc1StartTime = Date.now();
    console.log(`[DEBUG] RPC call starting at ${new Date(rpc1StartTime).toISOString()}`);
    console.log(`[DEBUG] Time elapsed before RPC: ${rpc1StartTime - startTime}ms`);

    const { data: rpcData, error: rpcError } = await supabase.rpc('crea_output_storico_filtrato', {
      min_contracts: minContracts,
      max_contracts: maxContracts,
      source_filter: source
    });

    const rpc1EndTime = Date.now();
    const rpcDuration = rpc1EndTime - rpc1StartTime;
    console.log(`[DEBUG] RPC call finished at ${new Date(rpc1EndTime).toISOString()}`);
    console.log(`[DEBUG] RPC duration: ${rpcDuration}ms (${(rpcDuration / 1000).toFixed(2)}s)`);

    if (rpcError) {
      console.error(`[ERROR] RPC failed with error:`, rpcError);
      console.error(`[ERROR] Error details - message: ${rpcError.message}, code: ${rpcError.code}, details: ${rpcError.details}, hint: ${rpcError.hint}`);
      throw new Error(`Errore RPC 'crea_output_storico_filtrato': ${rpcError.message}`);
    }

    console.log(`[DEBUG] RPC returned data:`, rpcData);
    console.log(`✓ Tabella 'storico_output_temp' popolata in ${rpcDuration}ms`);

    // Step 2: Get stats from the output table
    const rpc2StartTime = Date.now();
    console.log(`\n[2/3] Conteggio device unici...`);
    console.log(`[DEBUG] Starting rpc 'conta_device_unici_output' at ${new Date(rpc2StartTime).toISOString()}`);

    const { data: countData, error: countError } = await supabase.rpc('conta_device_unici_output');

    const rpc2EndTime = Date.now();
    const rpc2Duration = rpc2EndTime - rpc2StartTime;
    console.log(`[DEBUG] Finished rpc 'conta_device_unici_output' at ${new Date(rpc2EndTime).toISOString()}`);
    console.log(`[DEBUG] Count RPC duration: ${rpc2Duration}ms`);

    if (countError) {
        console.error(`[ERROR] Count RPC failed:`, countError);
        throw new Error(`Errore RPC 'conta_device_unici_output': ${countError.message}`);
    }

    const uniqueDeviceCount = countData[0].count;
    console.log(`✓ Trovati ${uniqueDeviceCount.toLocaleString()} device unici con 1-2 contratti in ${rpc2Duration}ms`);

    // Get detailed statistics about the output data
    console.log(`[DEBUG] Running output analysis...`);
    const { data: statsData, error: statsError } = await supabase.rpc('analizza_output_storico');
    if (!statsError && statsData && statsData.length > 0) {
      const stats = statsData[0];
      console.log(`[DEBUG] Output Statistics:`);
      console.log(`  - Total rows: ${stats.total_rows?.toLocaleString()}`);
      console.log(`  - Unique devices: ${stats.unique_devices?.toLocaleString()}`);
      console.log(`  - Devices with 1 contract: ${stats.devices_with_1_contract?.toLocaleString()}`);
      console.log(`  - Devices with 2 contracts: ${stats.devices_with_2_contracts?.toLocaleString()}`);
      console.log(`  - Avg rows per device: ${stats.avg_rows_per_device}`);
    }

    // Step 3: Generate CSV by streaming from the output table
    const csvStartTime = Date.now();
    console.log(`\n[3/3] Generazione CSV output in batch dalla tabella 'storico_output_temp'...`);
    console.log(`[DEBUG] CSV generation start time: ${new Date(csvStartTime).toISOString()}`);

    const contractRange = maxContracts === null ? `${minContracts}plus` : `${minContracts}-${maxContracts}`;
    const sourcePrefix = source === 'mobile_app' ? 'app' : 'web';
    const outputFile = `output_storico_${sourcePrefix}_${contractRange}-contratti_${new Date().toISOString().split("T")[0]}.csv`;
    const chunks: Uint8Array[] = [new TextEncoder().encode(headerLine + "\n")];

    let offset = 0;
    const BATCH_SIZE = 1000; // Supabase API limit on free tier
    let outputRows = 0;
    let batchCount = 0;

    while (true) {
        const batchStartTime = Date.now();
        const { data: batchData, error: fetchError } = await supabase
            .from('storico_output_temp')
            .select('raw_line')
            .order('id')
            .range(offset, offset + BATCH_SIZE - 1);

        const batchEndTime = Date.now();

        if (fetchError) {
            console.error(`[ERROR] Fetch error at offset ${offset}:`, fetchError);
            throw new Error(`Errore fetch da 'storico_output_temp': ${fetchError.message}`);
        }

        // Break if no data returned
        if (!batchData || batchData.length === 0) {
            console.log(`[DEBUG] No more data at offset ${offset}. Total batches: ${batchCount}`);
            break;
        }

        const filteredLines = batchData.map(row => row.raw_line + "\n").join('');

        if (filteredLines) {
            chunks.push(new TextEncoder().encode(filteredLines));
            outputRows += batchData.length;
        }

        batchCount++;

        // Log progress every 10 batches (10k rows)
        if (batchCount % 10 === 0) {
            console.log(`[DEBUG] Processed ${outputRows.toLocaleString()} rows in ${batchCount} batches. Last batch took ${batchEndTime - batchStartTime}ms`);
        }

        // Move to next batch
        offset += batchData.length;

        // Only break if we got fewer rows than requested (end of data)
        if (batchData.length < BATCH_SIZE) {
            console.log(`[DEBUG] Last batch (${batchCount}) fetched ${batchData.length} rows in ${batchEndTime - batchStartTime}ms`);
            break;
        }
    }

    const csvEndTime = Date.now();
    const csvDuration = csvEndTime - csvStartTime;
    console.log(`[DEBUG] CSV generation completed in ${csvDuration}ms. Total batches: ${batchCount}, Total rows: ${outputRows.toLocaleString()}`);

    const stats = {
      idValidi: uniqueDeviceCount,
      righeElaborate: outputRows,
    };

    console.log(`✓ ${outputRows.toLocaleString()} righe nel CSV output`);

    const csvBlob = new Blob(chunks);
    const csvSizeMB = (csvBlob.size / 1024 / 1024).toFixed(2);
    console.log(`✓ CSV generato: ${csvSizeMB} MB`);

    // Only compress if file is > 5 MB (avoid unnecessary zipping for small files)
    const shouldCompress = csvBlob.size > 5 * 1024 * 1024; // 5 MB threshold
    let finalBlob: Blob;
    let finalFileName: string;
    let finalSizeMB: string;

    if (shouldCompress) {
      console.log(`🗜️ Compressione in ZIP (file > 5 MB)...`);
      const csvBuffer = await csvBlob.arrayBuffer();
      const csvFileName = outputFile.replace('.csv', '') + '.csv';
      const zipped = zipSync({
        [csvFileName]: new Uint8Array(csvBuffer)
      }, { level: 6 }); // Compression level 6 (balance between speed and size)

      const zipBlob = new Blob([zipped]);
      finalBlob = zipBlob;
      finalFileName = outputFile.replace('.csv', '.zip');
      finalSizeMB = (zipBlob.size / 1024 / 1024).toFixed(2);
      console.log(`✓ ZIP creato: ${finalSizeMB} MB (riduzione: ${((1 - zipBlob.size / csvBlob.size) * 100).toFixed(1)}%)`);
    } else {
      console.log(`✓ File piccolo (< 5 MB), invio CSV diretto senza compressione`);
      finalBlob = csvBlob;
      finalFileName = outputFile;
      finalSizeMB = csvSizeMB;
    }

    // Step 4: Save file and send email
    console.log(`\n[3/3] Salvataggio e invio email...`);

    // Extract period from input filename (e.g., "STORICO_20240101-20251209.csv")
    let periodo = "Dati Storici";
    if (inputFile) {
      const dateMatch = inputFile.match(/(\d{8})-(\d{8})/);
      if (dateMatch) {
        const startDate = new Date(dateMatch[1].replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3'));
        const endDate = new Date(dateMatch[2].replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3'));
        periodo = `${startDate.toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric' })} - ${endDate.toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric' })}`;
      }
    }

    if (stats.idValidi === 0) {
      console.log("✅ Nessun device trovato. Invio notifica.");
      if (!skipEmail) {
        await inviaEmailStoricoConLink(emailRecipients, stats, "nessun_device", "", "0", resendApiKey, emailSender, periodo, sourceLabel);
      }
    } else {
      const fileUrl = await salvaInSupabaseStorage(supabase, "frodi-output", finalFileName, finalBlob);
      console.log(`✓ File salvato: ${fileUrl}`);
      if (!skipEmail) {
        // Get file content for potential attachment (if < 10 MB)
        const fileContent = finalSizeMB && parseFloat(finalSizeMB) < 10
          ? new Uint8Array(await finalBlob.arrayBuffer())
          : undefined;

        await inviaEmailStoricoConLink(emailRecipients, stats, finalFileName, fileUrl, finalSizeMB, resendApiKey, emailSender, periodo, sourceLabel, fileContent);
        console.log("✓ Email inviata con successo.");
      }
    }

    await salvaLogDB(supabase, { timestamp: new Date().toISOString(), status: "completato", file_input: inputFile || "unknown", file_output: finalFileName, id_validi: stats.idValidi, righe_elaborate: stats.righeElaborate });
    const elapsed = Date.now() - startTime;
    console.log(`\n✅ COMPLETATO in ${elapsed}ms (Total runFinalAggregation time)\n`);

  } catch (error) {
    console.error("❌ ERRORE nell'aggregazione finale:", error);
    console.log(`[LOG] Error caught in runFinalAggregation: ${error.message}`);
    await salvaLogDB(supabase, {
      timestamp: new Date().toISOString(),
      status: "errore",
      file_input: inputFile || "unknown",
      file_output: "nessuno", // Add a placeholder to satisfy NOT NULL constraint
      id_validi: 0,
      righe_elaborate: 0,
      errore: `Aggregazione finale: ${error.message}`
    });
    throw error; // Re-throw so caller knows it failed
  }
}

/**
 * Finds the latest "storico" CSV in storage, or prepares it from GCS if not found.
 * @param source - Optional source filter for GCS file selection
 */
async function findOrPrepareInputFile(source?: 'web' | 'mobile_app'): Promise<string> {
    console.log(`\n[1/3] Ricerca CSV su Supabase Storage...`);
    const { data: files, error: listError } = await supabase.storage.from("frodi-input").list("", { sortBy: { column: "created_at", order: "desc" } });
    if (listError) throw new Error(`Errore lettura Storage: ${listError.message}`);

    // Helper to check if filename matches source
    const matchesSource = (filename: string): boolean => {
        if (!source) return true;
        const hasApp = filename.toLowerCase().includes('app') || filename.toLowerCase().includes('_app_');
        return source === 'mobile_app' ? hasApp : !hasApp;
    };

    let csvFile = files?.find(f =>
        f.name.toLowerCase().includes("storico") &&
        f.name.toLowerCase().endsWith(".csv") &&
        matchesSource(f.name)
    );

    if (csvFile) {
        console.log(`✓ CSV trovato: ${csvFile.name}`);
        return csvFile.name;
    }

    console.log("⚠️ CSV non trovato, preparo automaticamente da GCS...");
    const zipFile = await trovaFileStorico(gcsBucket, gcsKeyJson, source);
    if (zipFile.tipo !== "zip") throw new Error("File su GCS non è ZIP, impossibile preparare automaticamente");
    console.log(`✓ ZIP trovato su GCS: ${zipFile.file}`);

    const zipData = await scaricaFileBinario(gcsBucket, zipFile.file, gcsKeyJson);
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
    console.log(`✓ CSV estratto: ${csvFileName}`);

    const storedFileName = `storico_${csvFileName}`;
    const { error: uploadError } = await supabase.storage.from("frodi-input").upload(storedFileName, csvContent, { contentType: "text/csv", upsert: true });
    if (uploadError) throw new Error(`Errore upload CSV: ${uploadError.message}`);

    console.log(`✓ CSV salvato su Supabase Storage: ${storedFileName}`);
    return storedFileName;
}
