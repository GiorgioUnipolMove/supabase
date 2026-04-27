/**
 * Parser CSV minimale per backfill: estrae (marketing_id, contratto, geo_*) da
 * file input_7days_*, input daily, ecc.
 */

export function parseCSVLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    const n = line[i + 1];
    if (c === '"') {
      if (n === '"') {
        cur += '"';
        i++;
      } else {
        inQ = !inQ;
      }
    } else if (c === "," && !inQ) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += c;
    }
  }
  if (cur) out.push(cur.trim());
  return out.map((c) =>
    c.startsWith('"') && c.endsWith('"') ? c.slice(1, -1) : c
  );
}

export interface ParsedRow {
  marketingId: string;
  contratto: string;
  cf: string;
  countries: string;
  states: string;
  cities: string;
}

export function extractRowsFromCsv(csv: string): ParsedRow[] {
  const lines = csv.trim().split("\n");
  if (lines.length < 2) return [];
  const header = parseCSVLine(lines[0]);

  let iMkt = -1, iCtr = -1, iCf = -1, iCountries = -1, iStates = -1, iCities = -1;
  header.forEach((col, idx) => {
    const cl = col.toLowerCase();
    if (
      iMkt === -1 && (
        cl.includes("marketing cloud id") || cl.includes("evar101") ||
        cl.includes("experience cloud id") || cl.includes("ecid") ||
        cl.includes("evar25")
      )
    ) iMkt = idx;
    if (
      iCtr === -1 && (
        (cl.includes("telepedaggio") && cl.includes("contratto")) ||
        cl.includes("evar186") ||
        cl.includes("order id") || cl.includes("evar17")
      )
    ) iCtr = idx;
    if (
      iCf === -1 && (
        cl.includes("evar149") ||
        cl.includes("user cf") ||
        cl.includes("user fiscal code")
      )
    ) iCf = idx;
    if (
      iCountries === -1 &&
      (cl.includes("geosegmentation countries") || cl === "countries")
    ) iCountries = idx;
    if (
      iStates === -1 &&
      (cl.includes("geosegmentation states") || cl === "states")
    ) iStates = idx;
    if (iCities === -1 && cl === "cities") iCities = idx;
  });

  if (iMkt === -1 || iCtr === -1) {
    throw new Error(
      `Colonne Marketing ID o Contratto non trovate: ${header.join(", ")}`,
    );
  }

  const rows: ParsedRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const row = parseCSVLine(lines[i]);
    const marketingId = (row[iMkt] || "").trim();
    const contratto = (row[iCtr] || "").trim();
    if (!marketingId || !contratto) continue;
    rows.push({
      marketingId,
      contratto,
      cf: iCf >= 0 ? (row[iCf] || "").trim() : "",
      countries: iCountries >= 0 ? (row[iCountries] || "").trim() : "",
      states: iStates >= 0 ? (row[iStates] || "").trim() : "",
      cities: iCities >= 0 ? (row[iCities] || "").trim() : "",
    });
  }
  return rows;
}
