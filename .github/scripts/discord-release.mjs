// Envoie les notes d'une release GitHub sur un salon Discord, avec les captures en pièces jointes.
// Lancé par .github/workflows/discord-release.yml. Aucune dépendance : Node 20+ (fetch, FormData, Blob).
//
// Variables d'environnement :
//   DISCORD_WEBHOOK_URL  adresse du webhook du salon (secret GitHub, jamais affichée)
//   GITHUB_TOKEN         pour lire la release
//   REPO                 ex. FabienLMX/ok-les-mecs-app
//   TAG                  ex. v3.5.0
//   DISCORD_PING         facultatif : texte ajouté en tête (ex. @everyone ou <@&ID_DU_ROLE>)
//   ESSAI=1              n'envoie rien, affiche seulement les messages qui partiraient

const { DISCORD_WEBHOOK_URL: hook, GITHUB_TOKEN: gh, REPO: repo, TAG: tag, DISCORD_PING: ping = '', ESSAI } = process.env;
const essai = ESSAI === '1' || ESSAI === 'true';
const LIMITE = 2000;            // caractères max d'un message Discord
const MAX_IMAGES = 10;          // pièces jointes max par message
const MAX_OCTETS = 8 * 1024 * 1024; // taille max envoyée par message (limite Discord sans boost : 10 Mo)


