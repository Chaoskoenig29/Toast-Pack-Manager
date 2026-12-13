const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 24 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
let tokenCache = null;

function response(body, status = 200, headers = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...headers },
  });
}

function cors(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((item) => item.trim()).filter(Boolean);
  return allowed.includes(origin) ? { 'access-control-allow-origin': origin, 'vary': 'Origin' } : {};
}

function withCors(result, request, env) {
  const headers = new Headers(result.headers);
  for (const [key, value] of Object.entries(cors(request, env))) headers.set(key, value);
  headers.set('access-control-allow-headers', 'content-type');
  headers.set('access-control-allow-methods', 'GET,POST,PUT,DELETE,OPTIONS');
  return new Response(result.body, { status: result.status, headers });
}

function base64ToBytes(value) {
  const normalized = String(value).replace(/^data:[^,]+,/, '').replace(/\s/g, '');
  const binary = atob(normalized);
  if (binary.length > MAX_ARCHIVE_BYTES) throw new Error('Archive is too large.');
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

function bytesToText(bytes) { return decoder.decode(bytes); }
function textToBytes(text) { return encoder.encode(text); }
function base64ToText(value) { return bytesToText(Uint8Array.from(atob(value.replace(/\\s/g, '')), (char) => char.charCodeAt(0))); }

function pemToBytes(pem) {
  const value = String(pem).replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '');
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

async function githubAppJwt(env) {
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToBytes(env.GITHUB_APP_PRIVATE_KEY),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const now = Math.floor(Date.now() / 1000);
  const encode = (value) => btoa(unescape(encodeURIComponent(JSON.stringify(value)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const header = encode({ alg: 'RS256', typ: 'JWT' });
  const payload = encode({ iat: now - 60, exp: now + 540, iss: String(env.GITHUB_APP_ID) });
  const signature = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, textToBytes(header + '.' + payload)));
  const signatureBase64 = btoa(String.fromCharCode(...signature)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return header + '.' + payload + '.' + signatureBase64;
}

async function installationToken(env) {
  if (env.GITHUB_TOKEN) return String(env.GITHUB_TOKEN);
  if (tokenCache && tokenCache.expiresAt > Date.now() + 60_000) return tokenCache.value;
  const jwt = await githubAppJwt(env);
  const result = await fetch('https://api.github.com/app/installations/' + encodeURIComponent(env.GITHUB_INSTALLATION_ID) + '/access_tokens', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + jwt, accept: 'application/vnd.github+json', 'user-agent': 'ToastBridge' },
  });
  if (!result.ok) throw new Error('GitHub installation token konnte nicht erzeugt werden.');
  const data = await result.json();
  tokenCache = { value: data.token, expiresAt: Date.parse(data.expires_at) || Date.now() + 3_000_000 };
  return tokenCache.value;
}

async function github(path, options, env) {
  const token = await installationToken(env);
  const result = await fetch('https://api.github.com/repos/' + env.GITHUB_OWNER + '/' + env.GITHUB_REPO + path, {
    ...options,
    headers: { accept: 'application/vnd.github+json', authorization: 'Bearer ' + token, 'user-agent': 'ToastBridge', ...(options?.headers || {}) },
  });
  if (!result.ok) throw new Error('GitHub-Anfrage fehlgeschlagen (' + result.status + ').');
  return result;
}

async function verifyCredentials(credentials, env) {
  if (!env.IDENTITY_VERIFY_URL) throw new Error('ToastBridge identity verifier is not configured.');
  if (!credentials?.playerId || !credentials?.token) throw new Error('Toast-Flipper-Anmeldung fehlt.');
  if (!/^steam:\\d{5,20}$/.test(String(credentials.playerId))) throw new Error('Veröffentlichungen sind nur mit verifizierter Steam-Identität möglich.');
  const verifyUrl = String(env.IDENTITY_VERIFY_URL).replace(/\\/$/, '');
  const check = await fetch(verifyUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ playerId: credentials.playerId, token: credentials.token }),
  });
  if (!check.ok) throw new Error('Toast-Flipper-Identität konnte nicht bestätigt werden.');
  const identity = await check.json();
  const steamId = String(identity.steamId || identity.playerId || credentials.playerId);
  if (identity.platform && identity.platform !== 'steam') throw new Error('Veröffentlichungen sind nur mit verifizierter Steam-Identität möglich.');
  if (!/^steam:\\d{5,20}$/.test(steamId)) throw new Error('Toast-Flipper-Identität konnte nicht als Steam-Konto bestätigt werden.');
  return { steamId, name: String(identity.name || 'Steam User') };
}

