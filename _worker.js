// worker/nachricht.ts
var encoder = new TextEncoder();
function base64(bytes) {
  let binaer = "";
  for (let i = 0; i < bytes.length; i += 32768) {
    binaer += String.fromCharCode(...bytes.subarray(i, i + 32768));
  }
  return btoa(binaer);
}
function base64Text(text) {
  return base64(encoder.encode(text));
}
var nurAscii = (s) => /^[\x20-\x7e]*$/.test(s);
function kopfwertPruefen(name, wert) {
  if (/[\x00-\x1f\x7f]/.test(wert)) throw new Error(`Ung\xFCltiges Zeichen in Kopfzeile ${name}`);
}
function kodiert(text) {
  const woerter = [];
  let teil = "";
  for (const zeichen of text) {
    if (encoder.encode(teil + zeichen).length > 45) {
      woerter.push(teil);
      teil = "";
    }
    teil += zeichen;
  }
  if (teil) woerter.push(teil);
  return woerter.map((w) => `=?UTF-8?B?${base64Text(w)}?=`).join("\r\n ");
}
function adresseMitName(a) {
  if (!a.name) return `<${a.email}>`;
  const name = nurAscii(a.name) ? `"${a.name.replace(/["\\]/g, "\\$&")}"` : kodiert(a.name);
  return `${name} <${a.email}>`;
}
function datum(d) {
  return d.toUTCString().replace(/GMT$/, "+0000");
}
function nachrichtBauen(m, jetzt = /* @__PURE__ */ new Date()) {
  for (const adresse of [m.von.email, m.an]) {
    if (!/^[^\s<>@",;:\\()[\]\x00-\x1f\x7f]+@[^\s<>@",;:\\()[\]\x00-\x1f\x7f]+$/.test(adresse) || !nurAscii(adresse)) {
      throw new Error("Ung\xFCltige Adresse f\xFCr den Versand");
    }
  }
  kopfwertPruefen("Subject", m.betreff);
  kopfwertPruefen("From", m.von.name ?? "");
  const domain = m.von.email.split("@")[1];
  const kopf = [
    ["From", adresseMitName(m.von)],
    ["To", `<${m.an}>`],
    ["Subject", nurAscii(m.betreff) ? m.betreff : kodiert(m.betreff)],
    ["Date", datum(jetzt)],
    ["Message-ID", `<${crypto.randomUUID()}@${domain}>`],
    ["MIME-Version", "1.0"],
    ["Content-Type", "text/plain; charset=utf-8"],
    ["Content-Transfer-Encoding", "base64"]
  ];
  for (const [name, wert] of Object.entries(m.header ?? {})) {
    if (!/^[A-Za-z0-9-]+$/.test(name) || !nurAscii(wert)) throw new Error(`Ung\xFCltige Kopfzeile ${name}`);
    kopf.push([name, wert]);
  }
  for (const [name, wert] of kopf) kopfwertPruefen(name, wert.replace(/\r\n /g, ""));
  const text = m.text.replace(/\r\n|\r|\n/g, "\r\n");
  const b64 = base64(encoder.encode(text)).replace(/.{1,76}/g, "$&\r\n");
  return kopf.map(([name, wert]) => `${name}: ${wert}`).join("\r\n") + "\r\n\r\n" + b64;
}
function datenBlock(nachricht) {
  const zeilen = nachricht.replace(/\r\n|\r|\n/g, "\n").split("\n");
  if (zeilen[zeilen.length - 1] === "") zeilen.pop();
  return zeilen.map((z) => z.startsWith(".") ? "." + z : z).join("\r\n") + "\r\n.\r\n";
}

