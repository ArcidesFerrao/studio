// leads-maputo.mjs
// Encontra negócios em Maputo via Google Places, analisa website/email
// e gera um CSV ordenado por "temperatura" do lead.
//
// Requisitos: Node 18+ (sem dependências)
// Uso:
//   export GOOGLE_API_KEY="a_tua_chave"
//   node leads-maputo.mjs
//
// Opções (variáveis de ambiente):
//   MAX_PAGES=1   -> páginas por pesquisa (20 resultados cada, máx. 3)
//   CATEGORIES="clínica,hotel"   AREAS="Polana,Sommerschield"

import { promises as dns } from "node:dns";
import { writeFileSync } from "node:fs";

const API_KEY = process.env.GOOGLE_API_KEY;
if (!API_KEY) {
  console.error("Falta GOOGLE_API_KEY. Ex.: export GOOGLE_API_KEY=xxxx");
  process.exit(1);
}

const MAX_PAGES = Math.min(Number(process.env.MAX_PAGES || 1), 3);

const CATEGORIES = (
  process.env.CATEGORIES ||
  "clínica,clínica dentária,escritório de advogados,contabilista,escola privada,centro de línguas,hotel,guest house,restaurante,construtora,imobiliária,empresa de logística,ONG,empresa agrícola"
)
  .split(",")
  .map((s) => s.trim());

const AREAS = (
  process.env.AREAS || "Sommerschield,Polana,Baixa,Malhangalene,Alto-Maé,Matola"
)
  .split(",")
  .map((s) => s.trim());

const FREE_EMAIL = [
  "gmail.com",
  "hotmail.com",
  "yahoo.com",
  "outlook.com",
  "live.com",
  "icloud.com",
];
const SOCIAL_HOSTS = [
  "facebook.com",
  "instagram.com",
  "linktr.ee",
  "wa.me",
  "whatsapp.com",
  "tiktok.com",
  "linkedin.com",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Google Places (New) ----------
async function searchPlaces(query) {
  const results = [];
  let pageToken;

  for (let page = 0; page < MAX_PAGES; page++) {
    const body = {
      textQuery: query,
      languageCode: "pt",
      regionCode: "MZ",
      pageSize: 20,
    };
    if (pageToken) body.pageToken = pageToken;

    const res = await fetch(
      "https://places.googleapis.com/v1/places:searchText",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": API_KEY,
          "X-Goog-FieldMask": [
            "places.id",
            "places.displayName",
            "places.formattedAddress",
            "places.nationalPhoneNumber",
            "places.internationalPhoneNumber",
            "places.websiteUri",
            "places.rating",
            "places.userRatingCount",
            "places.googleMapsUri",
            "places.businessStatus",
            "nextPageToken",
          ].join(","),
        },
        body: JSON.stringify(body),
      },
    );

    if (!res.ok) {
      console.error(
        `Erro Places (${res.status}):`,
        (await res.text()).slice(0, 300),
      );
      break;
    }

    const data = await res.json();
    results.push(...(data.places ?? []));
    pageToken = data.nextPageToken;
    if (!pageToken) break;
    await sleep(500);
  }
  return results;
}

// ---------- Análise do website ----------
function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

async function analyzeSite(url) {
  const out = { loads: false, https: false, mobile: false, emails: [] };
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: "follow",
      headers: { "User-Agent": "Mozilla/5.0 (compatible; EvolureLeadBot/1.0)" },
    });
    clearTimeout(timer);
    if (!res.ok) return out;

    const html = await res.text();
    out.loads = true;
    out.https = res.url.startsWith("https://");
    out.mobile = /<meta[^>]+name=["']viewport/i.test(html);
    out.emails = [
      ...new Set(
        (html.match(/[\w.+-]+@[\w-]+\.[\w.-]+/g) ?? [])
          .map((e) => e.toLowerCase())
          .filter((e) => !/\.(png|jpe?g|gif|svg|webp|css|js)$/.test(e)),
      ),
    ];
  } catch {
    // site não abre
  }
  return out;
}

async function hasMx(domain) {
  try {
    const mx = await dns.resolveMx(domain);
    return mx.length > 0;
  } catch {
    return false;
  }
}

// ---------- WhatsApp ----------
function whatsappLink(phone) {
  if (!phone) return "";
  let digits = phone.replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.length === 9) digits = "258" + digits;
  if (!digits.startsWith("258")) return "";
  // telemóveis em Moçambique: 82–87 (+ 258)
  if (!/^258(8[2-7])\d{7}$/.test(digits)) return "";
  return `https://wa.me/${digits}`;
}