async function verifiedIdentity(request, env) {
  return verifyCredentials((await request.json())?.credentials, env);
}

function findEndOfCentralDirectory(bytes) {
  for (let index = bytes.length - 22; index >= Math.max(0, bytes.length - 65557); index--) {
    if (new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(index, true) === 0x06054b50) return index;
  }
  throw new Error('Ungültiges ZIP-Archiv.');
}

async function readZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEndOfCentralDirectory(bytes);
  const count = view.getUint16(eocd + 10, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  const files = [];
  let cursor = centralOffset;
  for (let index = 0; index < count; index++) {
    if (view.getUint32(cursor, true) !== 0x02014b50) throw new Error('Ungültige ZIP-Zentrale.');
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const name = bytesToText(bytes.subarray(cursor + 46, cursor + 46 + nameLength)).replaceAll('\\', '/');
    if (!name || name.startsWith('/') || name.split('/').includes('..')) throw new Error('Unsicherer ZIP-Pfad.');
    files.push({ name, method, compressedSize, localOffset });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  const readFile = async (entry) => {
    const local = entry.localOffset;
    if (view.getUint32(local, true) !== 0x04034b50) throw new Error('Ungültiger ZIP-Dateikopf.');
    const nameLength = view.getUint16(local + 26, true);
    const extraLength = view.getUint16(local + 28, true);
    const compressed = bytes.subarray(local + 30 + nameLength + extraLength, local + 30 + nameLength + extraLength + entry.compressedSize);
    if (entry.method === 0) return compressed;
    if (entry.method !== 8 || typeof DecompressionStream === 'undefined') throw new Error('Nicht unterstützte ZIP-Kompression.');
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  };
  return { files, readFile };
}

async function validateToast(archive, metadata) {
  if (archive.length < 4 || archive[0] !== 0x50 || archive[1] !== 0x4b) throw new Error('Keine gültige .toast-ZIP-Datei.');
  const zip = await readZip(archive);
  const manifestEntry = zip.files.find((file) => file.name.toLowerCase() === 'info/manifest.json');
  if (!manifestEntry) throw new Error('Info/manifest.json fehlt.');
  const manifest = JSON.parse(bytesToText(await zip.readFile(manifestEntry)));
  const id = String(manifest.id || manifest.packId || '');
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) throw new Error('Ungültige Paket-ID.');
  if (String(metadata.name || manifest.name || '').length < 1 || String(metadata.name || manifest.name || '').length > 100) throw new Error('Ungültiger Paketname.');
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(String(metadata.version || manifest.version || ''))) throw new Error('Ungültige Version.');
  if (!['Mod', 'Texture Pack'].includes(String(metadata.category))) throw new Error('Ungültige Kategorie.');
  const hasTextures = zip.files.some((file) => /^Textures\//i.test(file.name));
  const hasMod = zip.files.some((file) => /^Mod\/main\.js$/i.test(file.name));
  if (metadata.category === 'Mod' && !hasMod) throw new Error('Mod-Paket enthält keine Mod/main.js.');
  if (metadata.category === 'Texture Pack' && !hasTextures) throw new Error('Texture-Pack enthält keine Texturen.');
  return { ...manifest, id, name: String(metadata.name), description: String(metadata.description || ''), version: String(metadata.version), category: String(metadata.category), hasMod };
}

async function readCatalog(env) {
  const result = await github('/contents/Marketplace/index.json?ref=' + encodeURIComponent(env.GITHUB_BRANCH || 'main'), {}, env);
  const data = await result.json();
  return { content: JSON.parse(base64ToText(data.content)), sha: data.sha };
}

async function writeFile(path, content, message, env) {
  return github('/contents/' + path.split('/').map(encodeURIComponent).join('/'), {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message, branch: env.GITHUB_BRANCH || 'main', content }),
  }, env);
}

