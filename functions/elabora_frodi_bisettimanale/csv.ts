/**
 * csv.ts - PARSER BI-SETTIMANALE
 *
 * - parsaRigheCSV(): parsing puro del CSV → array di RigaNormalizzata.
 *   Usato dal nuovo flow DB-based (analisi via SQL function frodi_get_suspect_devices).
 * - filtraCSVBisettimanale(): @deprecated dal 2026-04-27.
 *   Conteneva l'analisi in-memory (count > N) + costruzione CSV output.
 *   Sostituita dalla SQL function. Lasciata per fallback rapido.
 *   TODO: rimuovere dopo 2026-05-15 se la nuova logica DB è stabile.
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

export interface RigaNormalizzata {
  marketingId: string;
  contratto: string;
  cf: string;
  countries: string;
  states: string;
  cities: string;
}

/**
 * Parser puro: estrae tutte le righe normalizzate dal CSV.
 * Nessun filtraggio, nessuna costruzione di output.
 * Usato dal flow DB-based: le righe vengono salvate in frodi_estrazioni
 * e l'analisi avviene tramite SQL function.
 */
export function parsaRigheCSV(
  contenutoCsv: string,
  canale: 'web' | 'app',
): RigaNormalizzata[] {
  console.log(`🔍 Parsing CSV (${canale.toUpperCase()})...`);

  const righe = contenutoCsv.trim().split("\n");
  console.log(`📊 Righe totali: ${righe.length}`);

  const headerLine = righe[0];
  const header = parseCSVLine(headerLine);

  let colMarketingId: string | null = null;
  let colContratto: string | null = null;
  let colCf: string | null = null;
  let colCountries: string | null = null;
  let colStates: string | null = null;
  let colCities: string | null = null;

  for (const col of header) {
    const colLower = col.toLowerCase();
    if (colLower.includes("marketing cloud id") || colLower.includes("evar101") ||
        colLower.includes("experience cloud id") || colLower.includes("ecid") || colLower.includes("evar25")) {
      colMarketingId = col;
    }
    if ((colLower.includes("telepedaggio") && colLower.includes("contratto")) ||
        colLower.includes("evar186") ||
        colLower.includes("order id") || colLower.includes("evar17")) {
      colContratto = col;
    }
    if (colLower.includes("evar149") ||
        colLower.includes("user cf") ||
        colLower.includes("user fiscal code")) {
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
    throw new Error(
      `Colonne Marketing ID o Contratto non trovate (canale=${canale})! Disponibili: ${header.join(", ")}`,
    );
  }

  console.log(`✓ Colonne (${canale}): MktId=${colMarketingId} | Ctr=${colContratto} | CF=${colCf || "NON TROVATA"}`);

  const idxMarketingId = header.indexOf(colMarketingId);
  const idxContratto = header.indexOf(colContratto);
  const idxCf = colCf ? header.indexOf(colCf) : -1;
  const idxCountries = colCountries ? header.indexOf(colCountries) : -1;
  const idxStates = colStates ? header.indexOf(colStates) : -1;
  const idxCities = colCities ? header.indexOf(colCities) : -1;

  const righeAll: RigaNormalizzata[] = [];

  for (let i = 1; i < righe.length; i++) {
    if (righe[i].trim() === "") continue;
    const row = parseCSVLine(righe[i]);
    const marketingId = row[idxMarketingId]?.trim() || "";
    const contratto = row[idxContratto]?.trim() || "";
    if (!marketingId || !contratto) continue;
    righeAll.push({
      marketingId,
      contratto,
      cf: idxCf >= 0 ? (row[idxCf]?.trim() || "") : "",
      countries: idxCountries >= 0 ? (row[idxCountries]?.trim() || "") : "",
      states: idxStates >= 0 ? (row[idxStates]?.trim() || "") : "",
      cities: idxCities >= 0 ? (row[idxCities]?.trim() || "") : "",
    });
  }

  console.log(`✓ Parsed ${righeAll.length} righe valide (${canale})`);
  return righeAll;
}

interface FiltroResult {
  contenuto: string;
  stats: {
    idValidi: number;
    righeElaborate: number;
  };
  righeAll: RigaNormalizzata[];
}

/**
 * @deprecated dal 2026-04-27 — usa parsaRigheCSV + SQL function frodi_get_suspect_devices.
 * Lasciata in piedi per fallback rapido. TODO: rimuovere dopo 2026-05-15.
 */
export function filtraCSVBisettimanale(
  contenutoCsv: string,
  nMinimo: number = 2, // Soglia: > nMinimo significa >= nMinimo+1
  canale?: 'web' | 'app'
): FiltroResult {
  console.log(`🔍 Filtraggio CSV BI-SETTIMANALE (7 giorni, NO dedup)${canale ? ` - Canale: ${canale.toUpperCase()}` : ''}...`);

  const righe = contenutoCsv.trim().split("\n");
  console.log(`📊 Righe totali: ${righe.length}`);

  const headerLine = righe[0];
  const header = parseCSVLine(headerLine);

  // Trova colonne principali
  let colMarketingId: string | null = null;
  let colContratto: string | null = null;
  let colCf: string | null = null;
  let colCountries: string | null = null;
  let colStates: string | null = null;
  let colCities: string | null = null;

  for (const col of header) {
    const colLower = col.toLowerCase();

    // Marketing ID - WEB: "Marketing Cloud ID" o "eVar101"
    //               APP: "Experience Cloud ID (ECID)" o "eVar25"
    if (colLower.includes("marketing cloud id") || colLower.includes("evar101") ||
        colLower.includes("experience cloud id") || colLower.includes("ecid") || colLower.includes("evar25")) {
      colMarketingId = col;
    }

    // Contratto - WEB: "Telepedaggio Contratto" o "eVar186"
    //             APP: "Order ID" o "eVar17"
    if ((colLower.includes("telepedaggio") && colLower.includes("contratto")) ||
        colLower.includes("evar186") ||
        colLower.includes("order id") || colLower.includes("evar17")) {
      colContratto = col;
    }

    // CF - APP: "User CF (eVar149)" / WEB: "User Fiscal Code (eVar149)"
    if (colLower.includes("evar149") ||
        colLower.includes("user cf") ||
        colLower.includes("user fiscal code")) {
      colCf = col;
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
  console.log(`  - CF: ${colCf || "NON TROVATA"}`);
  console.log(`  - Countries: ${colCountries || "NON TROVATA"}`);
  console.log(`  - States: ${colStates || "NON TROVATA"}`);
  console.log(`  - Cities: ${colCities || "NON TROVATA"}`);

  const idxMarketingId = header.indexOf(colMarketingId);
  const idxContratto = header.indexOf(colContratto);
  const idxCf = colCf ? header.indexOf(colCf) : -1;
  const idxCountries = colCountries ? header.indexOf(colCountries) : -1;
  const idxStates = colStates ? header.indexOf(colStates) : -1;
  const idxCities = colCities ? header.indexOf(colCities) : -1;

  // Mappa: marketingId -> Set di contratti
  const idContratti = new Map<string, Set<string>>();
  // Mappa: marketingId -> array di righe normalizzate (oggetti con valori estratti)
  const righePerID = new Map<string, RigaNormalizzata[]>();
  // Flat array con TUTTE le righe (usato per persistere in frodi_estrazioni)
  const righeAll: RigaNormalizzata[] = [];

  // FASE 1: Raggruppa per marketing ID
  for (let i = 1; i < righe.length; i++) {
    if (righe[i].trim() === "") continue;

    const row = parseCSVLine(righe[i]);
    const marketingId = row[idxMarketingId]?.trim() || "";
    const contratto = row[idxContratto]?.trim() || "";
    const cf = idxCf >= 0 ? (row[idxCf]?.trim() || "") : "";
    const countries = idxCountries >= 0 ? (row[idxCountries]?.trim() || "") : "";
    const states = idxStates >= 0 ? (row[idxStates]?.trim() || "") : "";
    const cities = idxCities >= 0 ? (row[idxCities]?.trim() || "") : "";

    if (marketingId && contratto) {
      const normalizzata: RigaNormalizzata = { marketingId, contratto, cf, countries, states, cities };
      righeAll.push(normalizzata);

      if (!idContratti.has(marketingId)) {
        idContratti.set(marketingId, new Set());
        righePerID.set(marketingId, []);
      }

      idContratti.get(marketingId)!.add(contratto);
      righePerID.get(marketingId)!.push(normalizzata);
    }
  }

  // FASE 2: Filtra ID con > nMinimo contratti (>= nMinimo+1)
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

  // FASE 3: Costruisci output con header normalizzati (formato WEB)
  // Header standard: Marketing Cloud ID, Telepedaggio Contratto, Canale (se specificato), Countries, States, Cities
  const headerStandard = canale
    ? `"Marketing Cloud ID","Telepedaggio Contratto","Canale","GeoSegmentation Countries","GeoSegmentation States","Cities"`
    : `"Marketing Cloud ID","Telepedaggio Contratto","GeoSegmentation Countries","GeoSegmentation States","Cities"`;

  const righeOutput = [headerStandard];

  for (const marketingId of idValidi) {
    const righeMarketingId = righePerID.get(marketingId) || [];
    for (const riga of righeMarketingId) {
      // Escape valori per CSV (aggiungi virgolette e raddoppia eventuali virgolette interne)
      const escapeCSV = (val: string) => `"${val.replace(/"/g, '""')}"`;
      // Normalizza contratto: sempre UPPERCASE
      const contrattoNormalizzato = riga.contratto.toUpperCase();

      if (canale) {
        righeOutput.push(
          `${escapeCSV(riga.marketingId)},${escapeCSV(contrattoNormalizzato)},${escapeCSV(canale)},${escapeCSV(riga.countries)},${escapeCSV(riga.states)},${escapeCSV(riga.cities)}`
        );
      } else {
        righeOutput.push(
          `${escapeCSV(riga.marketingId)},${escapeCSV(contrattoNormalizzato)},${escapeCSV(riga.countries)},${escapeCSV(riga.states)},${escapeCSV(riga.cities)}`
        );
      }
    }
  }

  return {
    contenuto: righeOutput.join("\n"),
    stats: {
      idValidi: idValidi.length,
      righeElaborate: righeOutput.length - 1,
    },
    righeAll,
  };
}