// worker/smtp.ts
import { connect } from "cloudflare:sockets";
var encoder2 = new TextEncoder();
var MAX_ZEILE = 8192;
var MAX_ZEILEN = 100;
var MAX_PUFFER = 64 * 1024;
function kurz(a) {
  return `${a.code} ${a.zeilen.join(" | ")}`.slice(0, 300);
}
function mitFrist(versprechen, ms, was) {
  let zeitgeber = null;
  const frist = new Promise((_, nein) => {
    zeitgeber = setTimeout(() => nein(new Error(`SMTP: Zeit\xFCberschreitung bei ${was}`)), ms);
  });
  return Promise.race([versprechen, frist]).finally(() => {
    if (zeitgeber !== null) clearTimeout(zeitgeber);
  });
}
var Verbindung = class {
  constructor(host, port, timeoutMs) {
    this.timeoutMs = timeoutMs;
    this.socket = connect({ hostname: host, port }, { secureTransport: "starttls", allowHalfOpen: false });
    this.reader = this.socket.readable.getReader();
    this.writer = this.socket.writable.getWriter();
  }
  timeoutMs;
  socket;
  reader;
  writer;
  decoder = new TextDecoder();
  puffer = "";
  async geoeffnet() {
    await mitFrist(this.socket.opened, this.timeoutMs, "Verbindungsaufbau");
  }
  // Eine vollständige Antwort lesen, auch mehrzeilig ("250-…" bis "250 …")
  async lesen(was) {
    return mitFrist(this.antwortLesen(), this.timeoutMs, was);
  }
  async zeileLesen() {
    for (; ; ) {
      const ende = this.puffer.indexOf("\n");
      if (ende >= 0) {
        const zeile = this.puffer.slice(0, ende).replace(/\r$/, "");
        this.puffer = this.puffer.slice(ende + 1);
        return zeile;
      }
      if (this.puffer.length > MAX_ZEILE) throw new Error("SMTP: Antwortzeile zu lang");
      const { value, done } = await this.reader.read();
      if (done) throw new Error("SMTP: Verbindung vom Server geschlossen");
      this.puffer += this.decoder.decode(value, { stream: true });
      if (this.puffer.length > MAX_PUFFER) throw new Error("SMTP: zu viele Daten vom Server");
    }
  }
  async antwortLesen() {
    const zeilen = [];
    for (; ; ) {
      const zeile = await this.zeileLesen();
      const teile = zeile.match(/^(\d{3})([ -])(.*)$/) ?? zeile.match(/^(\d{3})()$/);
      if (!teile) throw new Error(`SMTP: unverst\xE4ndliche Antwort: ${zeile.slice(0, 100)}`);
      zeilen.push(teile[3] ?? "");
      if (teile[2] !== "-") return { code: Number(teile[1]), zeilen };
      if (zeilen.length >= MAX_ZEILEN) throw new Error("SMTP: Antwort zu lang");
    }
  }
  async schreiben(text) {
    await mitFrist(this.writer.write(encoder2.encode(text)), this.timeoutMs, "Senden");
  }
  // Befehl senden und Antwort mit erwartetem Code verlangen
  async befehl(zeile, erwartet, was = zeile.split(" ")[0]) {
    await this.schreiben(zeile + "\r\n");
    const a = await this.lesen(was);
    if (!erwartet.includes(a.code)) throw new Error(`SMTP: ${was} abgelehnt: ${kurz(a)}`);
    return a;
  }
  // Auf TLS umschalten; das Zertifikat wird gegen den Hostnamen aus connect() geprüft.
  // Liegen vorher schon Daten im Puffer, hat jemand dazwischen etwas eingeschleust.
  async tls() {
    if (this.puffer.length > 0) throw new Error("SMTP: unerwartete Daten vor dem TLS-Aufbau");
    this.reader.releaseLock();
    this.writer.releaseLock();
    this.socket = this.socket.startTls();
    this.reader = this.socket.readable.getReader();
    this.writer = this.socket.writable.getWriter();
    this.decoder = new TextDecoder();
    await mitFrist(this.socket.opened, this.timeoutMs, "TLS-Aufbau");
  }
  async schliessen() {
    try {
      this.reader.releaseLock();
      this.writer.releaseLock();
    } catch {
    }
    await this.socket.close().catch(() => {
    });
  }
};
function erweiterungen(a) {
  return a.zeilen.slice(1).map((z) => z.trim().toUpperCase());
}
function authVerfahren(ext) {
  const zeile = ext.find((e) => e.startsWith("AUTH ") || e.startsWith("AUTH="));
  return zeile ? zeile.slice(5).split(/\s+/) : [];
}
async function smtpSenden(z, von, an, nachricht) {
  if (!Number.isInteger(z.port) || z.port < 1 || z.port > 65535) throw new Error("SMTP: ung\xFCltiger Port");
  if (/[\r\n<>]/.test(von + an + z.ehloName)) throw new Error("SMTP: ung\xFCltige Adresse");
  const v = new Verbindung(z.host, z.port, z.timeoutMs ?? 15e3);
  let fertig = false;
  try {
    await v.geoeffnet();
    const gruss = await v.lesen("Begr\xFC\xDFung");
    if (gruss.code !== 220) throw new Error(`SMTP: Begr\xFC\xDFung abgelehnt: ${kurz(gruss)}`);
    const ehlo1 = await v.befehl(`EHLO ${z.ehloName}`, [250], "EHLO");
    if (!erweiterungen(ehlo1).includes("STARTTLS")) {
      throw new Error("SMTP: Server bietet kein STARTTLS an, Versand ohne Verschl\xFCsselung abgebrochen");
    }
    await v.befehl("STARTTLS", [220]);
    await v.tls();
    const ehlo2 = await v.befehl(`EHLO ${z.ehloName}`, [250], "EHLO nach STARTTLS");
    const verfahren = authVerfahren(erweiterungen(ehlo2));
    if (verfahren.includes("PLAIN")) {
      await v.befehl(`AUTH PLAIN ${base64Text(`\0${z.user}\0${z.pass}`)}`, [235], "AUTH PLAIN");
    } else if (verfahren.includes("LOGIN")) {
      await v.befehl("AUTH LOGIN", [334], "AUTH LOGIN");
      await v.befehl(base64Text(z.user), [334], "AUTH LOGIN (Benutzer)");
      await v.befehl(base64Text(z.pass), [235], "AUTH LOGIN (Passwort)");
    } else {
      throw new Error("SMTP: Server bietet weder AUTH PLAIN noch AUTH LOGIN an");
    }
    await v.befehl(`MAIL FROM:<${von}>`, [250], "MAIL FROM");
    await v.befehl(`RCPT TO:<${an}>`, [250, 251], "RCPT TO");
    await v.befehl("DATA", [354]);
    await v.schreiben(datenBlock(nachricht));
    const angenommen = await v.lesen("Ende von DATA");
    if (angenommen.code !== 250) throw new Error(`SMTP: Nachricht abgelehnt: ${kurz(angenommen)}`);
    fertig = true;
    await v.befehl("QUIT", [221]).catch(() => {
    });
  } finally {
    await v.schliessen();
    if (!fertig) console.warn(`SMTP: Versand \xFCber ${z.host}:${z.port} nicht abgeschlossen`);
  }
}

