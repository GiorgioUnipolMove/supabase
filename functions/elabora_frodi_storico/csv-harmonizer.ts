/**
 * CSV Harmonization Module
 *
 * Handles format differences between web and mobile app CSV files.
 * Maps different column names to a unified schema.
 */

export type DataSource = 'web' | 'mobile_app';

export interface ColumnIndexes {
  idxMarketingId: number;
  idxContratto: number;
  idxCountries: number;
  idxStates: number;
  idxCities: number;
}

/**
 * Detects the data source from the filename
 *
 * @param filename - Input filename (e.g., "input_STORICO_App_20240101-20251209.csv")
 * @returns 'mobile_app' if filename contains 'App' or 'app', otherwise 'web'
 */
export function detectSource(filename: string): DataSource {
  const filenameLower = filename.toLowerCase();

  // Check for app indicators in filename
  if (filenameLower.includes('_app_') || filenameLower.includes('_app.') || filenameLower.includes('mobile')) {
    console.log(`✓ Detected source: MOBILE_APP (from filename: ${filename})`);
    return 'mobile_app';
  }

  console.log(`✓ Detected source: WEB (from filename: ${filename})`);
  return 'web';
}

/**
 * Finds column indexes in the CSV header, handling different naming conventions
 *
 * @param header - Array of column names from CSV header
 * @param source - Data source (web or mobile_app)
 * @returns Object with column indexes
 * @throws Error if required columns are not found
 */
export function findColumnIndexes(header: string[], source: DataSource): ColumnIndexes {
  console.log(`\n🔍 Finding columns for source: ${source.toUpperCase()}`);
  console.log(`Available columns (${header.length}): ${header.join(', ')}`);

  const idxMarketingId = findMarketingIdColumn(header, source);
  const idxContratto = findContrattoColumn(header, source);
  const idxCountries = findCountriesColumn(header, source);
  const idxStates = findStatesColumn(header, source);
  const idxCities = findCitiesColumn(header, source);

  console.log(`\n✓ Columns mapped:`);
  console.log(`  - Marketing ID: ${header[idxMarketingId]} (index ${idxMarketingId})`);
  console.log(`  - Contratto: ${header[idxContratto]} (index ${idxContratto})`);
  console.log(`  - Countries: ${idxCountries >= 0 ? `${header[idxCountries]} (index ${idxCountries})` : 'NOT FOUND'}`);
  console.log(`  - States: ${idxStates >= 0 ? `${header[idxStates]} (index ${idxStates})` : 'NOT FOUND'}`);
  console.log(`  - Cities: ${idxCities >= 0 ? `${header[idxCities]} (index ${idxCities})` : 'NOT FOUND'}`);

  return { idxMarketingId, idxContratto, idxCountries, idxStates, idxCities };
}

/**
 * Finds the Marketing ID column
 */
function findMarketingIdColumn(header: string[], source: DataSource): number {
  const patterns = source === 'web'
    ? [
        // Web app patterns
        (col: string) => col.toLowerCase().includes('marketing cloud id'),
        (col: string) => col.toLowerCase().includes('evar101'),
      ]
    : [
        // Mobile app patterns
        // App uses: "Experience Cloud ID (ECID) (eVar25) (evar25)"
        (col: string) => col.toLowerCase().includes('experience cloud id'),
        (col: string) => col.toLowerCase().includes('ecid'),
        (col: string) => col.toLowerCase().includes('evar25'),
      ];

  for (const pattern of patterns) {
    const idx = header.findIndex(pattern);
    if (idx >= 0) return idx;
  }

  throw new Error(
    `Marketing ID column not found! Available columns: ${header.join(', ')}\n` +
    `Expected patterns for ${source}: ${source === 'web' ? 'marketing cloud id, evar101' : 'experience cloud id, ecid, evar25'}`
  );
}

/**
 * Finds the Contract column
 */
function findContrattoColumn(header: string[], source: DataSource): number {
  const patterns = source === 'web'
    ? [
        // Web app patterns
        (col: string) => col.toLowerCase().includes('telepedaggio') && col.toLowerCase().includes('contratto'),
        (col: string) => col.toLowerCase().includes('evar186'),
      ]
    : [
        // Mobile app patterns
        // App uses: "Order ID (eVar17) (evar17)"
        (col: string) => col.toLowerCase().includes('order id'),
        (col: string) => col.toLowerCase().includes('evar17'),
      ];

  for (const pattern of patterns) {
    const idx = header.findIndex(pattern);
    if (idx >= 0) return idx;
  }

  throw new Error(
    `Contract column not found! Available columns: ${header.join(', ')}\n` +
    `Expected patterns for ${source}: ${source === 'web' ? 'telepedaggio contratto, evar186' : 'order id, evar17'}`
  );
}

/**
 * Finds the Countries column (optional)
 */
function findCountriesColumn(header: string[], source: DataSource): number {
  const patterns = [
    (col: string) => col.toLowerCase().includes('geosegmentation countries'),
    (col: string) => col.toLowerCase() === 'countries',
    (col: string) => col.toLowerCase() === 'country',
  ];

  for (const pattern of patterns) {
    const idx = header.findIndex(pattern);
    if (idx >= 0) return idx;
  }

  return -1; // Optional field
}

/**
 * Finds the States column (optional)
 */
function findStatesColumn(header: string[], source: DataSource): number {
  const patterns = [
    (col: string) => col.toLowerCase().includes('geosegmentation states'),
    (col: string) => col.toLowerCase() === 'states',
    (col: string) => col.toLowerCase() === 'state',
  ];

  for (const pattern of patterns) {
    const idx = header.findIndex(pattern);
    if (idx >= 0) return idx;
  }

  return -1; // Optional field
}

/**
 * Finds the Cities column (optional)
 */
function findCitiesColumn(header: string[], source: DataSource): number {
  const patterns = [
    (col: string) => col.toLowerCase() === 'cities',
    (col: string) => col.toLowerCase() === 'city',
  ];

  for (const pattern of patterns) {
    const idx = header.findIndex(pattern);
    if (idx >= 0) return idx;
  }

  return -1; // Optional field
}

/**
 * Gets a human-readable label for the source
 */
export function getSourceLabel(source: DataSource): string {
  return source === 'mobile_app' ? 'Mobile App' : 'Web';
}
