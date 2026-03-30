import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { zipSync, unzipSync } from "https://esm.sh/fflate@0.8.1";
import { trovaFileStorico, scaricaFileBinario, trovaFileLookup } from "./gcs.ts";
import { parseCSVLine } from "./csv.ts";
import { salvaInSupabaseStorage, salvaLogDB } from "./supabase.ts";
import { inviaEmailLookup } from "./email.ts";
import { detectSource, findColumnIndexes, type DataSource } from "./csv-harmonizer.ts";

// --- Config ---
const sbUrl = Deno.env.get("SB_URL")!;
const sbServiceRoleKey = Deno.env.get("SB_SERVICE_ROLE_KEY")!;
const gcsBucket = Deno.env.get("GCS_BUCKET")!;
const gcsKeyJson = Deno.env.get("GCS_KEY_JSON")!;
const resendApiKey = Deno.env.get("RESEND_API_KEY")!;
const emailSender = Deno.env.get("EMAIL_SENDER")!;
const emailRecipients = Deno.env.get("EMAIL_RECIPIENTS")!.split(",").filter((e) => e.trim());
const supabase = createClient(sbUrl, sbServiceRoleKey);

const CHUNK_SIZE = 10000;
const BATCH_SIZE = 5000;
const TEMP_TABLE_NAME = "storico_temp";
const FUNCTION_NAME = "elabora_frodi_lookup";
const OUTPUT_HEADER = "Device ID,Contratto,Countries,States,Cities,Canale";

// --- ChunkState type ---
interface ChunkState {
  phase: 'web' | 'app';
  deviceIds: string[];
  webFile: string;
  appFile: string;
  inputFile: string;
  totalRows: number;
  chunkNumber: number;
  headerLine: string;
  appHeaderLine: string;
  appTotalRows: number;
  source: 'web' | 'mobile_app';
}