// worker/mail.ts
function versandweg(env) {
  const hatAbsender = absenderLesen(env.MAIL_FROM) !== null;
  if (env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS && hatAbsender) return "smtp";
  if (env.CF_ACCOUNT_ID && env.CF_EMAIL_TOKEN && hatAbsender) return "cloudflare";
  if (env.MAIL_DEBUG === "log") return "log";
  return null;
}
function absenderLesen(wert) {
  if (!wert) return null;
  const s = wert.trim();
  if (/[\r\n]/.test(s)) return null;
  const mitName = s.match(/^(.*?)\s*<([^<>\s]+@[^<>\s]+)>$/);
  if (mitName) {
    const name = mitName[1].replace(/^"|"$/g, "").trim();
    return name ? { name, email: mitName[2] } : { email: mitName[2] };
  }
  return /^[^<>\s]+@[^<>\s]+$/.test(s) ? { email: s } : null;
}
function bestaetigungsmail(an, basis, token) {
  const bestaetigenUrl = `${basis}/newsletter/bestaetigen?token=${token}`;
  const abmeldenUrl = `${basis}/api/newsletter/abmelden?token=${token}`;
  const text = [
    "Guten Tag,",
    "",
    "Sie haben sich auf unserer Website f\xFCr den Newsletter von Sopharmis angemeldet. Bitte \xF6ffnen Sie diesen Link und best\xE4tigen Sie die Anmeldung dort mit dem Knopf:",
    "",
    bestaetigenUrl,
    "",
    "Der Link gilt sieben Tage. Wenn Sie sich nicht angemeldet haben, m\xFCssen Sie nichts tun. Dann bekommen Sie von uns keine weitere E-Mail.",
    "",
    "Falls Sie den Newsletter sp\xE4ter nicht mehr bekommen m\xF6chten, k\xF6nnen Sie sich hier jederzeit abmelden:",
    abmeldenUrl,
    "",
    "Viele Gr\xFC\xDFe",
    "Sopharmis",
    ""
  ].join("\n");
  return { an, betreff: "Bitte best\xE4tigen Sie Ihre Anmeldung zum Newsletter", text, bestaetigenUrl, abmeldenUrl };
}
function abmeldeHeader(abmeldenUrl) {
  if (!abmeldenUrl.startsWith("https://")) return {};
  return {
    "List-Unsubscribe": `<${abmeldenUrl}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"
  };
}
async function senden(env, weg, n) {
  if (weg === "log") {
    console.log(`[Newsletter, MAIL_DEBUG] Betreff: ${n.betreff}`);
    console.log(`[Newsletter, MAIL_DEBUG] Best\xE4tigen: ${n.bestaetigenUrl}`);
    console.log(`[Newsletter, MAIL_DEBUG] Abmelden: ${n.abmeldenUrl}`);
    return;
  }
  const absender = absenderLesen(env.MAIL_FROM);
  if (!absender) throw new Error("MAIL_FROM fehlt oder ist ung\xFCltig");
  if (weg === "smtp") {
    const port = Number(env.SMTP_PORT || "587");
    if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 465) {
      throw new Error(`SMTP_PORT ${env.SMTP_PORT} wird nicht unterst\xFCtzt, nur STARTTLS (z. B. 587)`);
    }
    const nachricht = nachrichtBauen({
      von: absender,
      an: n.an,
      betreff: n.betreff,
      text: n.text,
      header: abmeldeHeader(n.abmeldenUrl)
    });
    await smtpSenden(
      {
        host: env.SMTP_HOST,
        port,
        user: env.SMTP_USER,
        pass: env.SMTP_PASS,
        ehloName: absender.email.split("@")[1],
        timeoutMs: 15e3
      },
      absender.email,
      n.an,
      nachricht
    );
    return;
  }
  const antwort = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/email/sending/send`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.CF_EMAIL_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        to: n.an,
        from: absender.name ? { address: absender.email, name: absender.name } : absender.email,
        subject: n.betreff,
        text: n.text,
        headers: abmeldeHeader(n.abmeldenUrl)
      })
    }
  );
  let daten = null;
  try {
    daten = await antwort.json();
  } catch {
  }
  if (!antwort.ok || !daten?.success) {
    throw new Error(`Cloudflare Email Service: HTTP ${antwort.status} ${JSON.stringify(daten?.errors ?? null)}`);
  }
}

