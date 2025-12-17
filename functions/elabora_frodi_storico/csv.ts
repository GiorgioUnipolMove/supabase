/**
 * csv.ts - VERSIONE STORICA per 1-2 CONTRATTI
 *
 * Filtra device che hanno sottoscritto SOLO 1 o 2 contratti
 * Include campi geografici nell'output
 */

export function parseCSVLine(line: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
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

  return result.map((c) => {
    if (c.startsWith('"') && c.endsWith('"')) {
      return c.slice(1, -1);
    }
    return c;
  });
}

interface FiltroResult {
  righe: string[];  // Array invece di string concatenata!
  stats: {
    idValidi: number;
    righeElaborate: number;
  };
}

/**
 * Filtra CSV per STORICO (1-2 contratti)
 * Opposto della logica normale: restituisce SOLO device con 1 o 2 contratti
 */
export function filtraCSVStorico(contenutoCsv: string): FiltroResult {
  console.log("🔍 Filtraggio CSV STORICO (1-2 contratti)...");

  const righe = contenutoCsv.trim().split("\n");
  console.log(`📊 Righe totali: ${righe.length}`);

  const headerLine = righe[0];
  const header = parseCSVLine(headerLine);

  // Trova colonne principali
  let colMarketingId: string | null = null;
  let colContratto: string | null = null;
  let colCountries: string | null = null;
  let colStates: string | null = null;
  let colCities: string | null = null;

  for (const col of header) {
    const colLower = col.toLowerCase();

    // Marketing ID
    if (colLower.includes("marketing cloud id") || colLower.includes("evar101")) {
      colMarketingId = col;
    }

    // Contratto
    if ((colLower.includes("telepedaggio") && colLower.includes("contratto")) ||
        colLower.includes("evar186")) {
      colContratto = col;
    }

    // Campi geografici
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
    throw new Error(
      `Colonne Marketing ID o Contratto non trovate! Disponibili: ${header.join(", ")}`
    );
  }

  console.log(`\n✓ Colonne trovate:`);
  console.log(`  - Marketing ID: ${colMarketingId}`);
  console.log(`  - Contratto: ${colContratto}`);
  console.log(`  - Countries: ${colCountries || "NON TROVATA"}`);
  console.log(`  - States: ${colStates || "NON TROVATA"}`);
  console.log(`  - Cities: ${colCities || "NON TROVATA"}`);

  const idxMarketingId = header.indexOf(colMarketingId);
  const idxContratto = header.indexOf(colContratto);

  // Mappa: marketingId -> Set di contratti
  const idContratti = new Map<string, Set<string>>();
  // Mappa: marketingId -> array di righe CSV
  const righePerID = new Map<string, string[]>();

  // FASE 1: Raggruppa per marketing ID
  for (let i = 1; i < righe.length; i++) {
    if (righe[i].trim() === "") continue;

    const row = parseCSVLine(righe[i]);
    const marketingId = row[idxMarketingId]?.trim() || "";
    const contratto = row[idxContratto]?.trim() || "";

    if (marketingId && contratto) {
      if (!idContratti.has(marketingId)) {
        idContratti.set(marketingId, new Set());
        righePerID.set(marketingId, []);
      }

      idContratti.get(marketingId)!.add(contratto);
      righePerID.get(marketingId)!.push(righe[i]);
    }
  }

  // FASE 2: Filtra ID con 1 o 2 contratti (OPPOSTO della logica normale)
  const idValidi: string[] = [];

  for (const [marketingId, contratti] of idContratti.entries()) {
    const numContratti = contratti.size;

    // FILTRA SOLO 1 o 2 contratti
    if (numContratti === 1 || numContratti === 2) {
      idValidi.push(marketingId);
    }
  }

  console.log(`\n=== RISULTATO FINALE ===`);
  console.log(`ID univoci trovati: ${idContratti.size}`);
  console.log(`ID VALIDI (1-2 contratti): ${idValidi.length}`);

  if (idValidi.length > 0) {
    // Statistiche per debug
    let totale1Contratto = 0;
    let totale2Contratti = 0;

    for (const id of idValidi) {
      const nContratti = idContratti.get(id)!.size;
      if (nContratti === 1) totale1Contratto++;
      if (nContratti === 2) totale2Contratti++;
    }

    console.log(`  ✓ Device con 1 contratto: ${totale1Contratto}`);
    console.log(`  ✓ Device con 2 contratti: ${totale2Contratti}`);
  }

  // FASE 3: Costruisci output (con header originale)
  const righeOutput = [headerLine];

  for (const marketingId of idValidi) {
    righeOutput.push(...(righePerID.get(marketingId) || []));
  }

  console.log(`\n📄 Righe output (incluso header): ${righeOutput.length}`);

  return {
    righe: righeOutput,  // Ritorna array, NON stringa!
    stats: {
      idValidi: idValidi.length,
      righeElaborate: righeOutput.length - 1,
    },
  };
}