// --- Main Handler ---
serve(async (req) => {
  const body = await req.json().catch(() => ({}));
  const { chunkState, skip_email, skip_import, deviceIds: directDeviceIds, webFile: directWebFile, appFile: directAppFile } = body;

  // -------------------------------------------------------
  // MODALITÀ QUERY-ONLY (skip_import=true):
  // Interroga storico_temp con i deviceIds forniti e genera output
  // -------------------------------------------------------
  if (skip_import) {
    console.log("⚡ MODALITÀ SKIP IMPORT: query su storico_temp per Device ID specifici");

    const deviceIds: string[] = directDeviceIds || chunkState?.deviceIds || [];

    if (!deviceIds || deviceIds.length === 0) {
      return new Response(
        JSON.stringify({ error: "deviceIds richiesti in modalità skip_import" }),
        { status: 400 }
      );
    }

    try {
      await runLookupQuery(deviceIds, skip_email || false, directWebFile || directAppFile);
      return new Response(
        JSON.stringify({ status: "success", message: `Lookup completato per ${deviceIds.length} Device ID` }),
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

  // -------------------------------------------------------
  // MODALITÀ CHUNK (chunkState presente):
  // Processa un chunk del file CSV e carica in storico_temp
  // -------------------------------------------------------
  if (chunkState) {
    return await handleChunkProcessing(chunkState as ChunkState, skip_email || false);
  }

  // -------------------------------------------------------
  // RICHIESTA INIZIALE:
  // Trova file lookup + file storici, avvia la catena di chunk
  // -------------------------------------------------------
  return await handleInitialRequest(skip_email || false);
});

// =============================================================
// INITIAL REQUEST HANDLER
// =============================================================

async function handleInitialRequest(skipEmail: boolean): Promise<Response> {
  console.log("🚀 INIZIO LOOKUP CONTRATTI PER DEVICE ID");
  if (skipEmail) console.log("ℹ️ Modalità TEST: Email disabilitata");

  try {
    // --- 1. Trova e leggi il file lookup dal bucket GCS ---
    console.log("\n[1/5] Ricerca file lookup su GCS...");
    const lookupFileName = await trovaFileLookup(gcsBucket, gcsKeyJson);
    console.log(`✓ File lookup trovato: ${lookupFileName}`);

    const lookupContent = await scaricaFileBinario(gcsBucket, lookupFileName, gcsKeyJson);
    const lookupText = new TextDecoder().decode(lookupContent);

    // --- 2. Parsing del file lookup (colonne: DEVICE ID e CANALE) ---
    console.log("\n[2/5] Parsing file lookup...");
    const { deviceIds, deviceCanaleMap } = parseLookupCSV(lookupText);

    if (deviceIds.length === 0) {
      return new Response(
        JSON.stringify({ error: "Nessun Device ID trovato nel file lookup" }),
        { status: 400 }
      );
    }
    console.log(`✓ Device ID trovati nel lookup: ${deviceIds.length}`);

    // --- 3. Trova file storici (web + app) su GCS ---
    console.log("\n[3/5] Ricerca file storici su GCS...");
    const webFileResult = await trovaFileStorico(gcsBucket, gcsKeyJson, 'web');
    const appFileResult = await trovaFileStorico(gcsBucket, gcsKeyJson, 'mobile_app');
    console.log(`✓ File web storico: ${webFileResult.file} (${webFileResult.tipo})`);
    console.log(`✓ File app storico: ${appFileResult.file} (${appFileResult.tipo})`);

    // --- 4. Prepara entrambi i file in frodi-input storage ---
    console.log("\n[4/5] Preparazione file in Supabase Storage...");
    const webInputFile = await prepareStorageFile(webFileResult, 'web');
    const appInputFile = await prepareStorageFile(appFileResult, 'app');
    console.log(`✓ File web pronto: ${webInputFile}`);
    console.log(`✓ File app pronto: ${appInputFile}`);

    // --- 5. Leggi headers e conta righe per entrambi i file ---
    const { headerLine: webHeaderLine, totalRows: webTotalRows } = await getFileMetadata(webInputFile);
    const { headerLine: appHeaderLine, totalRows: appTotalRows } = await getFileMetadata(appInputFile);
    console.log(`✓ File web: ${webTotalRows.toLocaleString()} righe`);
    console.log(`✓ File app: ${appTotalRows.toLocaleString()} righe`);

    // --- 6. Pulisci tabella staging ---
    console.log("\n[5/5] Pulizia tabella staging...");
    const { error: truncateError } = await supabase.rpc('truncate_staging_tables');
    if (truncateError) {
      throw new Error(`Impossibile pulire le tabelle staging: ${truncateError.message}`);
    }
    console.log("✓ Tabella staging pulita.");

    // Salva la mappa canale in storage per recuperarla nella fase query
    const canaleMapJson = JSON.stringify(Object.fromEntries(deviceCanaleMap));
    await supabase.storage.from("frodi-input").upload(
      `lookup_canale_map_${Date.now()}.json`,
      new TextEncoder().encode(canaleMapJson),
      { contentType: "application/json", upsert: true }
    );

    // --- 7. Avvia catena di chunk (fase web, chunk 0) ---
    const firstChunkState: ChunkState = {
      phase: 'web',
      deviceIds,
      webFile: webInputFile,
      appFile: appInputFile,
      inputFile: webInputFile,
      totalRows: webTotalRows,
      chunkNumber: 0,
      headerLine: webHeaderLine,
      appHeaderLine,
      appTotalRows,
      source: 'web',
    };

    console.log("\n🔄 Avvio elaborazione chunk (fase WEB)...");
    const { error: invokeError } = await supabase.functions.invoke(FUNCTION_NAME, {
      body: { chunkState: firstChunkState, skip_email: skipEmail },
    });

    if (invokeError) {
      throw new Error(`Errore avvio primo chunk: ${invokeError.message}`);
    }

    console.log("✓ Primo chunk avviato in background.");

    return new Response(
      JSON.stringify({
        message: `Processo avviato. Lookup per ${deviceIds.length} Device ID su ${(webTotalRows + appTotalRows).toLocaleString()} righe totali. Riceverai un'email al termine.`,
        deviceIds: deviceIds.length,
        webRows: webTotalRows,
        appRows: appTotalRows,
      }),
      { status: 202 }
    );

  } catch (error) {
    console.error("❌ ERRORE avvio lookup:", error);
    await salvaLogDB(supabase, {
      timestamp: new Date().toISOString(),
      status: "errore",
      file_input: "lookup",
      file_output: "nessuno",
      id_validi: 0,
      righe_elaborate: 0,
      errore: `Avvio lookup: ${error.message}`,
    });
    return new Response(
      JSON.stringify({ status: "error", message: error.message }),
      { status: 500 }
    );
  }
}

// =============================================================
// CHUNK PROCESSING HANDLER
// =============================================================

async function handleChunkProcessing(chunkState: ChunkState, skipEmail: boolean): Promise<Response> {
  const {
    phase,
    deviceIds,
    webFile,
    appFile,
    inputFile,
    totalRows,
    chunkNumber,
    headerLine,
    appHeaderLine,
    appTotalRows,
    source,
  } = chunkState;

  const startRowIndex = chunkNumber * CHUNK_SIZE + 1; // +1 salta header
  const endRowIndex = Math.min((chunkNumber + 1) * CHUNK_SIZE, totalRows);

  console.log(`--- Chunk ${chunkNumber + 1} [fase: ${phase.toUpperCase()}]: righe ${startRowIndex.toLocaleString()}–${endRowIndex.toLocaleString()} di ${totalRows.toLocaleString()} ---`);

  try {
    // Scarica il file CSV corrente dallo storage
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
      findColumnIndexes(header, source as DataSource);

    // Inserisci righe in storico_temp in batch
    for (let i = 0; i < chunkRows.length; i += BATCH_SIZE) {
      const batchRows = chunkRows.slice(i, Math.min(i + BATCH_SIZE, chunkRows.length));
      const batchToInsert = batchRows
        .filter((line) => line.trim() !== "")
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
          throw new Error(`Errore DB nel chunk ${chunkNumber} [${phase}]: ${insertError.message}`);
        }
      }
    }

    console.log(`✓ Chunk ${chunkNumber + 1} [${phase}] importato.`);

    const isLastChunkInPhase = endRowIndex >= totalRows;

    if (!isLastChunkInPhase) {
      // Continua con il prossimo chunk della stessa fase
      const nextChunkState: ChunkState = { ...chunkState, chunkNumber: chunkNumber + 1 };
      console.log(`🔄 Avvio chunk ${chunkNumber + 2} [${phase}]...`);

      const { error: invokeError } = await supabase.functions.invoke(FUNCTION_NAME, {
        body: { chunkState: nextChunkState, skip_email: skipEmail },
      });

      if (invokeError) {
        throw new Error(`Errore invocazione chunk ${chunkNumber + 2}: ${invokeError.message}`);
      }

      console.log(`✓ Chunk ${chunkNumber + 2} avviato.`);
    } else if (phase === 'web') {
      // Fine fase WEB → avvia fase APP (senza truncate)
      console.log("✅ Fase WEB completata. Avvio fase APP...");

      const appChunkState: ChunkState = {
        ...chunkState,
        phase: 'app',
        inputFile: appFile,
        totalRows: appTotalRows,
        chunkNumber: 0,
        headerLine: appHeaderLine,
        source: 'mobile_app',
      };

      const { error: invokeError } = await supabase.functions.invoke(FUNCTION_NAME, {
        body: { chunkState: appChunkState, skip_email: skipEmail },
      });

      if (invokeError) {
        throw new Error(`Errore avvio fase APP: ${invokeError.message}`);
      }

      console.log("✓ Fase APP avviata.");
    } else {
      // Fine fase APP → avvia query finale
      console.log("✅ Fase APP completata. Avvio query lookup finale...");

      const { error: invokeError } = await supabase.functions.invoke(FUNCTION_NAME, {
        body: {
          skip_import: true,
          deviceIds,
          webFile,
          skip_email: skipEmail,
        },
      });

      if (invokeError) {
        throw new Error(`Errore avvio query finale: ${invokeError.message}`);
      }

      console.log("✓ Query lookup finale avviata.");
    }

    return new Response(
      JSON.stringify({
        status: "success",
        message: `Chunk ${chunkNumber + 1} [${phase}] processato.`,
      }),
      { status: 200 }
    );

  } catch (error) {
    console.error(`❌ ERRORE chunk ${chunkNumber + 1} [${phase}]:`, error);
    await salvaLogDB(supabase, {
      timestamp: new Date().toISOString(),
      status: "errore",
      file_input: inputFile,
      file_output: "nessuno",
      id_validi: 0,
      righe_elaborate: 0,
      errore: `Chunk ${chunkNumber + 1} [${phase}]: ${error.message}`,
    });
    return new Response(
      JSON.stringify({ status: "error", message: error.message }),
      { status: 500 }
    );
  }
}

// =============================================================
// LOOKUP QUERY (query storico_temp per Device ID specifici)
// =============================================================

async function runLookupQuery(deviceIds: string[], skipEmail: boolean, inputFileHint?: string): Promise<void> {
  console.log(`\n--- Query lookup per ${deviceIds.length.toLocaleString()} Device ID ---`);

  // Estrai periodo dal nome del file (es. storico_web_20240101-20261231.zip)
  let periodoStorico = "Dati storici disponibili";
  if (inputFileHint) {
    const dateMatch = inputFileHint.match(/(\d{8})-(\d{8})/);
    if (dateMatch) {
      const s = new Date(dateMatch[1].replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3'));
      const e = new Date(dateMatch[2].replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3'));
      periodoStorico = `${s.toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric' })} - ${e.toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric' })}`;
    }
  }

  // Recupera la mappa canale dal file JSON salvato in storage
  const deviceCanaleMap = await loadDeviceCanaleMap();

  // Query con paginazione se deviceIds > 1000
  const PAGE_SIZE = 1000;
  const allRows: Array<{
    marketing_id: string;
    contratto: string;
    geo_countries: string;
    geo_states: string;
    geo_cities: string;
    source: string;
  }> = [];

  console.log(`📊 Eseguo query su storico_temp...`);

  for (let i = 0; i < deviceIds.length; i += PAGE_SIZE) {
    const page = deviceIds.slice(i, i + PAGE_SIZE);

    const { data, error } = await supabase
      .from(TEMP_TABLE_NAME)
      .select("marketing_id, contratto, geo_countries, geo_states, geo_cities, source")
      .in("marketing_id", page);

    if (error) {
      throw new Error(`Errore query storico_temp (offset ${i}): ${error.message}`);
    }

    if (data && data.length > 0) {
      allRows.push(...data);
    }

    if (deviceIds.length > PAGE_SIZE) {
      console.log(`  Pagina ${Math.floor(i / PAGE_SIZE) + 1}/${Math.ceil(deviceIds.length / PAGE_SIZE)}: ${data?.length || 0} righe`);
    }
  }

  console.log(`✓ Query completata: ${allRows.length.toLocaleString()} righe trovate`);

  // Conta Device ID unici trovati
  const deviceIdsFound = new Set(allRows.map((r) => r.marketing_id)).size;
  console.log(`✓ Device ID unici trovati: ${deviceIdsFound.toLocaleString()} su ${deviceIds.length.toLocaleString()} cercati`);

  // Costruisci CSV di output
  const outputFile = `output_lookup_${new Date().toISOString().split("T")[0]}.csv`;
  let csvContent = OUTPUT_HEADER + "\n";

  for (const row of allRows) {
    // Determina il canale: prima cerca nella mappa lookup, poi usa il source dal DB
    const canaleFromLookup = deviceCanaleMap.get(row.marketing_id);
    const canale = canaleFromLookup || (row.source === 'mobile_app' ? 'App' : 'Web');

    // Escape fields that may contain commas
    const escapeCsv = (val: string): string => {
      if (!val) return "";
      if (val.includes(",") || val.includes('"') || val.includes("\n")) {
        return `"${val.replace(/"/g, '""')}"`;
      }
      return val;
    };

    csvContent +=
      [
        escapeCsv(row.marketing_id),
        escapeCsv(row.contratto),
        escapeCsv(row.geo_countries || ""),
        escapeCsv(row.geo_states || ""),
        escapeCsv(row.geo_cities || ""),
        escapeCsv(canale),
      ].join(",") + "\n";
  }

  const csvBytes = new TextEncoder().encode(csvContent);
  const csvSizeMB = (csvBytes.length / 1024 / 1024).toFixed(2);
  console.log(`✓ CSV generato: ${csvSizeMB} MB, ${allRows.length.toLocaleString()} righe`);

  // Comprimi se > 5 MB
  const shouldCompress = csvBytes.length > 5 * 1024 * 1024;
  let finalData: Uint8Array;
  let finalFileName: string;
  let finalSizeMB: string;

  if (shouldCompress) {
    console.log("🗜️ Compressione in ZIP (file > 5 MB)...");
    const csvInnerName = outputFile;
    const zipped = zipSync({ [csvInnerName]: csvBytes }, { level: 6 });
    finalData = zipped;
    finalFileName = outputFile.replace(".csv", ".zip");
    finalSizeMB = (zipped.length / 1024 / 1024).toFixed(2);
    console.log(`✓ ZIP creato: ${finalSizeMB} MB (riduzione: ${((1 - zipped.length / csvBytes.length) * 100).toFixed(1)}%)`);
  } else {
    finalData = csvBytes;
    finalFileName = outputFile;
    finalSizeMB = csvSizeMB;
    console.log(`✓ File piccolo (< 5 MB), invio CSV diretto senza compressione`);
  }

  const stats = {
    deviceIds: deviceIds.length,
    righeElaborate: allRows.length,
  };

  if (allRows.length === 0) {
    console.log("ℹ️ Nessuna corrispondenza trovata. Invio notifica via email.");
    if (!skipEmail) {
      await inviaEmailLookup(
        emailRecipients,
        stats,
        outputFile,
        "",
        "0",
        resendApiKey,
        emailSender,
        undefined,
        periodoStorico
      );
    }

    await salvaLogDB(supabase, {
      timestamp: new Date().toISOString(),
      status: "completato",
      file_input: "lookup",
      file_output: "nessuno",
      id_validi: 0,
      righe_elaborate: 0,
    });

    return;
  }

  // Salva il file di output in Supabase Storage
  const fileUrl = await salvaInSupabaseStorage(supabase, "frodi-output", finalFileName, finalData);
  console.log(`✓ File salvato: ${fileUrl}`);

  if (!skipEmail) {
    // Prepara contenuto per allegato se file < 10 MB
    let fileContent: Uint8Array | undefined;
    if (parseFloat(finalSizeMB) < 10) {
      fileContent = finalData;
      console.log(`📎 File < 10 MB, invio come allegato diretto`);
    } else {
      console.log(`📥 File >= 10 MB, invio link download`);
    }

    await inviaEmailLookup(
      emailRecipients,
      stats,
      finalFileName,
      fileUrl,
      finalSizeMB,
      resendApiKey,
      emailSender,
      fileContent,
      periodoStorico
    );
    console.log("✓ Email inviata con successo.");
  }

  await salvaLogDB(supabase, {
    timestamp: new Date().toISOString(),
    status: "completato",
    file_input: "lookup",
    file_output: finalFileName,
    id_validi: deviceIdsFound,
    righe_elaborate: allRows.length,
  });

  console.log(`\n✅ LOOKUP COMPLETATO: ${deviceIdsFound} Device ID trovati, ${allRows.length} righe output`);
}

// =============================================================
// HELPER: Parse del CSV di lookup
// =============================================================

function parseLookupCSV(content: string): {
  deviceIds: string[];
  deviceCanaleMap: Map<string, string>;
} {
  const lines = content.trim().split("\n");
  if (lines.length < 2) {
    throw new Error("File lookup vuoto o senza righe dati");
  }

  const headerLine = lines[0];
  const header = parseCSVLine(headerLine);

  // Rileva colonne DEVICE ID e CANALE (case insensitive)
  let idxDeviceId = -1;
  let idxCanale = -1;

  for (let i = 0; i < header.length; i++) {
    const col = header[i].toLowerCase().trim();
    if (col === "device id" || col === "device_id" || col === "deviceid" || col === "marketing_id") {
      idxDeviceId = i;
    }
    if (col === "canale" || col === "channel" || col === "source") {
      idxCanale = i;
    }
  }

  if (idxDeviceId === -1) {
    throw new Error(
      `Colonna 'DEVICE ID' non trovata nel file lookup. Colonne disponibili: ${header.join(", ")}`
    );
  }

  console.log(`✓ Colonna Device ID: indice ${idxDeviceId} ("${header[idxDeviceId]}")`);
  if (idxCanale >= 0) {
    console.log(`✓ Colonna Canale: indice ${idxCanale} ("${header[idxCanale]}")`);
  } else {
    console.log(`ℹ️ Colonna Canale non trovata, verrà determinata automaticamente dal source`);
  }

  const deviceIds: string[] = [];
  const deviceCanaleMap = new Map<string, string>();
  const seen = new Set<string>();

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    const row = parseCSVLine(line);
    const deviceId = row[idxDeviceId]?.trim() || "";

    if (!deviceId) continue;

    if (!seen.has(deviceId)) {
      seen.add(deviceId);
      deviceIds.push(deviceId);
    }

    if (idxCanale >= 0) {
      const canale = row[idxCanale]?.trim() || "";
      if (canale && !deviceCanaleMap.has(deviceId)) {
        deviceCanaleMap.set(deviceId, canale);
      }
    }
  }

  console.log(`✓ Device ID univoci: ${deviceIds.length}`);
  console.log(`✓ Device ID con canale mappato: ${deviceCanaleMap.size}`);

  return { deviceIds, deviceCanaleMap };
}

// =============================================================
// HELPER: Prepara file CSV in Supabase Storage (da GCS, con ZIP fallback)
// =============================================================

async function prepareStorageFile(
  fileResult: { tipo: "csv" | "zip"; file: string },
  sourceLabel: string
): Promise<string> {
  const { tipo, file } = fileResult;
  const prefix = `storico_${sourceLabel}_`;

  // Controlla se il file è già presente in storage
  const { data: existingFiles } = await supabase.storage
    .from("frodi-input")
    .list("", { sortBy: { column: "created_at", order: "desc" } });

  const existingFile = existingFiles?.find(
    (f) => f.name.startsWith(prefix) && f.name.toLowerCase().endsWith(".csv")
  );

  if (existingFile) {
    console.log(`ℹ️ File ${sourceLabel} già presente in storage: ${existingFile.name}`);
    return existingFile.name;
  }

  // Scarica da GCS
  console.log(`📥 Scarico file ${sourceLabel} da GCS: ${file}`);
  const fileData = await scaricaFileBinario(gcsBucket, file, gcsKeyJson);

  if (tipo === "csv") {
    const storedName = `${prefix}${file.split("/").pop() || file}`;
    const { error } = await supabase.storage
      .from("frodi-input")
      .upload(storedName, fileData, { contentType: "text/csv", upsert: true });
    if (error) throw new Error(`Errore upload CSV ${sourceLabel}: ${error.message}`);
    console.log(`✓ File ${sourceLabel} caricato: ${storedName}`);
    return storedName;
  }

  // ZIP: estrai il CSV interno
  console.log(`📦 Estrazione CSV da ZIP ${sourceLabel}...`);
  const unzipped = unzipSync(fileData);
  let csvFileName: string | null = null;
  let csvContent: Uint8Array | null = null;

  for (const [innerName, innerData] of Object.entries(unzipped)) {
    if (innerName.toLowerCase().endsWith(".csv")) {
      csvFileName = innerName;
      csvContent = innerData as Uint8Array;
      break;
    }
  }

  if (!csvContent || !csvFileName) {
    throw new Error(`Nessun CSV trovato nello ZIP ${sourceLabel}: ${file}`);
  }

  console.log(`✓ CSV estratto da ZIP: ${csvFileName}`);
  const storedName = `${prefix}${csvFileName}`;
  const { error } = await supabase.storage
    .from("frodi-input")
    .upload(storedName, csvContent, { contentType: "text/csv", upsert: true });

  if (error) throw new Error(`Errore upload CSV ${sourceLabel} (da ZIP): ${error.message}`);
  console.log(`✓ File ${sourceLabel} caricato: ${storedName}`);
  return storedName;
}

// =============================================================
// HELPER: Legge header e conta righe di un CSV in storage
// =============================================================

async function getFileMetadata(
  fileName: string
): Promise<{ headerLine: string; totalRows: number }> {
  const { data, error } = await supabase.storage.from("frodi-input").download(fileName);
  if (error || !data) throw new Error(`Download metadati fallito per ${fileName}: ${error?.message}`);

  const text = await data.text();
  const lines = text.trim().split("\n");
  const headerLine = lines[0];
  const totalRows = lines.length - 1; // escludi header

  return { headerLine, totalRows };
}

// =============================================================
// HELPER: Carica la mappa Device ID → Canale salvata in storage
// =============================================================

async function loadDeviceCanaleMap(): Promise<Map<string, string>> {
  try {
    const { data: files } = await supabase.storage
      .from("frodi-input")
      .list("", { sortBy: { column: "created_at", order: "desc" } });

    const mapFile = files?.find((f) => f.name.startsWith("lookup_canale_map_") && f.name.endsWith(".json"));
    if (!mapFile) {
      console.log("ℹ️ Nessuna mappa canale trovata, canale verrà determinato dal source");
      return new Map();
    }

    const { data, error } = await supabase.storage.from("frodi-input").download(mapFile.name);
    if (error || !data) {
      console.warn(`⚠️ Impossibile leggere mappa canale: ${error?.message}`);
      return new Map();
    }

    const json = await data.text();
    const obj = JSON.parse(json);
    const map = new Map<string, string>(Object.entries(obj));
    console.log(`✓ Mappa canale caricata: ${map.size} voci`);
    return map;
  } catch (err) {
    console.warn(`⚠️ Errore caricamento mappa canale: ${err.message}`);
    return new Map();
  }
}