// worker/http.ts
var STANDARD_SITE_URL = "https://sopharmis.com";
function siteUrl(env) {
  const wert = (env.SITE_URL || "").trim();
  if (!wert) return STANDARD_SITE_URL;
  try {
    const url = new URL(wert);
    if ((url.protocol === "https:" || url.protocol === "http:") && url.pathname === "/" && !url.search && !url.hash) {
      return url.origin;
    }
  } catch {
  }
  console.error(`Newsletter: SITE_URL ist ung\xFCltig, verwende ${STANDARD_SITE_URL}`);
  return STANDARD_SITE_URL;
}
var statusFuer = { ungueltig: 400, pruefung: 403, zu_viele: 429, server: 500 };
var MAX_BODY = 8 * 1024;
var apiHeader = {
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex"
};
function json(daten, status = 200) {
  return new Response(JSON.stringify(daten), {
    status,
    headers: { ...apiHeader, "Content-Type": "application/json; charset=utf-8" }
  });
}
function weiter(request, pfad) {
  return new Response(null, {
    status: 303,
    headers: { ...apiHeader, Location: new URL(pfad, request.url).toString() }
  });
}
function willJson(request) {
  return (request.headers.get("Accept") || "").toLowerCase().includes("application/json");
}
function erfolg(request, seite) {
  return willJson(request) ? json({ ok: true }) : weiter(request, seite);
}
function fehler(request, art) {
  return willJson(request) ? json({ ok: false, error: art }, statusFuer[art]) : weiter(request, "/newsletter/fehler");
}
function fremdeHerkunft(request) {
  const origin = request.headers.get("Origin");
  if (origin === null) return false;
  return origin !== new URL(request.url).origin;
}
function verboten(request) {
  return willJson(request) ? json({ ok: false, error: "ungueltig" }, 403) : new Response("Anfrage abgelehnt.", {
    status: 403,
    headers: { ...apiHeader, "Content-Type": "text/plain; charset=utf-8" }
  });
}
function laengePruefen(request) {
  const kopf = request.headers.get("Content-Length");
  if (kopf === null) return null;
  const wert = kopf.trim();
  if (!/^\d{1,10}$/.test(wert) || Number(wert) > MAX_BODY) return zuGross(request);
  return null;
}
function zuGross(request) {
  return willJson(request) ? json({ ok: false, error: "ungueltig" }, 413) : weiter(request, "/newsletter/fehler");
}
var BodyZuGross = class extends Error {
  constructor() {
    super("Body gr\xF6\xDFer als erlaubt");
  }
};
async function bodyLesen(request) {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const teile = [];
  let summe = 0;
  for (; ; ) {
    const { value, done } = await reader.read();
    if (done) break;
    summe += value.byteLength;
    if (summe > MAX_BODY) {
      await reader.cancel().catch(() => {
      });
      throw new BodyZuGross();
    }
    teile.push(value);
  }
  const daten = new Uint8Array(summe);
  let pos = 0;
  for (const teil of teile) {
    daten.set(teil, pos);
    pos += teil.byteLength;
  }
  return daten;
}
async function felderLesen(request) {
  const typ = (request.headers.get("Content-Type") || "").toLowerCase();
  const daten = await bodyLesen(request);
  try {
    const felder = {};
    if (typ.includes("multipart/form-data")) {
      const form = await new Response(daten, { headers: { "Content-Type": request.headers.get("Content-Type") } }).formData();
      for (const [k, v] of form.entries()) {
        if (typeof v === "string") felder[k] = v;
      }
      return felder;
    }
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(daten);
    if (typ.includes("application/json")) {
      if (!text.trim()) return {};
      const roh = JSON.parse(text);
      if (!roh || typeof roh !== "object" || Array.isArray(roh)) return null;
      for (const [k, v] of Object.entries(roh)) {
        if (typeof v === "string") felder[k] = v;
      }
      return felder;
    }
    if (typ.includes("application/x-www-form-urlencoded")) {
      for (const [k, v] of new URLSearchParams(text)) felder[k] = v;
      return felder;
    }
    return text.trim() ? null : {};
  } catch {
    return null;
  }
}

