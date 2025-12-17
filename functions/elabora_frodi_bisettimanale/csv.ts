/**
 * csv.ts - VERSIONE BI-SETTIMANALE CON CAMPI GEOGRAFICI
 *
 * Differenze rispetto all'originale:
 * - Include campi geografici nell'output (Countries, States, Cities)
 * - NO deduplicazione (ogni estrazione è indipendente)
 * - Soglia fissa >= 3 contratti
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
  contenuto: string;
  stats: {
    idValidi: number;
    righeElaborate: number;
  };
}

/**
 * Filtra CSV per bi-settimanale (7 giorni, >= 3 contratti)
 * Include campi geografici nell'output
 */
export function filtraCSVBisettimanale(
  contenutoCsv: string,
  nMinimo: number = 2 // Soglia: > 2 significa >= 3
): FiltroResult {
  console.log("🔍 Filtraggio CSV BI-SETTIMANALE (7 giorni, NO dedup)...");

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
  const idxCountries = colCountries ? header.indexOf(colCountries) : -1;
  const idxStates = colStates ? header.indexOf(colStates) : -1;
  const idxCities = colCities ? header.indexOf(colCities) : -1;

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

  // FASE 2: Filtra ID con > N_MINIMO contratti (>= 3)
  const idValidi: string[] = [];

  for (const [marketingId, contratti] of idContratti.entries()) {
    if (contratti.size > nMinimo) {
      idValidi.push(marketingId);
    }
  }

  console.log(`\n=== RISULTATO FINALE ===`);
  console.log(`ID univoci trovati: ${idContratti.size}`);
  console.log(`ID VALIDI (> ${nMinimo} contratti, ovvero >= ${nMinimo + 1}): ${idValidi.length}`);

  if (idValidi.length > 0) {
    for (const id of idValidi) {
      const nContratti = idContratti.get(id)!.size;
      console.log(`  ✓ ID: ${id}`);
      console.log(`    Contratti: ${nContratti}, Righe: ${righePerID.get(id)!.length}`);
    }
  }

  // FASE 3: Costruisci output (con header originale)
  const righeOutput = [headerLine];

  for (const marketingId of idValidi) {
    righeOutput.push(...(righePerID.get(marketingId) || []));
  }

  return {
    contenuto: righeOutput.join("\n"),
    stats: {
      idValidi: idValidi.length,
      righeElaborate: righeOutput.length - 1,
    },
  };
}