async function writeCatalog(catalog, sha, message, env) {
  return github('/contents/Marketplace/index.json', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message, branch: env.GITHUB_BRANCH || 'main', sha, content: bytesToBase64(textToBytes(JSON.stringify(catalog, null, 2) + '\n')) }),
  }, env);
}

function entryOwner(entry) { return String(entry.ownerSteamId || entry.authorSteamId || ''); }

async function handle(request, env) {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return response('', 204, { 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET,POST,PUT,DELETE' });
  if (url.pathname === '/marketplace' && request.method === 'GET') return response((await readCatalog(env)).content);
  if (!['/publish', '/publish/mine'].includes(url.pathname) && !url.pathname.startsWith('/publish/')) return response({ error: 'Not found' }, 404);
  if (Number(request.headers.get('content-length') || 0) > MAX_BODY_BYTES) return response({ error: 'Request too large' }, 413);
  if (url.pathname === '/publish/mine' && request.method === 'GET') {
    const identity = await verifyCredentials(JSON.parse(request.headers.get('x-toast-credentials') || '{}'), env);
    const catalog = (await readCatalog(env)).content;
    return response({ entries: (catalog.entries || []).filter((entry) => entryOwner(entry) === identity.steamId) });
  }
  const input = await request.json();
  const identity = await verifiedIdentity(new Request(request, { body: JSON.stringify(input) }), env);
  const catalogResult = await readCatalog(env);
  const catalog = catalogResult.content;
  catalog.entries = Array.isArray(catalog.entries) ? catalog.entries : [];
  const existing = url.pathname.startsWith('/publish/') ? catalog.entries.find((entry) => entry.packageId === decodeURIComponent(url.pathname.slice('/publish/'.length))) : null;
  if (existing && entryOwner(existing) !== identity.steamId) return response({ error: 'Not allowed' }, 403);
  if (request.method === 'PUT' && !existing) return response({ error: 'Publication not found' }, 404);
  if (request.method === 'POST' && url.pathname !== '/publish') return response({ error: 'Use PUT for an existing publication.' }, 405);
  if (!['POST', 'PUT', 'DELETE'].includes(request.method)) return response({ error: 'Method not allowed' }, 405);
  if (request.method === 'DELETE') {
    if (!existing) return response({ error: 'Publication not found' }, 404);
    catalog.entries = catalog.entries.filter((entry) => entry.packageId !== existing.packageId);
    await writeCatalog(catalog, catalogResult.sha, 'Retract Toast publication ' + existing.packageId, env);
    return response({ ok: true });
  }
  const archive = base64ToBytes(input.archiveBase64);
  const manifest = await validateToast(archive, input);
  const packageId = manifest.id;
  if (!existing && catalog.entries.some((entry) => entry.packageId === packageId)) return response({ error: 'Package ID already exists. Use update instead.' }, 409);
  if (existing && existing.packageId !== packageId) return response({ error: 'Package ID cannot be changed.' }, 400);
  const filePath = 'Marketplace/' + (manifest.category === 'Mod' ? 'Mods' : 'Textures') + '/' + packageId + '-' + manifest.version + '.toast';
  await writeFile(filePath, bytesToBase64(archive), (existing ? 'Update' : 'Publish') + ' Toast package ' + packageId, env);
  const entry = {
    packageId, name: manifest.name, description: manifest.description, author: identity.name,
    authorSteamId: identity.steamId, category: manifest.category, version: manifest.version,
    downloadUrl: 'https://raw.githubusercontent.com/' + env.GITHUB_OWNER + '/' + env.GITHUB_REPO + '/' + (env.GITHUB_BRANCH || 'main') + '/' + filePath,
    publishedAt: existing?.publishedAt || new Date().toISOString(), updatedAt: new Date().toISOString(),
    downloads: existing?.downloads || 0, status: 'published', modClassification: manifest.hasMod ? 'unknown' : 'cosmetic',
  };
  catalog.entries = existing ? catalog.entries.map((item) => item.packageId === packageId ? entry : item) : [...catalog.entries, entry];
  await writeCatalog(catalog, catalogResult.sha, (existing ? 'Update' : 'Publish') + ' Marketplace catalog entry ' + packageId, env);
  return response({ entry });
}

export default { async fetch(request, env) { try { return withCors(await handle(request, env), request, env); } catch (error) { return withCors(response({ error: error.message || 'ToastBridge request failed' }, 400), request, env); } } };