// ---------- Pontuação ----------
function score(place, site, siteHost, emailInfo) {
  let s = 0;
  const reasons = [];

  const reviews = place.userRatingCount ?? 0;
  const rating = place.rating ?? 0;

  if (!place.websiteUri) {
    s += 4;
    reasons.push("sem website");
  } else if (SOCIAL_HOSTS.some((h) => siteHost.endsWith(h))) {
    s += 4;
    reasons.push("website é rede social");
  } else if (!site.loads) {
    s += 3;
    reasons.push("website não abre");
  } else {
    if (!site.https) {
      s += 1;
      reasons.push("sem HTTPS");
    }
    if (!site.mobile) {
      s += 2;
      reasons.push("não mobile-friendly");
    }
  }

  if (emailInfo.freeEmail) {
    s += 3;
    reasons.push("email Gmail/Hotmail");
  }
  if (emailInfo.noMx) {
    s += 2;
    reasons.push("domínio sem email profissional");
  }

  if (reviews >= 20) {
    s += 2;
    reasons.push(`${reviews} avaliações`);
  }
  if (rating >= 4) {
    s += 1;
    reasons.push(`rating ${rating}`);
  }

  return { s, reasons };
}

// ---------- CSV ----------
function csvCell(v) {
  const str = String(v ?? "");
  return /[",\n;]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

// ---------- Main ----------
async function main() {
  const seen = new Map();

  for (const cat of CATEGORIES) {
    for (const area of AREAS) {
      const query = `${cat} em ${area}, Maputo`;
      console.log("A pesquisar:", query);
      const places = await searchPlaces(query);
      for (const p of places) {
        if (p.businessStatus && p.businessStatus !== "OPERATIONAL") continue;
        if (!seen.has(p.id)) seen.set(p.id, { ...p, _categoria: cat });
      }
      await sleep(300);
    }
  }

  console.log(
    `\n${seen.size} negócios únicos. A analisar websites e emails...\n`,
  );

  const rows = [];
  let i = 0;

  for (const p of seen.values()) {
    i++;
    const name = p.displayName?.text ?? "";
    const siteHost = hostOf(p.websiteUri ?? "");
    const isSocial = SOCIAL_HOSTS.some((h) => siteHost.endsWith(h));

    let site = { loads: false, https: false, mobile: false, emails: [] };
    if (p.websiteUri && !isSocial) site = await analyzeSite(p.websiteUri);

    // email encontrado no site
    const email = site.emails[0] ?? "";
    const emailDomain = email.split("@")[1] ?? "";
    const freeEmail = !!email && FREE_EMAIL.includes(emailDomain);

    // MX do domínio próprio do negócio
    let noMx = false;
    if (
      p.websiteUri &&
      !isSocial &&
      site.loads &&
      siteHost &&
      !FREE_EMAIL.includes(siteHost)
    ) {
      noMx = !(await hasMx(siteHost));
    }

    const { s, reasons } = score(p, site, siteHost, { freeEmail, noMx });
    const phone = p.internationalPhoneNumber || p.nationalPhoneNumber || "";
    const wa = whatsappLink(phone);

    rows.push({
      score: s,
      nome: name,
      categoria: p._categoria,
      morada: p.formattedAddress ?? "",
      telefone: phone,
      whatsapp: wa,
      email,
      website: p.websiteUri ?? "",
      rating: p.rating ?? "",
      avaliacoes: p.userRatingCount ?? 0,
      canal_sugerido:
        email && !freeEmail
          ? "email"
          : wa
            ? "whatsapp"
            : email
              ? "email"
              : "telefone",
      motivos: reasons.join(" | "),
      maps: p.googleMapsUri ?? "",
    });

    if (i % 10 === 0) console.log(`  ${i}/${seen.size}`);
    await sleep(150);
  }

  rows.sort((a, b) => b.score - a.score);

  const headers = Object.keys(rows[0] ?? { score: "" });
  const csv = [
    headers.join(";"),
    ...rows.map((r) => headers.map((h) => csvCell(r[h])).join(";")),
  ].join("\n");

  // BOM para o Excel abrir acentos correctamente
  writeFileSync("leads-maputo.csv", "\uFEFF" + csv, "utf8");

  console.log(`\nConcluído: ${rows.length} leads -> leads-maputo.csv`);
  console.log("Top 5:");
  rows
    .slice(0, 5)
    .forEach((r) => console.log(` [${r.score}] ${r.nome} — ${r.motivos}`));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
