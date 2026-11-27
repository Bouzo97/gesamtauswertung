// ==UserScript==
// @name         Gesamt-Ist-Stand (Die Stämme)
// @namespace    die-staemme-gesamt-iststand
// @version      1.0.0
// @description  Bewertet pro Spieler den aktuellen Stand aus Punkten, Truppen und Raubzügen samt Verhältniswerten (Truppen je Punkt, Raubzug je Truppe)
// @match        https://*.die-staemme.de/game.php*
// @grant        none
// ==/UserScript==

/*
 * Gesamt-Ist-Stand für Die Stämme (nur aktuelle Werte, kein Verlauf nötig)
 *
 * Liest in einem Durchlauf (nur lesend, keine Aktionen im Spiel):
 *   1. Punkte und Dörfer aller Spieler   (map/player.txt)
 *   2. Truppenübersicht des Stammes       (Stamm > Mitglieder > Truppen)
 *   3. Rangliste "Gesammelte Rohstoffe"   (An einem Tag) = Raubzug-Rekord
 * Die Messungen werden zusätzlich im gleichen Format gespeichert wie bei den Einzelskripten (Verlauf wächst mit).
 *
 * Fünf Zielerfüllungen (100 % = Referenz erreicht), Gesamtwert = gewichtetes geometrisches Mittel:
 *   Punkte           Punkte / Referenz
 *   Truppen          Off+Deff-Bauernhofplätze / Referenz
 *   Raubzug          Raubzug-Quote (Rekord, Soll aus der Welt-Eichung) / Ziel-Quote
 *   Truppen je Punkt Off+Deff-BH je 1.000 Punkte / Referenz        (passen die Truppen zur Größe?)
 *   Raubzug je Truppe Raubzug-Beute in % des theoretischen Maximums aus den Truppen / Referenz   (werden die Truppen genutzt?)
 *                     Maximum = beste Aufteilung der Truppen auf die 4 Raubzug-Stufen, durchgehend 24 h wiederholt,
 *                     je Dorf aus der Truppenübersicht jedes Spielers (ohne Dorf-Daten: gleichmäßig verteilt); Konstanten der Welt aus der Raubzug-Seite
 * Referenz = Median der ausgewerteten Spieler oder ein selbst eingetragener fester Wert.
 *
 * Nutzung: Schnellleiste  javascript:$.getScript('https://DEINE-URL/gesamt-iststand.js');void(0);
 */
