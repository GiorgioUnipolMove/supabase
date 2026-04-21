/**
 * gcs.ts - VERSIONE STORICA
 *
 * Include funzioni per recuperare TUTTI i file CSV da gennaio 2024 ad oggi
 */

/**
 * Crea JWT firmato per GCS
 */
export async function createSignedJWT(serviceAccount: any) {
  const header = { alg: "RS256", typ: "JWT" };
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: serviceAccount.client_email,
    scope: "https://www.googleapis.com/auth/devstorage.read_write",
    aud: "https://oauth2.googleapis.com/token",
    exp: now + 3600,
    iat: now,
  };

  const encodedHeader = btoa(JSON.stringify(header))
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
  const encodedPayload = btoa(JSON.stringify(payload))
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");

  const signatureInput = `${encodedHeader}.${encodedPayload}`;

  const privateKeyPem = serviceAccount.private_key;
  const binaryString = atob(
    privateKeyPem
      .replace("-----BEGIN PRIVATE KEY-----", "")
      .replace("-----END PRIVATE KEY-----", "")
      .replace(/\n/g, "")
  );

  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }

  const key = await crypto.subtle.importKey(
    "pkcs8",
    bytes.buffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signatureInput)
  );

  const signatureBase64 = btoa(String.fromCharCode(...new Uint8Array(signature)))
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");

  return `${signatureInput}.${signatureBase64}`;
}

/**
 * Ottiene access token da GCS
 */
export async function getGCSAccessToken(gcsKeyJson: string): Promise<string> {
  try {
    const serviceAccount = JSON.parse(gcsKeyJson);
    const jwt = await createSignedJWT(serviceAccount);

    const response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwt,
      }).toString(),
    });

    const data = await response.json();
    if (data.error) {
      throw new Error(`${data.error}: ${data.error_description}`);
    }

    return data.access_token;
  } catch (error) {
    console.error("❌ Errore autenticazione GCS:", error);
    throw error;
  }
}

/**
 * Trova TUTTI i file CSV nel bucket (da gennaio 2024 ad oggi)
 */
export async function trovaTuttiCsvStorici(
  bucket: string,
  gcsKeyJson: string,
  dataInizio: Date = new Date("2024-01-01")
): Promise<string[]> {
  try {
    console.log(`📁 Ricerca file CSV STORICI nel bucket: ${bucket}`);
    console.log(`📅 Da: ${dataInizio.toISOString().split("T")[0]} ad oggi`);

    const token = await getGCSAccessToken(gcsKeyJson);
    const url = `https://storage.googleapis.com/storage/v1/b/${bucket}/o?pageSize=1000`;

    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
      throw new Error(`GCS error ${response.status}`);
    }

    const data = await response.json();

    if (!data.items || data.items.length === 0) {
      throw new Error("Nessun file nel bucket");
    }

    // Filtra file CSV (escludi output)
    const csvFiles = data.items
      .filter(
        (item: any) =>
          item.name.toLowerCase().endsWith(".csv") &&
          !item.name.startsWith("output_filtrato") &&
          !item.name.startsWith("output_bisettimanale") &&
          !item.name.startsWith("output_storico")
      )
      .filter((item: any) => {
        // Filtra per data (>= gennaio 2024)
        const fileDate = new Date(item.updated);
        return fileDate >= dataInizio;
      })
      .map((item: any) => item.name);

    console.log(`✓ File CSV trovati: ${csvFiles.length}`);

    if (csvFiles.length === 0) {
      throw new Error("Nessun file CSV trovato nel periodo specificato");
    }

    // Log primi e ultimi file per debug
    if (csvFiles.length > 5) {
      console.log(`  Primi 3 file: ${csvFiles.slice(0, 3).join(", ")}`);
      console.log(`  Ultimi 3 file: ${csvFiles.slice(-3).join(", ")}`);
    } else {
      console.log(`  File: ${csvFiles.join(", ")}`);
    }

    return csvFiles;
  } catch (error) {
    console.error("❌ Errore ricerca file storici:", error);
    throw error;
  }
}

/**
 * Legge file da GCS
 */
export async function leggiDaGCS(
  bucket: string,
  fileName: string,
  gcsKeyJson: string
): Promise<string> {
  try {
    console.log(`📖 Lettura file: ${fileName}`);

    const token = await getGCSAccessToken(gcsKeyJson);
    const url = `https://storage.googleapis.com/storage/v1/b/${bucket}/o/${encodeURIComponent(
      fileName
    )}?alt=media`;

    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
      throw new Error(`GCS error ${response.status}`);
    }

    const text = await response.text();
    console.log(`✓ File letto: ${text.length} caratteri`);

    return text;
  } catch (error) {
    console.error("❌ Errore lettura:", error);
    throw error;
  }
}

