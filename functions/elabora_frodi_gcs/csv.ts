/**
 * csv.ts - MODIFICATO CON DEDUPLICAZIONE
 * 
 * Aggiungi questa funzione al tuo csv.ts esistente
 * Mantieni filtraCSV() come è per fallback
 */ export function parseCSVLine(line) {
  const result = [];
  let current = "";
  let inQuotes = false;
  for(let i = 0; i < line.length; i++){
    const char = line[i];
    const nextChar = line[i + 1];
    if (char === '"') {
      if (nextChar === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === "," && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  if (current) {
    result.push(current.trim());
  }
  return result.map((c)=>{
    if (c.startsWith('"') && c.endsWith('"')) {
      return c.slice(1, -1);
    }
    return c;
  });
}
export function filtraCSV(contenutoCsv, nMinimo) {
  console.log("🔍 Filtraggio CSV (modalità legacy - senza deduplicazione)...");
  const righe = contenutoCsv.trim().split("\n");
  console.log(`📊 Righe totali: ${righe.length}`);
  const headerLine = righe[0];
  const header = parseCSVLine(headerLine);
  let colMarketingId = null;
  let colContratto = null;
  for (const col of header){
    const colLower = col.toLowerCase();
    if (colLower.includes("marketing cloud id") || colLower.includes("evar101")) {
      colMarketingId = col;
    }
    if (colLower.includes("telepedaggio") && colLower.includes("contratto") || colLower.includes("evar186")) {
      colContratto = col;
    }
  }
  if (!colMarketingId || !colContratto) {
    throw new Error(`Colonne non trovate! Disponibili: ${header.join(", ")}`);
  }
  const idxMarketingId = header.indexOf(colMarketingId);
  const idxContratto = header.indexOf(colContratto);
  const idContratti = new Map();
  const righePerID = new Map();
  for(let i = 1; i < righe.length; i++){
    if (righe[i].trim() === "") continue;
    const row = parseCSVLine(righe[i]);
    const marketingId = row[idxMarketingId]?.trim() || "";
    const contratto = row[idxContratto]?.trim() || "";
    if (marketingId && contratto) {
      if (!idContratti.has(marketingId)) {
        idContratti.set(marketingId, new Set());
        righePerID.set(marketingId, []);
      }
      idContratti.get(marketingId).add(contratto);
      righePerID.get(marketingId).push(righe[i]);
    }
  }
  const idValidi = [];
  for (const [marketingId, contratti] of idContratti.entries()){
    if (contratti.size > nMinimo) {
      idValidi.push(marketingId);
    }
  }
  console.log(`\n=== RISULTATO FINALE ===`);
  console.log(`ID univoci trovati: ${idContratti.size}`);
  console.log(`ID VALIDI (> ${nMinimo} contratti): ${idValidi.length}`);
  if (idValidi.length > 0) {
    for (const id of idValidi){
      const nContratti = idContratti.get(id).size;
      console.log(`  ✓ ID: ${id}`);
      console.log(`    Contratti: ${nContratti}, Righe: ${righePerID.get(id).length}`);
    }
  }
  const righeOutput = [
    headerLine
  ];
  for (const marketingId of idValidi){
    righeOutput.push(...righePerID.get(marketingId) || []);
  }
  return {
    contenuto: righeOutput.join("\n"),
    stats: {
      idValidi: idValidi.length,
      righeElaborate: righeOutput.length - 1
    }
  };
}
/**
 * Filtra CSV CON DEDUPLICAZIONE
 * 
 * Uso:
 * const result = await filtraCSVConDeduplicazione(
 *   contenutoCsv,
 *   nMinimo,
 *   processedContractHashes // Set di hash già elaborati
 * );
 */ export async function filtraCSVConDeduplicazione(contenutoCsv, nMinimo, processedContractHashes // Set<string>
) {
  console.log("🔍 Filtraggio CSV CON DEDUPLICAZIONE...");
  const righe = contenutoCsv.trim().split("\n");
  console.log(`📊 Righe totali: ${righe.length}`);
  const headerLine = righe[0];
  const header = parseCSVLine(headerLine);
  let colMarketingId = null;
  let colContratto = null;
  for (const col of header){
    const colLower = col.toLowerCase();
    if (colLower.includes("marketing cloud id") || colLower.includes("evar101")) {
      colMarketingId = col;
    }
    if (colLower.includes("telepedaggio") && colLower.includes("contratto") || colLower.includes("evar186")) {
      colContratto = col;
    }
  }
  if (!colMarketingId || !colContratto) {
    throw new Error(`Colonne non trovate! Disponibili: ${header.join(", ")}`);
  }
  const idxMarketingId = header.indexOf(colMarketingId);
  const idxContratto = header.indexOf(colContratto);
  console.log(`\n✓ Colonne trovate:`);
  console.log(`  - Marketing ID: ${colMarketingId}`);
  console.log(`  - Contratto: ${colContratto}`);
  // Import la funzione di hash dal modulo deduplication
  // Oppure inline qui:
  const generateHash = async (mktId, contratto)=>{
    const combined = `${mktId}|${contratto}`;
    const encoder = new TextEncoder();
    const data = encoder.encode(combined);
    const hashBuffer = await crypto.subtle.digest("SHA-256", data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map((b)=>b.toString(16).padStart(2, "0")).join("");
  };
  // FASE 1: Filtra contratti + applica dedup
  const idContratti = new Map();
  const righePerID = new Map();
  const newContracts = [];
  let righeEsclusePerDuplicato = 0;
  for(let i = 1; i < righe.length; i++){
    if (righe[i].trim() === "") continue;
    const row = parseCSVLine(righe[i]);
    const marketingId = row[idxMarketingId]?.trim() || "";
    const contratto = row[idxContratto]?.trim() || "";
    if (!marketingId || !contratto) continue;
    // Genera hash
    const contractHash = await generateHash(marketingId, contratto);
    // Controlla se è duplicato
    if (processedContractHashes.has(contractHash)) {
      righeEsclusePerDuplicato++;
      continue; // SALTA (è un duplicato)
    }
    // Nuovo contratto - aggiungi ai risultati
    newContracts.push({
      marketingId,
      contratto,
      contractHash
    });
    // Mantieni logica originale di raggruppamento
    if (!idContratti.has(marketingId)) {
      idContratti.set(marketingId, new Set());
      righePerID.set(marketingId, []);
    }
    idContratti.get(marketingId).add(contratto);
    righePerID.get(marketingId).push(righe[i]);
  }
  console.log(`\n📋 ANALISI DUPLICATI:`);
  console.log(`   Righe escluse (già elaborate): ${righeEsclusePerDuplicato}`);
  console.log(`   Nuovi contratti: ${newContracts.length}`);
  // FASE 2: Applica logica count > N_MINIMO
  const idValidi = [];
  for (const [marketingId, contratti] of idContratti.entries()){
    if (contratti.size > nMinimo) {
      idValidi.push(marketingId);
    }
  }
  console.log(`\n=== RISULTATO FINALE ===`);
  console.log(`ID univoci trovati (NUOVI): ${idContratti.size}`);
  console.log(`ID VALIDI (> ${nMinimo} contratti): ${idValidi.length}`);
  if (idValidi.length > 0) {
    for (const id of idValidi){
      const nContratti = idContratti.get(id).size;
      console.log(`  ✓ ID: ${id}`);
      console.log(`    Contratti: ${nContratti}, Righe: ${righePerID.get(id).length}`);
    }
  }
  // FASE 3: Costruisci output
  const righeOutput = [
    headerLine
  ];
  for (const marketingId of idValidi){
    righeOutput.push(...righePerID.get(marketingId) || []);
  }
  return {
    contenuto: righeOutput.join("\n"),
    stats: {
      idValidi: idValidi.length,
      righeElaborate: righeOutput.length - 1,
      righeEsclusePerDuplicato,
      newContracts
    }
  };
}