(function () {
  'use strict';

  const USERSCRIPT_MODE = false; // true = Button einblenden statt sofort öffnen

  const CFG = {
    // Punkte (nur zum Weiterführen des Punkte-Verlaufs)
    messAbstandStunden: 6, behaltePunkteTage: 28,
    // Truppen
    behalteTruppenTage: 400,
    // Raubzüge
    pauseMs: 250, maxSeiten: 400, typRaubzug: 'scavenge',
    sollMax: 44000, sollP0: 2000, eichTop: 100, eichMaxAlter: 14, eichMinAnzahl: 30, eichZiel: 200, eichTage: 7, eichMin: 25000, eichMax: 80000,
    behalteRaubTage: 35,
    // Gesamtwert
    scoreMin: 10, scoreMax: 150,   // jede Zielerfüllung wird für den Gesamtwert auf diesen Bereich begrenzt
  };
  const DEFAULTS = { tags: '', wp: 20, wt: 20, wr: 20, wd: 20, wa: 20, raubZiel: 70, refP: '', refT: '', refD: '', refA: '', raubNeu: true, dorf: true, stamm: true, details: false };

  // ---------------------------------------------------------------- Grundlagen
  const gd = window.game_data;
  if (window.top !== window.self) return;
  if (!gd) { alert('Bitte im Spiel ausführen (game.php).'); return; }
  if (window.__giIst) { if (!USERSCRIPT_MODE) window.__giIst.open(); return; }

  const nf = new Intl.NumberFormat('de-DE');
  const fmt = (n) => (n == null ? '–' : nf.format(Math.round(n)));
  const fmtP = (n, d) => (n == null ? '–' : n.toFixed(d == null ? 0 : d).replace('.', ',') + ' %');
  const fmtVz = (n, d) => (n == null ? '–' : (n > 0 ? '+' : n < 0 ? '−' : '±') + Math.abs(n).toFixed(d == null ? 1 : d).replace('.', ',') + ' %');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const q = (sel) => document.querySelector('#gi-box ' + sel);
  const dec = (s) => { try { return decodeURIComponent((s || '').replace(/\+/g, ' ')); } catch (e) { return (s || '').replace(/\+/g, ' '); } };
  const tagKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const dn = (k) => { const [y, m, d] = k.split('-').map(Number); return Date.UTC(y, m - 1, d) / 864e5; };
  const median = (a) => { const t = [...a].sort((x, y) => x - y); const m = t.length >> 1; return t.length % 2 ? t[m] : (t[m - 1] + t[m]) / 2; };
  const GREEN = '#2e7d32', ORANGE = '#e08a00', RED = '#c62828';

  async function holeText(url) {
    const r = await fetch(url, { credentials: 'same-origin' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.text();
  }

  // ---------------------------------------------------------------- Einstellungen (nur im Browser)
  const CKEY = 'gi_cfg_' + gd.world;
  function ladeEinst() { try { return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem(CKEY)) || {}); } catch (e) { return Object.assign({}, DEFAULTS); } }
  function speichereEinst() {
    const e = {
      tags: q('#gi-tags').value, wp: +q('#gi-wp').value, wt: +q('#gi-wt').value, wr: +q('#gi-wr').value, wd: +q('#gi-wd').value, wa: +q('#gi-wa').value,
      raubZiel: +q('#gi-rz').value, refP: q('#gi-refp').value.trim(), refT: q('#gi-reft').value.trim(), refD: q('#gi-refd').value.trim(), refA: q('#gi-refa').value.trim(),
      raubNeu: q('#gi-raubneu').checked, dorf: q('#gi-dorf').checked, stamm: q('#gi-stamm').checked, details: q('#gi-details').checked,
    };
    try { localStorage.setItem(CKEY, JSON.stringify(e)); } catch (x) { /* ignorieren */ }
    return e;
  }

  // ================================================================ 1. PUNKTE (Format wie punkte-wachstum.js)
  const SKEY = 'wz_snap_' + gd.world;
  const ladeSnaps = () => { try { const o = JSON.parse(localStorage.getItem(SKEY)); return Array.isArray(o && o.snaps) ? o.snaps : []; } catch (e) { return []; } };
  const speichereSnaps = (snaps) => { try { localStorage.setItem(SKEY, JSON.stringify({ v: 1, snaps })); return true; } catch (e) { return false; } };
  const kodiere = (players) => players.map((p) => p.id + ':' + p.punkte).join(';');
  function messenPunkte(snaps, players, jetzt) {
    const last = snaps[snaps.length - 1];
    let neu = false;
    if (!last || jetzt - last.t >= CFG.messAbstandStunden * 3600e3) { snaps.push({ t: jetzt, p: kodiere(players) }); neu = true; }
    const grenze = jetzt - CFG.behaltePunkteTage * 864e5;
    const tk = (t) => new Date(t).toDateString();
    const heute = tk(jetzt), gesehen = new Set();
    return { snaps: snaps.filter((s) => s.t >= grenze).filter((s) => { const k = tk(s.t); if (k === heute) return true; if (gesehen.has(k)) return false; gesehen.add(k); return true; }), neu };
  }

  // ================================================================ 2. TRUPPEN (Format wie truppen-verlauf.js)
  const UNITS = { spear: { bh: 1, g: 'def' }, sword: { bh: 1, g: 'def' }, axe: { bh: 1, g: 'off' }, archer: { bh: 1, g: 'def' }, spy: { bh: 2, g: '' }, light: { bh: 4, g: 'off' }, marcher: { bh: 5, g: 'off' }, heavy: { bh: 6, g: 'def' }, ram: { bh: 5, g: 'off' }, catapult: { bh: 8, g: 'off' }, knight: { bh: 10, g: '' }, snob: { bh: 100, g: '' } };
  const RAUBEINH = ['spear', 'sword', 'axe', 'archer', 'light', 'marcher', 'heavy'];   // Einheiten, die auf Raubzug gehen können
  const TRAGE = { spear: 25, sword: 15, axe: 10, archer: 10, light: 80, marcher: 50, heavy: 50 };   // Tragekapazität je Einheit (nur raubzugfähige)
  const uInfo = (u) => UNITS[u] || { bh: 0, g: '' };

  // ---------------------------------------------------------------- Raubzug-Modell (Maximum pro Tag)
  // Beute je Lauf einer Stufe: R = Stufenfaktor * Tragekapazität.  Dauer: ((R^2 * 100)^Exponent + Basis-Sekunden) * Faktor.
  // Die Welt-Konstanten stehen im Quelltext der Raubzug-Seite (Exponent, Basis-Sekunden, Faktor, Stufenfaktoren, Trage-Faktor).
  const SKEY2 = 'gi_scav_' + gd.world;
  const SCAV_STANDARD = { exp: 0.45, ini: 1800, fac: 1, lf: [0.1, 0.25, 0.5, 0.75], carryF: 1, quelle: 'Standardwerte' };
  async function ladeScavKonst() {
    try { const c = JSON.parse(localStorage.getItem(SKEY2)); if (c && c.k && Date.now() - c.t < 30 * 864e5) return c.k; } catch (x) { /* neu lesen */ }
    try {
      const html = await holeText(`${location.origin}/game.php?${gd.village ? 'village=' + gd.village.id + '&' : ''}screen=place&mode=scavenge`);
      const num = (re) => { const m = html.match(re); return m ? parseFloat(m[1]) : null; };
      const lf = [...html.matchAll(/"loot_factor"\s*:\s*([0-9.]+)/g)].map((m) => parseFloat(m[1])).filter((v) => v > 0 && v <= 1).slice(0, 4);
      const k = { exp: num(/"duration_exponent"\s*:\s*([0-9.]+)/), ini: num(/"duration_initial_seconds"\s*:\s*([0-9.]+)/), fac: num(/"duration_factor"\s*:\s*([0-9.]+)/), lf, carryF: num(/"unit_carry_factor"\s*:\s*([0-9.]+)/) || 1, quelle: 'aus dem Spiel gelesen' };
      if (!(k.exp > 0 && k.ini >= 0 && k.fac > 0 && lf.length === 4 && lf.every((v, i) => i === 0 || v > lf[i - 1]))) throw new Error('Konstanten nicht gefunden');
      try { localStorage.setItem(SKEY2, JSON.stringify({ t: Date.now(), k })); } catch (x) { /* ignorieren */ }
      return k;
    } catch (x) { return SCAV_STANDARD; }
  }
  // Höchste Beute pro Sekunde in einem Dorf mit Tragekapazität c: Kapazität in kleinen Schritten immer der Stufe geben, die den größten Zuwachs bringt
  function maxRateProSek(c, K) {
    const g = (R) => (R <= 0 ? 0 : R / ((Math.pow(R * R * 100, K.exp) + K.ini) * K.fac));
    const steps = 2000, d = c / steps, alloc = K.lf.map(() => 0);
    for (let i = 0; i < steps; i++) {
      let b = 0, bg = -1;
      K.lf.forEach((l, k) => { const gain = g(l * (alloc[k] + d)) - g(l * alloc[k]); if (gain > bg) { bg = gain; b = k; } });
      alloc[b] += d;
    }
    return K.lf.reduce((a, l, k) => a + g(l * alloc[k]), 0);
  }
  const TKEY = 'tv_hist_' + gd.world;
  const ladeTHist = () => { try { const h = JSON.parse(localStorage.getItem(TKEY)); return h && typeof h === 'object' ? h : {}; } catch (e) { return {}; } };
  function speichereTHist(h) {
    const keys = Object.keys(h).sort();
    while (keys.length > CFG.behalteTruppenTage) delete h[keys.shift()];
    try { localStorage.setItem(TKEY, JSON.stringify(h)); return true; } catch (e) { return false; }
  }
  function parseTruppen(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const stand = ((doc.body.textContent || '').match(/Zuletzt aktualisiert:\s*(\d{2}\.\d{2}\.\d{2,4}\s+\d{1,2}:\d{2})/) || [])[1] || '';
    let tab = null;
    doc.querySelectorAll('table').forEach((t) => {
      if (tab || !t.rows.length) return;
      const cells = [...t.rows[0].cells];
      if (cells.length <= 25 && cells.filter((c) => c.querySelector('img[src*="unit_"]')).length >= 3) tab = t;
    });
    if (!tab) return { stand, u: [], rows: [] };
    const spalten = [];
    [...tab.rows[0].cells].forEach((c, i) => {
      const im = c.querySelector('img[src*="unit_"]');
      const m = im && (im.getAttribute('src') || '').match(/unit_([a-z]+)\./);
      if (m) spalten.push({ i, u: m[1] });
    });
    const zahl = (s) => { const z = String(s || '').replace(/[\s.]/g, ''); return /^\d+$/.test(z) ? parseInt(z, 10) : null; };
    const rows = [];
    [...tab.rows].slice(1).forEach((tr) => {
      const a = tr.querySelector('a');
      if (!a || /^zusammenfassung/i.test(tr.cells[0].textContent.trim())) return;
      const mid = (a.getAttribute('href') || '').match(/[?&]id=(\d+)/);
      const name = a.textContent.trim();
      rows.push({ id: mid ? mid[1] : 'n:' + name, name, punkte: zahl(tr.cells[1] && tr.cells[1].textContent) || 0, vals: spalten.map((s) => zahl(tr.cells[s.i] && tr.cells[s.i].textContent)) });
    });
    return { stand, u: spalten.map((s) => s.u), rows };
  }
  async function leseTruppen() {
    const url = `${location.origin}/game.php?${gd.village ? 'village=' + gd.village.id + '&' : ''}screen=ally&mode=members_troops`;
    const p = parseTruppen(await holeText(url));
    if (!p.rows.length) throw new Error('keine Truppentabelle gefunden');
    const hist = ladeTHist(), key = tagKey(new Date()), alt = hist[key];
    const snap = { t: p.stand, u: p.u, p: {} };
    p.rows.forEach((r) => {
      let vals = r.vals;
      const o = alt && alt.p[r.id];
      if (o && alt.u.join() === p.u.join()) vals = vals.map((v, i) => (v == null && o[2][i] != null ? o[2][i] : v));
      snap.p[r.id] = [r.name, r.punkte, vals];
    });
    hist[key] = snap;
    return { ok: speichereTHist(hist), n: p.rows.length, frei: p.rows.filter((r) => r.vals.some((v) => v != null)).length };
  }
  // Je Spieler: Off+Deff-BH und Tragekapazität der raubzugfähigen Truppen (null = nicht freigegeben)
  function truppenWerte(snap) {
    const out = new Map();
    Object.entries(snap.p).forEach(([id, [, , vals]]) => {
      const sum = (f) => { let s = 0; for (let i = 0; i < snap.u.length; i++) { const U = uInfo(snap.u[i]); if (!f(snap.u[i], U)) continue; if (vals[i] == null) return null; s += vals[i] * U.bh; } return s; };
      const off = sum((u, U) => U.g === 'off'), def = sum((u, U) => U.g === 'def');
      let kap = 0;
      for (let i = 0; i < snap.u.length; i++) { if (!RAUBEINH.includes(snap.u[i])) continue; if (vals[i] == null) { kap = null; break; } kap += vals[i] * (TRAGE[snap.u[i]] || 0); }
      out.set(id, { od: off != null && def != null ? off + def : null, kap });
    });
    return out;
  }

  // Truppen je Dorf eines Spielers (Stamm > Mitglieder > Truppen > Spieler auswählen): Tragekapazität der raubzugfähigen Truppen pro Dorf
  const DKEY = 'gi_dorf_' + gd.world;
  const ladeDorfKap = () => { try { const o = JSON.parse(localStorage.getItem(DKEY)); return (o && o.p) || {}; } catch (e) { return {}; } };
  function parseDoerfer(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    let tab = null;
    doc.querySelectorAll('table').forEach((t) => {
      if (tab || !t.rows.length) return;
      const cells = [...t.rows[0].cells];
      if (cells.length <= 25 && cells.filter((c) => c.querySelector('img[src*="unit_"]')).length >= 3) tab = t;
    });
    if (!tab) return null;
    const spalten = [];
    [...tab.rows[0].cells].forEach((c, i) => {
      const im = c.querySelector('img[src*="unit_"]');
      const m = im && (im.getAttribute('src') || '').match(/unit_([a-z]+)\./);
      if (m) spalten.push({ i, u: m[1] });
    });
    const zahl = (x) => { const z = String(x || '').replace(/[\s.]/g, ''); return /^\d+$/.test(z) ? parseInt(z, 10) : null; };
    const kaps = [];
    for (const tr of [...tab.rows].slice(1)) {
      if (/^zusammenfassung/i.test(tr.cells[0].textContent.trim())) continue;
      let kap = 0;
      for (const sp of spalten) {
        if (!RAUBEINH.includes(sp.u)) continue;
        const v = zahl(tr.cells[sp.i] && tr.cells[sp.i].textContent);
        if (v == null) return null;   // nicht freigegeben
        kap += v * (TRAGE[sp.u] || 0);
      }
      kaps.push(kap);
    }
    return kaps.length ? kaps : null;
  }
  async function leseDoerfer(ids, fortschritt) {
    const basis = `${location.origin}/game.php?${gd.village ? 'village=' + gd.village.id + '&' : ''}screen=ally&mode=members_troops`;
    const out = {};
    let n = 0;
    for (const id of ids) {
      n++;
      fortschritt(`Truppen je Dorf: Spieler ${n} von ${ids.length}…`);
      try { const k = parseDoerfer(await holeText(`${basis}&player_id=${id}`)); if (k) out[id] = k; } catch (e) { /* Spieler überspringen */ }
      await sleep(CFG.pauseMs);
    }
    try { localStorage.setItem(DKEY, JSON.stringify({ t: Date.now(), p: out })); } catch (e) { /* ignorieren */ }
    return out;
  }

  // ================================================================ 3. RAUBZÜGE (Format wie raubzug-auswertung.js)
  const NUM = /^(\d+|\d{1,3}(\.\d{3})+)$/;
  const RKEY = 'rz_hist_' + gd.world, EKEY = 'rz_eich_' + gd.world;
  const ladeRHist = () => { try { const h = JSON.parse(localStorage.getItem(RKEY)); return h && typeof h === 'object' ? h : {}; } catch (e) { return {}; } };
  function speichereRHist(h) {
    const keys = Object.keys(h).sort();
    while (keys.length > CFG.behalteRaubTage) delete h[keys.shift()];
    try { localStorage.setItem(RKEY, JSON.stringify(h)); return true; } catch (e) { return false; }
  }
  function parseRangliste(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const rows = [];
    const t = doc.querySelector('table[id$="ranking_table"]');
    if (!t) return { rows };
    const kopf = [...(t.querySelector('tr') ? t.querySelector('tr').children : [])].map((c) => c.textContent.trim().toLowerCase());
    const iW = kopf.findIndex((h) => h.startsWith('punkte'));
    const iD = kopf.findIndex((h) => h.startsWith('datum'));
    const zahl = (x) => { const z = String(x || '').replace(/\s/g, ''); return NUM.test(z) ? parseInt(z.replace(/\./g, ''), 10) : null; };
    t.querySelectorAll('tr').forEach((tr) => {
      const a = tr.querySelector('a[href*="screen=info_player"]');
      if (!a) return;
      const m = (a.getAttribute('href') || '').match(/[?&]id=(\d+)/);
      if (!m) return;
      const cells = [...tr.children].map((td) => td.textContent.trim().replace(/\s+/g, ' '));
      let wert = iW >= 0 ? zahl(cells[iW]) : null;
      if (wert == null) for (let i = cells.length - 1; i >= 1; i--) { const z = zahl(cells[i]); if (z != null) { wert = z; break; } }
      if (wert == null) return;
      rows.push({ id: m[1], wert, rang: zahl(cells[0]), datum: iD >= 0 ? cells[iD] : '' });
    });
    return { rows };
  }
  async function ladeRangliste(fortschritt) {
    const basis = `${location.origin}/game.php?village=${gd.village.id}&screen=ranking&mode=in_a_day&type=${CFG.typRaubzug}`;
    const werte = new Map(), raenge = new Set();
    let n = 0, leer = 0;
    const lueckenlos = () => { let k = 0; while (raenge.has(k + 1)) k++; return k; };
    while (n < CFG.maxSeiten) {
      const html = await holeText(`${basis}&offset=${lueckenlos()}`);
      n++;
      const { rows } = parseRangliste(html);
      if (n === 1 && !rows.length) throw new Error('Keine Ranglisten-Zeilen erkannt');
      const rvorher = raenge.size;
      rows.forEach((r) => {
        const alt = werte.get(r.id);
        if (!alt || alt.wert < r.wert) werte.set(r.id, { wert: r.wert, datum: r.datum, rang: r.rang });
        if (r.rang != null) raenge.add(r.rang);
      });
      fortschritt(`Raubzug-Rangliste: Seite ${n} (${werte.size} Spieler)…`);
      await sleep(CFG.pauseMs);
      if (!rows.length) break;
      if (raenge.size - rvorher === 0) { if (++leer >= 2) break; } else leer = 0;
    }
    return werte;
  }
  const alterInTagen = (datum) => {
    const t = (datum || '').trim();
    if (/^heute$/i.test(t)) return 0;
    if (/^gestern$/i.test(t)) return 1;
    const m = t.match(/^(\d{2})\.(\d{2})\.(\d{4})/);
    if (!m) return null;
    const h = new Date(); h.setHours(0, 0, 0, 0);
    return Math.round((h - new Date(+m[3], +m[2] - 1, +m[1])) / 864e5);
  };
  const datumAbs = (datum) => {
    const t = (datum || '').trim();
    const f = (d) => [d.getDate(), d.getMonth() + 1, d.getFullYear()].map((x, i) => String(x).padStart(i < 2 ? 2 : 4, '0')).join('.');
    if (/^heute$/i.test(t)) return f(new Date());
    if (/^gestern$/i.test(t)) { const d = new Date(); d.setDate(d.getDate() - 1); return f(d); }
    return t || '';
  };
  const sollProTag = (punkte, doerfer, C) => (!doerfer || !punkte ? 0 : doerfer * C * (1 - Math.exp(-(punkte / doerfer) / CFG.sollP0)));
  function berechneEichung(raub, players) {
    const byId = new Map(players.map((p) => [p.id, p]));
    const werte = [];
    raub.forEach((e, id) => {
      if (e.rang == null || e.rang > CFG.eichTop) return;
      const a = alterInTagen(e.datum);
      if (a == null || a > CFG.eichMaxAlter) return;
      const p = byId.get(id);
      if (!p || !p.doerfer || !p.punkte) return;
      werte.push(e.wert / p.doerfer / (1 - Math.exp(-(p.punkte / p.doerfer) / CFG.sollP0)));
    });
    if (werte.length < CFG.eichMinAnzahl) return null;
    const c = median(werte) / (CFG.eichZiel / 100);
    return c >= CFG.eichMin && c <= CFG.eichMax ? { C: Math.round(c), n: werte.length, t: Date.now() } : null;
  }
  function bestimmeC(raub, players) {
    let e = null;
    try { e = JSON.parse(localStorage.getItem(EKEY)); } catch (x) { e = null; }
    if (!(e && e.C)) e = null;
    const frisch = e && (Date.now() - e.t) < CFG.eichTage * 864e5;
    if (!frisch && raub) {
      const neu = berechneEichung(raub, players);
      if (neu) { e = neu; try { localStorage.setItem(EKEY, JSON.stringify(e)); } catch (x) { /* ignorieren */ } }
    }
    return e ? e.C : CFG.sollMax;
  }

  // ================================================================ Auswertung
  let ergebnis = null;
  let sort = { k: 'gesamt', dir: -1 };
  const cap = (x) => Math.min(CFG.scoreMax, Math.max(CFG.scoreMin, x));
  const klasseVon = (x) => (x == null ? '' : x >= 100 ? 'ok' : x >= 75 ? 'mid' : 'bad');
  const farbeVon = (kl) => ({ ok: GREEN, mid: ORANGE, bad: RED, '': '#000000' }[kl]);

  async function starten(neuLesen) {
    const e = speichereEinst();
    const tags = e.tags.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean);
    if (!tags.length) return setStatus('Bitte mindestens einen Stamm-Tag eingeben.', true);
    if (!(e.wp + e.wt + e.wr + e.wd + e.wa > 0)) return setStatus('Mindestens ein Gewicht muss größer als 0 sein.', true);
    q('#gi-start').disabled = true; q('#gi-auswerten').disabled = true;
    const hinweise = [];
    try {
      setStatus('Lade Welt-Daten…');
      const [pt, at] = await Promise.all([holeText(location.origin + '/map/player.txt'), holeText(location.origin + '/map/ally.txt')]);
      const players = pt.trim().split('\n').map((l) => { const c = l.split(','); return { id: c[0], name: dec(c[1]), ally: c[2], doerfer: +c[3], punkte: +c[4] }; });
      const allies = at.trim().split('\n').map((l) => { const c = l.split(','); return { id: c[0], tag: dec(c[2]) }; });
      const tl = tags.map((t) => t.toLowerCase());
      const al = allies.filter((a) => tl.includes(a.tag.toLowerCase()));
      tags.filter((t) => !al.some((a) => a.tag.toLowerCase() === t.toLowerCase())).forEach((t) => hinweise.push(`Stamm-Tag "${t}" nicht gefunden.`));
      const tagVon = {}; al.forEach((a) => (tagVon[a.id] = a.tag));
      const members = players.filter((p) => tagVon[p.ally]);
      if (!members.length) throw new Error('Keine Spieler zu den eingegebenen Tags gefunden.');
      const jetzt = Date.now();

      let raub = null;
      if (neuLesen) {
        const m = messenPunkte(ladeSnaps(), players, jetzt);   // hält nebenbei den Punkte-Verlauf aktuell
        if (!speichereSnaps(m.snaps)) hinweise.push('Punkte-Messung konnte nicht gespeichert werden.');
        setStatus('Lese Truppenübersicht…');
        try { const t = await leseTruppen(); if (!t.ok) hinweise.push('Truppen konnten nicht gespeichert werden.'); } catch (x) { hinweise.push('Truppenübersicht nicht lesbar (' + x.message + ') – gespeicherte Werte werden verwendet.'); }
        if (e.raubNeu) {
          try { raub = await ladeRangliste(setStatus); } catch (x) { hinweise.push('Raubzug-Rangliste nicht lesbar (' + x.message + ') – gespeicherte Werte werden verwendet.'); }
        }
      }
      setStatus('Werte aus…');
      const C = bestimmeC(raub, players);
      const K = await ladeScavKonst();
      hinweise.push(`Raubzug-Konstanten (${K.quelle}): Stufen ${K.lf.map((x) => Math.round(x * 100) + ' %').join(' / ')}, Exponent ${K.exp}, Basis ${K.ini} s, Faktor ${K.fac}`);

      // Raubzug-Rekorde: frisch gelesen (und gespeichert) oder zuletzt gespeicherte
      const rHist = ladeRHist(), heuteKey = tagKey(new Date());
      const rekord = new Map();   // id -> { v, datum }
      if (raub) {
        members.forEach((p) => { const r = raub.get(p.id); rekord.set(p.id, { v: r ? r.wert : 0, datum: r ? datumAbs(r.datum) : '' }); });
        const tag = rHist[heuteKey] || (rHist[heuteKey] = {});
        const snap = tag.rekord || (tag.rekord = { p: {} });
        rekord.forEach((r, id) => { snap.p[id] = [r.v, 1, r.datum]; });
        if (!speichereRHist(rHist)) hinweise.push('Raubzug-Werte konnten nicht gespeichert werden.');
      } else {
        const keys = Object.keys(rHist).filter((k) => rHist[k] && rHist[k].rekord).sort();
        if (keys.length) {
          const letzter = keys[keys.length - 1];
          Object.entries(rHist[letzter].rekord.p).forEach(([id, a]) => rekord.set(id, { v: a[0], datum: a[2] || '' }));
          hinweise.push(`Raubzug-Werte vom ${letzter.split('-').reverse().join('.')} (gespeichert).`);
        } else hinweise.push('Keine Raubzug-Werte vorhanden – bitte „Alles auslesen“ mit Raubzug-Rangliste ausführen.');
      }

      // Truppen: aktueller Stand = letzter gespeicherter Tag
      const tHist = ladeTHist(), tKeys = Object.keys(tHist).sort();
      const tLatest = tKeys.length ? tKeys[tKeys.length - 1] : null;
      const tNow = tLatest ? truppenWerte(tHist[tLatest]) : new Map();
      if (tLatest && tLatest < heuteKey) hinweise.push(`Truppen-Stand vom ${tLatest.split('-').reverse().join('.')} (nicht von heute).`);
      if (!tLatest) hinweise.push('Keine Truppendaten vorhanden.');
      let dorfKap = {};
      if (e.dorf) {
        if (neuLesen) dorfKap = await leseDoerfer(members.filter((p) => tNow.get(p.id) && tNow.get(p.id).od != null).map((p) => p.id), setStatus);
        else dorfKap = ladeDorfKap();
      }

      const rows = members.map((p) => {
        const r = { id: p.id, name: p.name, tag: tagVon[p.ally], punkte: p.punkte, doerfer: p.doerfer };
        const tn = tNow.get(p.id);
        r.bh = tn ? tn.od : null;
        r.kap = tn && tn.kap != null ? tn.kap * K.carryF : null;
        r.truppenStatus = !tn ? 'fehlt' : tn.od == null ? 'frei' : 'ok';
        r.dichte = r.bh != null && p.punkte ? (r.bh / p.punkte) * 1000 : null;
        const rk = rekord.get(p.id);
        const soll = sollProTag(p.punkte, p.doerfer, C);
        r.quote = rk && soll > 0 ? (rk.v / soll) * 100 : null;
        r.beute = rk ? rk.v : null;
        r.rekordDatum = rk ? rk.datum : '';
        r.rekordAlter = rk ? alterInTagen(rk.datum) : null;
        // theoretisches Maximum pro Tag: Truppen gleichmäßig auf die Dörfer, beste Stufen-Aufteilung, durchgehend wiederholt
        const dk = dorfKap[p.id];
        if (dk && dk.length) { r.maxTag = dk.reduce((a, c) => a + maxRateProSek(c * K.carryF, K) * 86400, 0); r.maxArt = 'je Dorf'; }
        else if (r.kap > 0 && p.doerfer > 0) { r.maxTag = maxRateProSek(r.kap / p.doerfer, K) * 86400 * p.doerfer; r.maxArt = 'geschätzt (gleichmäßig)'; }
        else { r.maxTag = null; r.maxArt = ''; }
        r.ausl = rk && r.maxTag > 0 ? (rk.v / r.maxTag) * 100 : null;   // Rekord-Beute in % des Maximums
        return r;
      });

      // Referenzen: fester Wert oder Median der ausgewerteten Spieler
      { const nD = rows.filter((r) => r.maxArt === 'je Dorf').length, nG = rows.filter((r) => r.maxArt && r.maxArt !== 'je Dorf').length; if (nD || nG) hinweise.push(`Max. Beute/Tag: ${nD} Spieler aus den Truppen je Dorf berechnet${nG ? `, ${nG} geschätzt (Truppen gleichmäßig auf die Dörfer verteilt)` : ''}.`); }
      const refs = [['P', 'punkte', e.refP, 'Punkte'], ['T', 'bh', e.refT, 'Off+Deff-BH'], ['D', 'dichte', e.refD, 'BH je 1.000 Punkte'], ['A', 'ausl', e.refA, 'Beute in % vom Maximum']];
      const ref = {};
      const refText = [];
      refs.forEach(([k, f, fest, name]) => {
        const werte = rows.map((r) => r[f]).filter((v) => v != null && v > 0);
        if (fest !== '' && !isNaN(+fest) && +fest > 0) { ref[k] = +fest; refText.push(`${name}: ${fmt(+fest)} (fest)`); }
        else if (werte.length) { ref[k] = median(werte); refText.push(`${name}: ${fmt(ref[k] < 100 ? Math.round(ref[k] * 10) / 10 : ref[k])} (Median von ${werte.length})`); }
        else ref[k] = null;
      });
      const ant = (v, rf) => (v != null && rf ? (v / rf) * 100 : null);
      rows.forEach((r) => {
        r.ep = ant(r.punkte, ref.P); r.et = ant(r.bh, ref.T); r.ed = ant(r.dichte, ref.D); r.ea = ant(r.ausl, ref.A);
        r.er = r.quote != null ? (r.quote / e.raubZiel) * 100 : null;
        const teile = [[r.ep, e.wp], [r.et, e.wt], [r.er, e.wr], [r.ed, e.wd], [r.ea, e.wa]].filter((x) => x[0] != null && x[1] > 0);
        const wsum = teile.reduce((a, x) => a + x[1], 0);
        r.gesamt = teile.length ? Math.exp(teile.reduce((a, x) => a + x[1] * Math.log(cap(x[0]) / 100), 0) / wsum) * 100 : null;
        r.hinweis = hinweisFuer(r);
      });
      hinweise.unshift('Referenz (= 100 %): ' + refText.join(' | ') + ` | Raubzug-Quote: ${e.raubZiel} % (C = ${fmt(C)})`);
      hinweise.unshift(gewText(e));
      ergebnis = { rows, hinweise, e, jetzt };
      zeigeErgebnis();
    } catch (x) {
      console.error(x);
      setStatus('Fehler: ' + x.message, true);
    } finally {
      q('#gi-start').disabled = false; q('#gi-auswerten').disabled = false;
    }
  }
  const gewText = (e) => `Gewichte: Punkte ${e.wp} / Truppen ${e.wt} / Raubzug-Quote ${e.wr} / Truppen je Punkt ${e.wd} / Raubzug je Truppe ${e.wa}`;

  // Kurzer Hinweis, wo das Ungleichgewicht liegt
  function hinweisFuer(r) {
    const h = [];
    if (r.truppenStatus === 'frei' || r.truppenStatus === 'fehlt') h.push('Truppen nicht freigegeben');
    if (r.ed != null && r.ed < 60) h.push('Wenig Truppen für die Punkte');
    if (r.ea != null && r.ea < 50) h.push('Truppen kaum auf Raubzug');
    else if (r.er != null && r.er < 50) h.push('Raubzug-Quote niedrig');
    if (r.rekordAlter != null && r.rekordAlter > 14) h.push('Raubzug-Rekord alt');
    return h.join('; ');
  }

  // ================================================================ Spalten (gemeinsam für Tabelle, Kopieren, BB-Code, CSV, Bild)
  const pc = (v, d) => fmtP(v, d);
  const COLS = [
    { k: 'name', t: 'Spieler', txt: (r) => r.name, val: (r) => r.name, kompakt: 1 },
    { k: 'tag', t: 'Stamm', txt: (r) => r.tag, val: (r) => r.tag, stamm: 1, kompakt: 1 },
    { k: 'ed', t: 'Truppen/Punkt', num: 1, txt: (r) => pc(r.ed), val: (r) => r.ed, kl: (r) => klasseVon(r.ed), title: 'Faktor Truppen zu Punkten: Off+Deff-BH je 1.000 Punkte im Verhältnis zur Referenz', kompakt: 1 },
    { k: 'ea', t: 'Raubzug/Truppe', num: 1, txt: (r) => pc(r.ea), val: (r) => r.ea, kl: (r) => klasseVon(r.ea), title: 'Faktor Raubzug zu Truppen: Rekord-Beute in % des theoretischen Maximums, verglichen mit der Referenz', kompakt: 1 },
    { k: 'dichte', t: 'BH je 1.000 Pkt', num: 1, txt: (r) => (r.dichte == null ? '–' : fmt(r.dichte)), val: (r) => r.dichte, kompakt: 1 },
    { k: 'maxTag', t: 'Max. Beute/Tag', num: 1, txt: (r) => fmt(r.maxTag), val: (r) => r.maxTag, title: 'Theoretisches Maximum an Raubzug-Beute pro Tag aus den Truppen jedes Dorfes: beste Aufteilung auf die 4 Stufen, durchgehend wiederholt, alle Stufen freigeschaltet (ohne Dorf-Daten: Truppen gleichmäßig auf die Dörfer verteilt)', kompakt: 1 },
    { k: 'hinweis', t: 'Hinweis', txt: (r) => r.hinweis, val: (r) => r.hinweis, grau: 1, kompakt: 1 },
    { k: 'gesamt', t: 'Gesamt', num: 1, txt: (r) => pc(r.gesamt), val: (r) => r.gesamt, kl: (r) => klasseVon(r.gesamt), fett: 1 },
    { k: 'ep', t: 'Punkte', num: 1, txt: (r) => pc(r.ep), val: (r) => r.ep, kl: (r) => klasseVon(r.ep), title: 'Punkte im Verhältnis zur Referenz' },
    { k: 'et', t: 'Truppen', num: 1, txt: (r) => pc(r.et), val: (r) => r.et, kl: (r) => klasseVon(r.et), title: 'Off+Deff-Bauernhofplätze im Verhältnis zur Referenz' },
    { k: 'er', t: 'Raubzug', num: 1, txt: (r) => pc(r.er), val: (r) => r.er, kl: (r) => klasseVon(r.er), title: 'Raubzug-Quote im Verhältnis zur Ziel-Quote' },
    { k: 'punkte', t: 'Punkte aktuell', num: 1, txt: (r) => fmt(r.punkte), val: (r) => r.punkte },
    { k: 'doerfer', t: 'Dörfer', num: 1, txt: (r) => fmt(r.doerfer), val: (r) => r.doerfer },
    { k: 'bh', t: 'Off+Deff-BH', num: 1, txt: (r) => fmt(r.bh), val: (r) => r.bh },
    { k: 'quote', t: 'Raubzug-Quote', num: 1, txt: (r) => pc(r.quote), val: (r) => r.quote },
    { k: 'beute', t: 'Raubzug-Beute', num: 1, txt: (r) => fmt(r.beute), val: (r) => r.beute },
    { k: 'rekordDatum', t: 'Rekord am', txt: (r) => r.rekordDatum || '–', val: (r) => r.rekordDatum },
    { k: 'ausl', t: 'Beute in % vom Max.', num: 1, txt: (r) => (r.ausl == null ? '–' : r.ausl.toFixed(1).replace('.', ',') + ' %'), val: (r) => r.ausl },
    { k: 'maxArt', t: 'Max. berechnet', txt: (r) => r.maxArt || '–', val: (r) => r.maxArt, title: 'Je Dorf = aus den Truppen jedes Dorfes; geschätzt = Truppen gleichmäßig auf alle Dörfer verteilt' },
    { k: 'kap', t: 'Tragekapazität', num: 1, txt: (r) => fmt(r.kap), val: (r) => r.kap, title: 'Tragekapazität aller raubzugfähigen Truppen' },
  ];
  const spalten = () => COLS.filter((c) => (ergebnis.e.details || c.kompakt) && (!c.stamm || ergebnis.e.stamm));

  function sortiert() {
    const c = COLS.find((x) => x.k === sort.k) || COLS[2];
    return [...ergebnis.rows].sort((a, b) => {
      const x = c.val(a), y = c.val(b);
      if (x == null && y == null) return 0;
      if (x == null || x === '') return 1;
      if (y == null || y === '') return -1;
      return typeof x === 'string' ? x.localeCompare(y, 'de') * sort.dir : (x - y) * sort.dir;
    });
  }

  function zeigeErgebnis() {
    q('#gi-result').style.display = 'block';
    setStatus(`Fertig: ${ergebnis.rows.length} Spieler ausgewertet (${new Date(ergebnis.jetzt).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' })}).`);
    renderTabelle();
  }

  function renderTabelle() {
    if (!ergebnis) return;
    ergebnis.e = Object.assign(ergebnis.e, { stamm: q('#gi-stamm').checked, details: q('#gi-details').checked });
    const rows = sortiert(), cols = spalten();
    const ok = rows.filter((r) => r.gesamt != null && r.gesamt >= 100).length, bew = rows.filter((r) => r.gesamt != null).length;
    q('#gi-summary').innerHTML = `<b>${ok} von ${bew}</b> Spielern erreichen im Gesamtwert mindestens 100 %.<br><span style="color:#555">${ergebnis.hinweise.map(esc).join('<br>')}</span>`;
    let h = '<table class="gi-tab"><thead><tr><th>#</th>' + cols.map((c) => `<th data-k="${c.k}" style="cursor:pointer"${c.title ? ` title="${esc(c.title)}"` : ''}>${esc(c.t)}${sort.k === c.k ? (sort.dir > 0 ? ' ▲' : ' ▼') : ''}</th>`).join('') + '</tr></thead><tbody>';
    rows.forEach((r, i) => {
      h += `<tr class="gi-${klasseVon(r.gesamt)}"><td>${i + 1}</td>` + cols.map((c) => {
        const kl = c.kl ? c.kl(r) : '';
        const st = (c.num ? 'text-align:right;' : '') + (kl && c.k !== 'gesamt' ? `color:${farbeVon(kl)};font-weight:bold;` : '') + (c.fett ? 'font-weight:bold;' : '') + (c.grau ? 'color:#8a5a00;' : '');
        return `<td style="${st}">${esc(c.txt(r))}</td>`;
      }).join('') + '</tr>';
    });
    q('#gi-table').innerHTML = h + '</tbody></table>';
    q('#gi-table').querySelectorAll('th[data-k]').forEach((th) => {
      th.onclick = () => { const k = th.dataset.k; sort = { k, dir: sort.k === k ? -sort.dir : (k === 'name' || k === 'tag' ? 1 : -1) }; renderTabelle(); };
    });
  }

  // ================================================================ Export
  function tsv() {
    const cols = spalten();
    const lines = [['#'].concat(cols.map((c) => c.t)).join('\t')];
    sortiert().forEach((r, i) => lines.push([i + 1].concat(cols.map((c) => { const v = c.val(r); return v == null ? '' : typeof v === 'number' ? Math.round(v * 10) / 10 : v; })).join('\t')));
    return lines.join('\n');
  }
  function csv() {
    const z = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const cols = spalten();
    const lines = [['Rang'].concat(cols.map((c) => c.t)).map(z).join(';')];
    sortiert().forEach((r, i) => lines.push([i + 1].concat(cols.map((c) => { const v = c.val(r); return v == null ? '' : typeof v === 'number' ? (Math.round(v * 10) / 10).toString().replace('.', ',') : v; })).map(z).join(';')));
    return '﻿' + lines.join('\r\n');
  }
  function bbCode() {
    const cols = spalten();
    let t = `[b]Gesamt-Ist-Stand Welt ${gd.world}[/b] – Stand ${new Date(ergebnis.jetzt).toLocaleDateString('de-DE')}\n`;
    t += '[table]\n[**]#' + cols.map((c) => '[||]' + c.t).join('') + '[/**]\n';
    sortiert().forEach((r, i) => {
      t += `[*]${i + 1}` + cols.map((c) => {
        let s = c.k === 'name' ? `[player]${r.name}[/player]` : c.txt(r);
        const kl = c.kl ? c.kl(r) : '';
        if (kl) s = `[color=${farbeVon(kl)}][b]${s}[/b][/color]`;
        return '[|]' + s;
      }).join('') + '\n';
    });
    return t + '[/table]\n[i]100 % = Referenz erreicht (Median der Spieler bzw. festes Ziel). Gesamtwert = gewichtetes geometrisches Mittel der fünf Werte.[/i]';
  }
  function bildCanvas() {
    const cols = spalten(), rows = sortiert();
    const S = 2, H = 24, PAD = 8, FONT = '13px Arial, sans-serif', FB = 'bold 13px Arial, sans-serif';
    const mc = document.createElement('canvas').getContext('2d');
    const all = [{ t: '#', txt: (r, i) => String(i + 1) , num: 1 }].concat(cols);
    const txt = (c, r, i) => (c.t === '#' ? String(i + 1) : c.txt(r));
    const br = all.map((c) => { mc.font = FB; let w = mc.measureText(c.t).width; rows.forEach((r, i) => { mc.font = FB; w = Math.max(w, mc.measureText(txt(c, r, i)).width); }); return Math.ceil(w) + PAD * 2; });
    const breite = br.reduce((a, b) => a + b, 0), kopfH = 32, fussH = 22;
    const W = Math.max(breite, 420), Ht = kopfH + H * (rows.length + 1) + fussH;
    const cv = document.createElement('canvas'); cv.width = W * S; cv.height = Ht * S;
    const g = cv.getContext('2d'); g.scale(S, S);
    g.fillStyle = '#f4e4bc'; g.fillRect(0, 0, W, Ht);
    g.textBaseline = 'middle'; g.textAlign = 'left'; g.fillStyle = '#000'; g.font = 'bold 15px Arial, sans-serif';
    g.fillText(`Gesamt-Ist-Stand Welt ${gd.world} – Stand ${new Date(ergebnis.jetzt).toLocaleDateString('de-DE')}`, 10, kopfH / 2);
    g.fillStyle = '#c1a264'; g.fillRect(0, kopfH, W, H);
    const bg = { ok: '#d9efd6', mid: '#fbe8b8', bad: '#f2cccc', '': '#f4e4bc' };
    const zelle = (i, x, y, t, fett, farbe) => { g.font = fett ? FB : FONT; g.fillStyle = farbe; if (all[i].num) { g.textAlign = 'right'; g.fillText(t, x + br[i] - PAD, y + H / 2); } else { g.textAlign = 'left'; g.fillText(t, x + PAD, y + H / 2); } };
    let x = 0; all.forEach((c, i) => { zelle(i, x, kopfH, c.t, true, '#000'); x += br[i]; });
    rows.forEach((r, ri) => {
      const y = kopfH + H * (ri + 1);
      g.fillStyle = bg[klasseVon(r.gesamt)]; g.fillRect(0, y, W, H); g.fillStyle = '#d8c18a'; g.fillRect(0, y + H - 1, W, 1);
      x = 0;
      all.forEach((c, i) => {
        const kl = c.kl ? c.kl(r) : '';
        zelle(i, x, y, txt(c, r, ri), !!(c.fett || kl), c.grau ? '#8a5a00' : kl && c.k !== 'gesamt' ? farbeVon(kl) : '#000');
        x += br[i];
      });
    });
    g.fillStyle = '#555'; g.font = '11px Arial, sans-serif'; g.textAlign = 'left';
    g.fillText('100 % = Referenz erreicht (Median bzw. festes Ziel); Gesamtwert = gewichtetes geometrisches Mittel der fünf Werte', 10, Ht - fussH / 2);
    return cv;
  }
  const bildBlob = () => new Promise((res) => bildCanvas().toBlob(res, 'image/png'));
  function dateiLaden(name, data, typ) {
    const b = data instanceof Blob ? data : new Blob([data], { type: typ });
    const url = URL.createObjectURL(b);
    const a = document.createElement('a'); a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
  async function kopieren(text, ok) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
      else { const ta = q('#gi-bb'); q('#gi-bbwrap').style.display = 'block'; ta.value = text; ta.select(); document.execCommand('copy'); }
      msg(ok);
    } catch (e) { msg('Kopieren nicht möglich – bitte CSV nutzen.', true); }
  }
  function msg(t, fehler) { const el = q('#gi-msg'); el.textContent = t; el.style.color = fehler ? RED : GREEN; }
  function setStatus(t, fehler) { const el = q('#gi-status'); el.textContent = t; el.style.color = fehler ? RED : '#000'; }

  // ================================================================ Fenster
  function bauen() {
    if (document.getElementById('gi-box')) return;
    const style = document.createElement('style');
    style.textContent = `
      #gi-box{position:fixed;top:4vh;left:50%;transform:translateX(-50%);width:min(1250px,96vw);max-height:92vh;overflow:auto;z-index:99999;background:#f4e4bc;border:2px solid #7d510f;padding:12px;font-size:12px;color:#000;box-shadow:0 4px 20px rgba(0,0,0,.5)}
      #gi-box h3{margin:0 0 8px}
      #gi-box .gi-close{position:absolute;right:8px;top:6px;cursor:pointer;font-size:18px;font-weight:bold}
      #gi-box textarea{width:100%;box-sizing:border-box}
      #gi-box input[type=number]{width:55px}
      #gi-box .gi-tab{border-collapse:collapse;width:100%}
      #gi-box .gi-tab th{background:#c1a264;padding:3px 6px;text-align:left;white-space:nowrap}
      #gi-box .gi-tab td{padding:2px 6px;border-bottom:1px solid #d8c18a;white-space:nowrap}
      #gi-box .gi-ok td{background:#d9efd6}#gi-box .gi-mid td{background:#fbe8b8}#gi-box .gi-bad td{background:#f2cccc}
      #gi-box button{margin:4px 6px 4px 0;cursor:pointer}
      #gi-table{max-height:52vh;overflow:auto;margin-top:6px}
    `;
    document.head.appendChild(style);
    const e = ladeEinst();
    const box = document.createElement('div');
    box.id = 'gi-box';
    box.innerHTML = `
      <span class="gi-close" title="Schließen">×</span>
      <h3>Gesamt-Ist-Stand – Welt ${esc(gd.world)}</h3>
      <p><b>Stamm-Tags</b> (einer pro Zeile oder mit Komma getrennt)<br><textarea id="gi-tags" rows="2" placeholder="z. B. ABC, XYZ">${esc(e.tags)}</textarea></p>
      <details><summary><b>Einstellungen</b> (Gewichte, Referenzen)</summary>
        <p>Gewichte (Verhältnis zählt): Punkte <input type="number" id="gi-wp" min="0" max="100" value="${e.wp}"> Truppen <input type="number" id="gi-wt" min="0" max="100" value="${e.wt}"> Raubzug-Quote <input type="number" id="gi-wr" min="0" max="100" value="${e.wr}">
        Truppen je Punkt <input type="number" id="gi-wd" min="0" max="100" value="${e.wd}"> Raubzug je Truppe <input type="number" id="gi-wa" min="0" max="100" value="${e.wa}"><br>
        Raubzug-Ziel-Quote: <input type="number" id="gi-rz" min="10" max="300" value="${e.raubZiel}"> % (ab dieser Quote 100 %)<br>
        Feste Referenzen (leer = Median der ausgewerteten Spieler): Punkte <input type="number" id="gi-refp" min="0" value="${esc(e.refP)}" placeholder="Median">
        Off+Deff-BH <input type="number" id="gi-reft" min="0" value="${esc(e.refT)}" placeholder="Median">
        BH je 1.000 Punkte <input type="number" id="gi-refd" min="0" value="${esc(e.refD)}" placeholder="Median">
        Beute in % vom Maximum <input type="number" id="gi-refa" min="0" step="0.1" value="${esc(e.refA)}" placeholder="Median"></p>
      </details>
      <label><input type="checkbox" id="gi-dorf"${e.dorf ? ' checked' : ''}> Truppen je Dorf lesen (genauere Max. Beute/Tag, ein Abruf pro Spieler)</label><br>
      <label><input type="checkbox" id="gi-raubneu"${e.raubNeu ? ' checked' : ''}> Raubzug-Rangliste neu laden (ca. 30 Sekunden; sonst gespeicherte Werte)</label><br>
      <button id="gi-start">Alles auslesen &amp; auswerten</button><button id="gi-auswerten" title="Keine Abrufe, nur gespeicherte Daten">Nur gespeicherte Daten auswerten</button>
      <div id="gi-status" style="margin:4px 0"></div>
      <div id="gi-result" style="display:none">
        <div><label><input type="checkbox" id="gi-stamm"${e.stamm ? ' checked' : ''}> Stamm anzeigen</label> <label><input type="checkbox" id="gi-details"${e.details ? ' checked' : ''}> Detailspalten</label>
          <button id="gi-kopier" title="Für Excel / Google Tabellen">Für Tabelle kopieren</button><button id="gi-csv">CSV</button><button id="gi-png">Bild (PNG)</button><button id="gi-pngcopy">Bild kopieren</button><button id="gi-bbbtn">BB-Code</button></div>
        <div id="gi-msg" style="min-height:16px"></div>
        <div id="gi-summary" style="margin:4px 0"></div>
        <div id="gi-bbwrap" style="display:none"><textarea id="gi-bb" rows="8" readonly></textarea><button id="gi-copy">In Zwischenablage kopieren</button></div>
        <div id="gi-table"></div>
        <p style="margin:8px 0 0;color:#555">Alle Werte sind Prozent der Referenz (100 % = Referenz erreicht, standardmäßig der Median der ausgewerteten Spieler; feste Werte lassen sich unter Einstellungen eintragen). Gesamtwert = gewichtetes geometrisches Mittel, jeder Wert wird dafür auf ${CFG.scoreMin}–${CFG.scoreMax} % begrenzt: ein schwacher Bereich lässt sich nicht durch einen starken ausgleichen. Fehlt ein Wert (z. B. Truppen nicht freigegeben), wird der Gesamtwert aus den übrigen berechnet. <b>Punkte</b>: aktuelle Punkte. <b>Truppen</b>: Off+Deff-Bauernhofplätze. <b>Raubzug</b>: Quote des Rekords ÷ Ziel-Quote (die Quote bezieht Punkte und Dörfer schon ein, sie ist damit zugleich der Faktor Punkte zu Raubzug). <b>Truppen/Punkt</b>: Off+Deff-BH je 1.000 Punkte, zeigt, ob die Truppen zur Größe passen. <b>Raubzug/Truppe</b>: Raubzug-Rekord in % des theoretischen Maximums (siehe „Max. Beute/Tag“), verglichen mit der Referenz; zeigt, wie gut die Truppen auf Raubzug genutzt werden. <b>Max. Beute/Tag</b>: Tragekapazität der raubzugfähigen Truppen (Speer 25, Schwert 15, Axt 10, Bogen 10, LKav 80, ber. Bogen 50, SKav 50), je Dorf bestmöglich auf die vier Raubzug-Stufen verteilt (Beute je Lauf = Stufenfaktor × Kapazität, Dauer = ((Beute² × 100)^Exponent + Basis) × Faktor mit den Konstanten der Welt), 24 Stunden durchgehend neu gestartet. Die Truppen je Dorf werden aus der Truppenübersicht jedes Spielers gelesen; ohne diese Daten wird gleichmäßige Verteilung auf alle Dörfer angenommen. Das ist eine Obergrenze: sie setzt voraus, dass alle Stufen freigeschaltet sind und die Läufe ohne Pause neu gestartet werden.</p>
      </div>`;
    document.body.appendChild(box);
    q('.gi-close').onclick = () => (box.style.display = 'none');
    q('#gi-start').onclick = () => starten(true);
    q('#gi-auswerten').onclick = () => starten(false);
    q('#gi-stamm').onchange = () => { speichereEinst(); renderTabelle(); };
    q('#gi-details').onchange = () => { speichereEinst(); renderTabelle(); };
    q('#gi-kopier').onclick = () => ergebnis && kopieren(tsv(), 'Tabelle kopiert – in Excel oder Google Tabellen mit Strg+V einfügen.');
    q('#gi-csv').onclick = () => ergebnis && dateiLaden(`iststand_${gd.world}_${tagKey(new Date())}.csv`, csv(), 'text/csv;charset=utf-8');
    q('#gi-png').onclick = async () => { if (ergebnis) { dateiLaden(`iststand_${gd.world}_${tagKey(new Date())}.png`, await bildBlob()); msg('Bild gespeichert.'); } };
    q('#gi-pngcopy').onclick = async () => {
      if (!ergebnis) return;
      try {
        if (!(navigator.clipboard && window.ClipboardItem)) throw new Error('nicht unterstützt');
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': bildBlob() })]);
        msg('Bild kopiert – in Discord mit Strg+V einfügen.');
      } catch (x) { msg('Kopieren nicht möglich – bitte „Bild (PNG)“ nutzen.', true); }
    };
    q('#gi-bbbtn').onclick = () => { if (ergebnis) { q('#gi-bbwrap').style.display = 'block'; q('#gi-bb').value = bbCode(); } };
    q('#gi-copy').onclick = () => kopieren(q('#gi-bb').value, 'BB-Code kopiert.');
  }

  function open() {
    bauen();
    document.getElementById('gi-box').style.display = 'block';
    if (!ergebnis && q('#gi-tags').value.trim()) starten(true);   // Stämme bekannt: gleich einlesen
  }

  window.__giIst = { open };

  if (USERSCRIPT_MODE) {
    const b = document.createElement('button');
    b.textContent = 'Gesamt-Ist-Stand';
    b.style.cssText = 'position:fixed;left:8px;bottom:104px;z-index:99998;cursor:pointer';
    b.onclick = open;
    document.body.appendChild(b);
  } else {
    open();
  }
})();
