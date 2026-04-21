/**
 * Utility GCS per backfill_frodi_estrazioni.
 */

export async function createSignedJWT(serviceAccount: any): Promise<string> {
  const header = { alg: "RS256", typ: "JWT" };
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: serviceAccount.client_email,
    scope: "https://www.googleapis.com/auth/devstorage.read_only",
    aud: "https://oauth2.googleapis.com/token",
    exp: now + 3600,
    iat: now,
  };
  const enc = (v: string) =>
    btoa(v).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  const encodedHeader = enc(JSON.stringify(header));
  const encodedPayload = enc(JSON.stringify(payload));
  const signatureInput = `${encodedHeader}.${encodedPayload}`;

  const pem = serviceAccount.private_key
    .replace("-----BEGIN PRIVATE KEY-----", "")
    .replace("-----END PRIVATE KEY-----", "")
    .replace(/\n/g, "");
  const bin = atob(pem);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);

  const key = await crypto.subtle.importKey(
    "pkcs8",
    bytes.buffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signatureInput),
  );
  const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${signatureInput}.${sigB64}`;
}

export async function getGcsToken(gcsKeyJson: string): Promise<string> {
  const sa = JSON.parse(gcsKeyJson);
  const jwt = await createSignedJWT(sa);
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }).toString(),
  });
  const data = await res.json();
  if (data.error) {
    throw new Error(`GCS auth: ${data.error}: ${data.error_description}`);
  }
  return data.access_token;
}

export interface GcsItem {
  name: string;
  updated: string;
}

export async function listGcsFiles(
  bucket: string,
  gcsKeyJson: string,
): Promise<GcsItem[]> {
  const token = await getGcsToken(gcsKeyJson);
  const items: GcsItem[] = [];
  let pageToken = "";
  do {
    const url =
      `https://storage.googleapis.com/storage/v1/b/${bucket}/o?pageSize=1000` +
      (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`GCS list ${res.status}`);
    const data = await res.json();
    for (const it of data.items || []) {
      items.push({ name: it.name, updated: it.updated });
    }
    pageToken = data.nextPageToken || "";
  } while (pageToken);
  return items;
}

export async function downloadGcsFile(
  bucket: string,
  name: string,
  gcsKeyJson: string,
): Promise<string> {
  const token = await getGcsToken(gcsKeyJson);
  const url =
    `https://storage.googleapis.com/storage/v1/b/${bucket}/o/${encodeURIComponent(name)}?alt=media`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`GCS download ${res.status}: ${name}`);
  return await res.text();
}