// worker/turnstile.ts
var PRUEFADRESSE = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
async function turnstilePruefen(env, token) {
  const secret = (env.TURNSTILE_SECRET || "").trim();
  if (!secret) {
    console.error("Newsletter: TURNSTILE_SECRET fehlt, Anmeldung abgelehnt");
    return "server";
  }
  if (!token || token.length > 2048) return "pruefung";
  try {
    const antwort = await fetch(PRUEFADRESSE, {
      method: "POST",
      body: new URLSearchParams({ secret, response: token }),
      signal: AbortSignal.timeout(8e3)
    });
    const daten = await antwort.json();
    if (daten.success === true) return "ok";
    const codes = daten["error-codes"] ?? [];
    if (codes.some((c) => c.endsWith("-input-secret") || c === "internal-error")) {
      console.error("Newsletter: Turnstile meldet " + codes.join(", "));
      return "server";
    }
    return "pruefung";
  } catch (e) {
    console.error("Newsletter: Turnstile nicht erreichbar", e);
    return "server";
  }
}

// worker/newsletter.ts
var MAILS_PRO_STUNDE = 40;
var SPERRE_MS = 15 * 60 * 1e3;
var GUELTIG_MS = 7 * 24 * 60 * 60 * 1e3;
var STUNDE_MS = 60 * 60 * 1e3;
var vor = (ms) => new Date(Date.now() - ms).toISOString();
function adressePruefen(roh) {
  if (typeof roh !== "string") return null;
  const email = roh.trim().toLowerCase();
  if (email.length === 0 || email.length > 254) return null;
  if (/[\s\x00-\x1f\x7f]/.test(email)) return null;
  const teile = email.split("@");
  if (teile.length !== 2) return null;
  const [lokal, domain] = teile;
  if (!lokal || lokal.length > 64) return null;
  if (!/^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+$/.test(lokal)) return null;
  if (lokal.startsWith(".") || lokal.endsWith(".") || lokal.includes("..")) return null;
  const labels = domain.split(".");
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return null;
  }
  if (!/^[a-z]{2,63}$|^xn--[a-z0-9-]+$/.test(labels[labels.length - 1])) return null;
  return email;
}
function neuesToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
var tokenGueltig = (t) => !!t && /^[0-9a-f]{64}$/.test(t);
async function aufraeumen(db) {
  await db.batch([
    db.prepare("DELETE FROM abonnenten WHERE status = 'pending' AND angemeldet_am < ?").bind(vor(GUELTIG_MS)),
    db.prepare("DELETE FROM bestaetigungsmails WHERE gesendet_am < ?").bind(vor(STUNDE_MS))
  ]);
}
async function anmelden(request, env) {
  const felder = await felderLesen(request);
  if (!felder) return fehler(request, "ungueltig");
  if ((felder.website || "").trim() !== "") return erfolg(request, "/newsletter/gesendet");
  const email = adressePruefen(felder.email);
  if (!email) return fehler(request, "ungueltig");
  const weg = versandweg(env);
  if (!env.DB || !weg) {
    console.error("Newsletter: " + (!env.DB ? "Bindung DB fehlt" : "kein Mailversand eingerichtet"));
    return fehler(request, "server");
  }
  const pruefung = await turnstilePruefen(env, felder["cf-turnstile-response"]);
  if (pruefung !== "ok") return fehler(request, pruefung);
  const db = env.DB;
  const jetzt = (/* @__PURE__ */ new Date()).toISOString();
  const zaehler = await db.prepare("SELECT COUNT(*) AS n FROM bestaetigungsmails WHERE gesendet_am >= ?").bind(vor(STUNDE_MS)).first();
  if ((zaehler?.n ?? 0) >= MAILS_PRO_STUNDE) return fehler(request, "zu_viele");
  const vorhanden = await db.prepare("SELECT token, status, letzte_mail_am FROM abonnenten WHERE email = ?").bind(email).first();
  if (vorhanden?.status === "confirmed") return erfolg(request, "/newsletter/gesendet");
  if (vorhanden?.letzte_mail_am && vorhanden.letzte_mail_am > vor(SPERRE_MS)) {
    return erfolg(request, "/newsletter/gesendet");
  }
  let token;
  let neu = false;
  if (vorhanden) {
    token = vorhanden.token;
    await db.prepare("UPDATE abonnenten SET angemeldet_am = ? WHERE email = ? AND status = 'pending'").bind(jetzt, email).run();
  } else {
    token = neuesToken();
    const ergebnis = await db.prepare(
      "INSERT INTO abonnenten (email, token, status, angemeldet_am) VALUES (?, ?, 'pending', ?) ON CONFLICT(email) DO NOTHING"
    ).bind(email, token, jetzt).run();
    if (!ergebnis.meta.changes) return erfolg(request, "/newsletter/gesendet");
    neu = true;
  }
  try {
    await senden(env, weg, bestaetigungsmail(email, siteUrl(env), token));
  } catch (e) {
    console.error("Newsletter: Versand der Best\xE4tigungsmail fehlgeschlagen", e);
    if (neu) await db.prepare("DELETE FROM abonnenten WHERE email = ? AND status = 'pending'").bind(email).run();
    return fehler(request, "server");
  }
  await db.batch([
    db.prepare("UPDATE abonnenten SET letzte_mail_am = ? WHERE email = ?").bind(jetzt, email),
    db.prepare("INSERT INTO bestaetigungsmails (gesendet_am) VALUES (?)").bind(jetzt)
  ]);
  return erfolg(request, "/newsletter/gesendet");
}
function bestaetigenSeite(request) {
  const token = new URL(request.url).searchParams.get("token");
  return weiter(request, tokenGueltig(token) ? `/newsletter/bestaetigen?token=${token}` : "/newsletter/bestaetigen");
}
async function bestaetigen(request, env) {
  const felder = await felderLesen(request);
  if (!felder) return fehler(request, "ungueltig");
  const token = (felder.token || new URL(request.url).searchParams.get("token") || "").trim().toLowerCase();
  if (!tokenGueltig(token)) return fehler(request, "ungueltig");
  if (!env.DB) {
    console.error("Newsletter: Bindung DB fehlt");
    return fehler(request, "server");
  }
  const ergebnis = await env.DB.prepare(
    "UPDATE abonnenten SET status = 'confirmed', bestaetigt_am = ? WHERE token = ? AND status = 'pending' AND angemeldet_am >= ?"
  ).bind((/* @__PURE__ */ new Date()).toISOString(), token, vor(GUELTIG_MS)).run();
  if (ergebnis.meta.changes) return erfolg(request, "/newsletter/bestaetigt");
  const eintrag = await env.DB.prepare("SELECT status FROM abonnenten WHERE token = ?").bind(token).first();
  return eintrag?.status === "confirmed" ? erfolg(request, "/newsletter/bestaetigt") : fehler(request, "ungueltig");
}
function abmeldenSeite(request) {
  const token = new URL(request.url).searchParams.get("token");
  return weiter(request, tokenGueltig(token) ? `/newsletter/abmelden?token=${token}` : "/newsletter/abmelden");
}
async function abmelden(request, env) {
  const query = new URL(request.url).searchParams;
  const felder = await felderLesen(request) ?? {};
  const token = (felder.token || query.get("token") || "").trim().toLowerCase();
  const email = adressePruefen(felder.email || query.get("email") || "");
  if (tokenGueltig(token) || email) {
    if (!env.DB) {
      console.error("Newsletter: Bindung DB fehlt");
      return fehler(request, "server");
    }
    if (tokenGueltig(token)) await env.DB.prepare("DELETE FROM abonnenten WHERE token = ?").bind(token).run();
    if (email) await env.DB.prepare("DELETE FROM abonnenten WHERE email = ?").bind(email).run();
  }
  return erfolg(request, "/newsletter/abgemeldet");
}

