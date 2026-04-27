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
  let colCf = null;
  let colCountries = null;
  let colStates = null;
  let colCities = null;
  for (const col of header){
    const colLower = col.toLowerCase();
    if (colLower.includes("marketing cloud id") || colLower.includes("evar101")) {
      colMarketingId = col;
    }
    if (colLower.includes("telepedaggio") && colLower.includes("contratto") || colLower.includes("evar186")) {
      colContratto = col;
    }
    if (colLower.includes("evar149") || colLower.includes("user cf") || colLower.includes("user fiscal code")) {
      colCf = col;
    }
    if (colLower.includes("geosegmentation countries") || colLower === "countries") {
      colCountries = col;
    }
    if (colLower.includes("geosegmentation states") || colLower === "states") {
      colStates = col;
    }
    if (colLower === "cities") {
      colCities = col;
    }
  }
  if (!colMarketingId || !colContratto) {
    throw new Error(`Colonne non trovate! Disponibili: ${header.join(", ")}`);
  }
  const idxMarketingId = header.indexOf(colMarketingId);
  const idxContratto = header.indexOf(colContratto);
  const idxCf = colCf ? header.indexOf(colCf) : -1;
  const idxCountries = colCountries ? header.indexOf(colCountries) : -1;
  const idxStates = colStates ? header.indexOf(colStates) : -1;
  const idxCities = colCities ? header.indexOf(colCities) : -1;
  const idContratti = new Map();
  const righePerID = new Map();
  const righeAll = [];
  for(let i = 1; i < righe.length; i++){
    if (righe[i].trim() === "") continue;
    const row = parseCSVLine(righe[i]);
    const marketingId = row[idxMarketingId]?.trim() || "";
    const contratto = row[idxContratto]?.trim() || "";
    if (marketingId && contratto) {
      const cf = idxCf >= 0 ? (row[idxCf]?.trim() || "") : "";
      const countries = idxCountries >= 0 ? (row[idxCountries]?.trim() || "") : "";
      const states = idxStates >= 0 ? (row[idxStates]?.trim() || "") : "";
      const cities = idxCities >= 0 ? (row[idxCities]?.trim() || "") : "";
      righeAll.push({ marketingId, contratto, cf, countries, states, cities });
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
      righeElaborate: righeOutput.length - 1,
      righeAll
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
  let colCf = null;
  let colCountries = null;
  let colStates = null;
  let colCities = null;
  for (const col of header){
    const colLower = col.toLowerCase();
    if (colLower.includes("marketing cloud id") || colLower.includes("evar101")) {
      colMarketingId = col;
    }
    if (colLower.includes("telepedaggio") && colLower.includes("contratto") || colLower.includes("evar186")) {
      colContratto = col;
    }
    if (colLower.includes("evar149") || colLower.includes("user cf") || colLower.includes("user fiscal code")) {
      colCf = col;
    }
    if (colLower.includes("geosegmentation countries") || colLower === "countries") {
      colCountries = col;
    }
    if (colLower.includes("geosegmentation states") || colLower === "states") {
      colStates = col;
    }
    if (colLower === "cities") {
      colCities = col;
    }
  }
  if (!colMarketingId || !colContratto) {
    throw new Error(`Colonne non trovate! Disponibili: ${header.join(", ")}`);
  }
  const idxMarketingId = header.indexOf(colMarketingId);
  const idxContratto = header.indexOf(colContratto);
  const idxCf = colCf ? header.indexOf(colCf) : -1;
  const idxCountries = colCountries ? header.indexOf(colCountries) : -1;
  const idxStates = colStates ? header.indexOf(colStates) : -1;
  const idxCities = colCities ? header.indexOf(colCities) : -1;
  console.log(`\n✓ Colonne trovate:`);
  console.log(`  - Marketing ID: ${colMarketingId}`);
  console.log(`  - Contratto: ${colContratto}`);
  console.log(`  - CF: ${colCf || "NON TROVATA"}`);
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
  const righeAll = [];
  let righeEsclusePerDuplicato = 0;
  for(let i = 1; i < righe.length; i++){
    if (righe[i].trim() === "") continue;
    const row = parseCSVLine(righe[i]);
    const marketingId = row[idxMarketingId]?.trim() || "";
    const contratto = row[idxContratto]?.trim() || "";
    if (!marketingId || !contratto) continue;
    const cf = idxCf >= 0 ? (row[idxCf]?.trim() || "") : "";
    const countries = idxCountries >= 0 ? (row[idxCountries]?.trim() || "") : "";
    const states = idxStates >= 0 ? (row[idxStates]?.trim() || "") : "";
    const cities = idxCities >= 0 ? (row[idxCities]?.trim() || "") : "";
    // Salva SEMPRE la riga grezza in righeAll (per frodi_estrazioni)
    righeAll.push({ marketingId, contratto, cf, countries, states, cities });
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
      newContracts,
      righeAll
    }
  };
}
