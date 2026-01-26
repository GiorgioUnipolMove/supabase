/**
 * Crea JWT firmato per GCS
 */ export async function createSignedJWT(serviceAccount) {
  const header = {
    alg: "RS256",
    typ: "JWT"
  };
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: serviceAccount.client_email,
    scope: "https://www.googleapis.com/auth/devstorage.read_write",
    aud: "https://oauth2.googleapis.com/token",
    exp: now + 3600,
    iat: now
  };
  const encodedHeader = btoa(JSON.stringify(header)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  const encodedPayload = btoa(JSON.stringify(payload)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  const signatureInput = `${encodedHeader}.${encodedPayload}`;
  const privateKeyPem = serviceAccount.private_key;
  const binaryString = atob(privateKeyPem.replace("-----BEGIN PRIVATE KEY-----", "").replace("-----END PRIVATE KEY-----", "").replace(/\n/g, ""));
  const bytes = new Uint8Array(binaryString.length);
  for(let i = 0; i < binaryString.length; i++){
    bytes[i] = binaryString.charCodeAt(i);
  }
  const key = await crypto.subtle.importKey("pkcs8", bytes.buffer, {
    name: "RSASSA-PKCS1-v1_5",
    hash: "SHA-256"
  }, false, [
    "sign"
  ]);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(signatureInput));
  const signatureBase64 = btoa(String.fromCharCode(...new Uint8Array(signature))).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${signatureInput}.${signatureBase64}`;
}
/**
 * Ottiene access token da GCS
 */ export async function getGCSAccessToken(gcsKeyJson) {
  try {
    const serviceAccount = JSON.parse(gcsKeyJson);
    const jwt = await createSignedJWT(serviceAccount);
    const response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwt
      }).toString()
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
 * Trova il file CSV più recente (escludi output)
 */ export async function trovaCsvPiuRecente(bucket, gcsKeyJson) {
  try {
    console.log(`📁 Ricerca file CSV nel bucket: ${bucket}`);
    const token = await getGCSAccessToken(gcsKeyJson);
    const url = `https://storage.googleapis.com/storage/v1/b/${bucket}/o?pageSize=1000`;
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`
      }
    });
    if (!response.ok) {
      throw new Error(`GCS error ${response.status}`);
    }
    const data = await response.json();
    if (!data.items || data.items.length === 0) {
      throw new Error("Nessun file nel bucket");
    }
    const csvFiles = data.items.filter((item)=>item.name.toLowerCase().endsWith(".csv") && item.name.startsWith("input_7days_") && !item.name.startsWith("output_filtrato") && !item.name.startsWith("output_bisettimanale") && !item.name.startsWith("output_storico") && !item.name.toUpperCase().includes("STORICO")).sort((a, b)=>new Date(b.updated).getTime() - new Date(a.updated).getTime());
    if (csvFiles.length === 0) {
      throw new Error("Nessun file CSV bi-settimanale trovato. Assicurati che il file inizi con 'input_7days_' (es: input_7days_20251203-20251209.csv)");
    }
    const file = csvFiles[0].name;
    console.log(`✓ File trovato: ${file}`);
    return file;
  } catch (error) {
    console.error("❌ Errore ricerca file:", error);
    throw error;
  }
}

/**
 * Trova il file CSV più recente per un canale specifico (web o app)
 */ export async function trovaCsvPerCanale(bucket: string, gcsKeyJson: string, canale: 'web' | 'app'): Promise<string | null> {
  try {
    const prefisso = `input_7days_${canale}_`;
    console.log(`📁 Ricerca file CSV ${canale.toUpperCase()} nel bucket: ${bucket} (prefisso: ${prefisso})`);
    const token = await getGCSAccessToken(gcsKeyJson);
    const url = `https://storage.googleapis.com/storage/v1/b/${bucket}/o?pageSize=1000`;
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`
      }
    });
    if (!response.ok) {
      throw new Error(`GCS error ${response.status}`);
    }
    const data = await response.json();
    if (!data.items || data.items.length === 0) {
      console.log(`⚠️ Nessun file nel bucket per canale ${canale}`);
      return null;
    }
    const csvFiles = data.items.filter((item: { name: string; updated: string })=>
      item.name.toLowerCase().endsWith(".csv") &&
      item.name.startsWith(prefisso) &&
      !item.name.startsWith("output_")
    ).sort((a: { updated: string }, b: { updated: string })=>new Date(b.updated).getTime() - new Date(a.updated).getTime());
    if (csvFiles.length === 0) {
      console.log(`⚠️ Nessun file CSV trovato per canale ${canale} (cercato prefisso: ${prefisso})`);
      return null;
    }
    const file = csvFiles[0].name;
    console.log(`✓ File ${canale.toUpperCase()} trovato: ${file}`);
    return file;
  } catch (error) {
    console.error(`❌ Errore ricerca file ${canale}:`, error);
    throw error;
  }
}
/**
 * Legge file da GCS
 */ export async function leggiDaGCS(bucket, fileName, gcsKeyJson) {
  try {
    console.log(`📖 Lettura file: ${fileName}`);
    const token = await getGCSAccessToken(gcsKeyJson);
    const url = `https://storage.googleapis.com/storage/v1/b/${bucket}/o/${encodeURIComponent(fileName)}?alt=media`;
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`
      }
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