const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function lireRelease() {
  const r = await fetch(`https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'ok-les-mecs-discord', ...(gh ? { Authorization: `Bearer ${gh}` } : {}) },
  });
  if (!r.ok) throw new Error(`Release ${tag} introuvable (${r.status})`);
  return r.json();
}

// Découpe le corps Markdown de GitHub en sections (séparées par ---), chacune avec son texte et ses images.
export function decouper(corps) {
  const lignes = corps.replace(/\r\n?/g, '\n').split('\n');
  const sections = [];
  let cur = { texte: [], images: [] };
  const fermer = () => { if (cur.texte.some((l) => l.trim()) || cur.images.length) sections.push(cur); cur = { texte: [], images: [] }; };
  for (const ligne of lignes) {
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(ligne)) { fermer(); continue; }
    // images Markdown ![alt](url) et balises <img src="...">
    let reste = ligne;
    for (const m of ligne.matchAll(/!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) { cur.images.push({ alt: m[1], url: m[2] }); reste = reste.replace(m[0], ''); }
    for (const m of ligne.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) {
      const alt = (m[0].match(/\balt=["']([^"']*)["']/i) || [])[1] || '';
      cur.images.push({ alt, url: m[1] }); reste = reste.replace(m[0], '');
    }
    if (reste !== ligne && !reste.trim()) continue; // ligne qui ne contenait qu'une image
    cur.texte.push(reste.replace(/\s+$/, ''));
  }
  fermer();
  return sections.map((s) => ({ texte: s.texte.join('\n').replace(/\n{3,}/g, '\n\n').trim(), images: s.images }));
}

// Coupe un texte en morceaux de LIMITE caractères au plus, sur des fins de ligne (puis de mots si besoin).
export function morceaux(texte, limite = LIMITE) {
  if (texte.length <= limite) return texte ? [texte] : [];
  const out = []; let bloc = '';
  const pousser = (l) => {
    if ((bloc ? bloc.length + 1 : 0) + l.length <= limite) { bloc = bloc ? bloc + '\n' + l : l; return; }
    if (bloc) out.push(bloc);
    bloc = '';
    while (l.length > limite) { let i = l.lastIndexOf(' ', limite); if (i < limite / 2) i = limite; out.push(l.slice(0, i)); l = l.slice(i).trimStart(); }
    bloc = l;
  };
  for (const p of texte.split('\n\n')) { if (bloc && bloc.length + 2 + p.length <= limite) { bloc += '\n\n' + p; continue; } if (bloc) { out.push(bloc); bloc = ''; } p.split('\n').forEach(pousser); }
  if (bloc) out.push(bloc);
  return out;
}

// Regroupe les sections sans image qui se suivent, tant qu'elles tiennent dans un message.
export function regrouper(sections, limite = LIMITE - 200) {
  const out = [];
  for (const s of sections) {
    const prec = out[out.length - 1];
    if (prec && !prec.images.length && !s.images.length && prec.texte.length + 2 + s.texte.length <= limite) prec.texte += '\n\n' + s.texte;
    else out.push({ texte: s.texte, images: [...s.images] });
  }
  return out;
}

async function telecharger(img, i) {
  const r = await fetch(img.url, { headers: { 'User-Agent': 'ok-les-mecs-discord', ...(gh && /^https:\/\/(github\.com|[^/]*\.githubusercontent\.com)\//.test(img.url) ? { Authorization: `Bearer ${gh}` } : {}) } });
  if (!r.ok) throw new Error(`image ${img.url} : ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  let nom = decodeURIComponent(new URL(img.url).pathname.split('/').pop() || `image-${i}`);
  if (!/\.(png|jpe?g|gif|webp)$/i.test(nom)) nom += (r.headers.get('content-type') || '').includes('png') ? '.png' : '.jpg';
  return { nom: nom.replace(/[^\w.-]/g, '_'), buf, type: r.headers.get('content-type') || 'image/jpeg', alt: img.alt };
}

async function envoyer(contenu, fichiers = []) {
  if (essai) {
    console.log(`\n----- message (${contenu.length} car., ${fichiers.length} image(s)) -----\n${contenu}`);
    fichiers.forEach((f) => console.log(`  [image] ${f.nom} (${Math.round(f.buf.length / 1024)} Ko)${f.alt ? ' : ' + f.alt : ''}`));
    return;
  }
  const payload = { content: contenu, allowed_mentions: { parse: ping.includes('@everyone') || ping.includes('@here') ? ['everyone'] : [], roles: [...ping.matchAll(/<@&(\d+)>/g)].map((m) => m[1]) } };
  if (fichiers.length) payload.attachments = fichiers.map((f, i) => ({ id: i, filename: f.nom, ...(f.alt ? { description: f.alt.slice(0, 1024) } : {}) }));
  for (let essaiN = 1; essaiN <= 5; essaiN++) {
    const form = new FormData();
    form.append('payload_json', JSON.stringify(payload));
    fichiers.forEach((f, i) => form.append(`files[${i}]`, new Blob([f.buf], { type: f.type }), f.nom));
    const r = await fetch(`${hook}?wait=true`, { method: 'POST', body: form });
    if (r.ok) { await pause(1200); return; }
    if (r.status === 429) { const j = await r.json().catch(() => ({})); await pause(Math.ceil((j.retry_after || 2) * 1000) + 250); continue; }
    throw new Error(`Discord a refusé le message (${r.status}) : ${(await r.text()).slice(0, 300)}`);
  }
  throw new Error('Discord limite trop les envois, réessaie plus tard');
}

async function principal() {
  if (!repo || !tag) throw new Error('REPO ou TAG manquant');
  if (!essai && !hook) throw new Error('Secret DISCORD_WEBHOOK_URL manquant (voir le guide dans la PR)');
  const rel = await lireRelease();
  if (rel.draft) { console.log('Release en brouillon : rien à envoyer.'); return; }
  const sections = regrouper(decouper(rel.body || ''));
  if (!sections.length) sections.push({ texte: `## ${rel.name || tag}`, images: [] });
  const fin = `📥 **[Télécharger la ${tag.replace(/^v/, '')}](${rel.html_url})** · la mise à jour arrive aussi toute seule dans l'appli.`;
  sections[sections.length - 1].texte += '\n\n' + fin;
  if (ping.trim()) sections[0].texte = ping.trim() + '\n' + sections[0].texte;

  let n = 0;
  for (const s of sections) {
    const fichiers = [];
    for (const img of s.images) {
      try { fichiers.push(await telecharger(img, fichiers.length)); }
      catch (e) { console.warn('⚠️ image ignorée :', e.message); }
    }
    const textes = morceaux(s.texte);
    if (!textes.length) textes.push('');
    // texte d'abord, images avec le dernier morceau (paquets de 10 images / 8 Mo au plus)
    for (let i = 0; i < textes.length - 1; i++) { await envoyer(textes[i]); n++; }
    let paquet = [], octets = 0, texte = textes[textes.length - 1];
    for (const f of fichiers) {
      if (paquet.length && (paquet.length >= MAX_IMAGES || octets + f.buf.length > MAX_OCTETS)) { await envoyer(texte, paquet); n++; texte = ''; paquet = []; octets = 0; }
      paquet.push(f); octets += f.buf.length;
    }
    if (texte || paquet.length) { await envoyer(texte, paquet); n++; }
  }
  console.log(`\n${essai ? 'ESSAI : ' : ''}${n} message(s) ${essai ? 'prêts' : 'envoyés sur Discord'} pour ${tag}.`);
}

if (import.meta.url === `file://${process.argv[1]}`) principal().catch((e) => { console.error('ERREUR', e.message); process.exit(1); });