// worker/index.ts
var routen = {
  "/api/newsletter/anmelden": { POST: anmelden },
  "/api/newsletter/bestaetigen": { GET: bestaetigenSeite, POST: bestaetigen },
  "/api/newsletter/abmelden": { GET: abmeldenSeite, POST: abmelden }
};
async function api(request, env, pfad) {
  const route = routen[pfad];
  if (!route) return json({ ok: false, error: "nicht_gefunden" }, 404);
  const methode = request.method === "HEAD" ? "GET" : request.method;
  const handler = route[methode];
  if (!handler) {
    const erlaubt = Object.keys(route).join(", ");
    const antwort = json({ ok: false, error: "methode" }, 405);
    antwort.headers.set("Allow", erlaubt);
    return antwort;
  }
  if (methode === "POST") {
    if (fremdeHerkunft(request)) return verboten(request);
    const abgelehnt = laengePruefen(request);
    if (abgelehnt) return abgelehnt;
  }
  try {
    if (env.DB) {
      await aufraeumen(env.DB).catch((e) => console.error("Newsletter: Aufr\xE4umen fehlgeschlagen", e));
    }
    return await handler(request, env);
  } catch (e) {
    if (e instanceof BodyZuGross) return zuGross(request);
    console.error(`Newsletter: Fehler bei ${request.method} ${pfad}`, e);
    return fehler(request, "server");
  }
}
var index_default = {
  async fetch(request, env) {
    let pfad;
    try {
      pfad = new URL(request.url).pathname;
    } catch {
      return env.ASSETS.fetch(request);
    }
    if (!pfad.startsWith("/api/")) return env.ASSETS.fetch(request);
    try {
      return await api(request, env, pfad);
    } catch (e) {
      console.error("Newsletter: unerwarteter Fehler", e);
      return json({ ok: false, error: "server" }, 500);
    }
  }
};
export {
  index_default as default
};