/**
 * Cerca file storico (CSV o ZIP) con fallback intelligente
 * @param bucket - GCS bucket name
 * @param gcsKeyJson - GCS service account JSON
 * @param source - Optional source filter: 'web' or 'mobile_app'
 */
export async function trovaFileStorico(
  bucket: string,
  gcsKeyJson: string,
  source?: 'web' | 'mobile_app'
): Promise<{
  tipo: "csv" | "zip";
  file: string;
  updated: string | null;
  size: number | null;
  generation: string | null;
  etag: string | null;
}> {
  try {
    console.log(`📁 Ricerca file STORICO nel bucket: ${bucket}`);
    if (source) {
      console.log(`🎯 Filtro per source: ${source}`);
    }
    console.log(`ℹ️ Priorità: CSV → ZIP`);

    const token = await getGCSAccessToken(gcsKeyJson);
    const url = `https://storage.googleapis.com/storage/v1/b/${bucket}/o?pageSize=1000`;

    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
      throw new Error(`GCS error ${response.status}`);
    }

    const data = await response.json();

    if (!data.items || data.items.length === 0) {
      throw new Error("Nessun file nel bucket");
    }

    // Helper function to check if filename matches source
    const matchesSource = (filename: string): boolean => {
      if (!source) return true; // No filter, accept all
      const hasApp = filename.toLowerCase().includes('app') || filename.toLowerCase().includes('_app_');
      return source === 'mobile_app' ? hasApp : !hasApp;
    };

    // 1. PRIORITÀ: Cerca file CSV con "STORICO"
    const csvFiles = data.items
      .filter(
        (item: any) =>
          item.name.toLowerCase().endsWith(".csv") &&
          !item.name.startsWith("output_") &&
          item.name.toUpperCase().includes("STORICO") &&
          matchesSource(item.name)
      )
      .sort(
        (a: any, b: any) =>
          new Date(b.updated).getTime() - new Date(a.updated).getTime()
      );

    if (csvFiles.length > 0) {
      const latest = csvFiles[0];
      const file = latest.name;
      console.log(`✓ File CSV STORICO trovato (più recente): ${file}`);
      return {
        tipo: "csv",
        file,
        updated: latest.updated ?? null,
        size: latest.size ? Number(latest.size) : null,
        generation: latest.generation ?? null,
        etag: latest.etag ?? null,
      };
    }

    // 2. FALLBACK: Cerca file ZIP con "STORICO"
    console.log(`⚠️ Nessun CSV trovato, cerco file ZIP...`);

    const zipFiles = data.items
      .filter(
        (item: any) =>
          item.name.toLowerCase().endsWith(".zip") &&
          item.name.toUpperCase().includes("STORICO") &&
          matchesSource(item.name)
      )
      .sort(
        (a: any, b: any) =>
          new Date(b.updated).getTime() - new Date(a.updated).getTime()
      );

    if (zipFiles.length > 0) {
      const latest = zipFiles[0];
      const file = latest.name;
      console.log(`✓ File ZIP STORICO trovato (più recente): ${file}`);
      console.log(`ℹ️ Il file verrà scompattato automaticamente`);
      return {
        tipo: "zip",
        file,
        updated: latest.updated ?? null,
        size: latest.size ? Number(latest.size) : null,
        generation: latest.generation ?? null,
        etag: latest.etag ?? null,
      };
    }

    // 3. Nessun file trovato
    const sourceMsg = source ? ` per source '${source}'` : '';
    throw new Error(
      `Nessun file STORICO trovato${sourceMsg} (né CSV né ZIP). Assicurati che il file contenga 'STORICO' nel nome${source === 'mobile_app' ? " e 'App'" : source === 'web' ? " (senza 'App')" : ""} (es: input_STORICO${source === 'mobile_app' ? '_App' : ''}_20240101_20241210.csv o .zip)`
    );
  } catch (error) {
    console.error("❌ Errore ricerca file:", error);
    throw error;
  }
}

/**
 * Scarica file da GCS (bytes)
 */
export async function scaricaFileBinario(
  bucket: string,
  fileName: string,
  gcsKeyJson: string
): Promise<Uint8Array> {
  try {
    console.log(`📥 Download file: ${fileName}`);

    const token = await getGCSAccessToken(gcsKeyJson);
    const url = `https://storage.googleapis.com/storage/v1/b/${bucket}/o/${encodeURIComponent(
      fileName
    )}?alt=media`;

    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
      throw new Error(`GCS download error ${response.status}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    const sizeMB = (arrayBuffer.byteLength / 1024 / 1024).toFixed(2);
    console.log(`✓ Download completato: ${sizeMB} MB`);

    return new Uint8Array(arrayBuffer);
  } catch (error) {
    console.error("❌ Errore download:", error);
    throw error;
  }
}
