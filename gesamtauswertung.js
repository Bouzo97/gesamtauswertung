// ==UserScript==
// @name         Gesamtentwicklung (Die Stämme)
// @namespace    die-staemme-gesamtentwicklung
// @version      1.0.0
// @description  Legt Punkte-Wachstum, Truppen-Entwicklung und Raubzüge übereinander und bildet pro Spieler einen Gesamtwert
// @match        https://*.die-staemme.de/game.php*
// @grant        none
// ==/UserScript==

/*
 * Gesamtentwicklung für Die Stämme
 *
 * Liest in einem Durchlauf (nur lesend, keine Aktionen im Spiel):
 *   1. Punkte aller Spieler           (map/player.txt)               -> Verlauf wie im Skript "Punkte-Wachstum"
 *   2. Truppenübersicht des Stammes    (Stamm > Mitglieder > Truppen) -> Verlauf wie im Skript "Truppen-Verlauf"
 *   3. Rangliste "Gesammelte Rohstoffe" (An einem Tag)                -> Raubzug-Rekorde wie im Skript "Raubzug-Auswertung"
 * Die Daten werden im gleichen Format im Browser gespeichert wie bei den drei Einzelskripten, beide Seiten nutzen also dieselben Messungen.
 *
 * Gesamtwert = gewichtetes geometrisches Mittel der Zielerfüllungen (Punkte, Truppen, Raubzüge). Jede Zielerfüllung:
 *   Punkte:   Zuwachs in % / Wochenziel (15 / 12,5 / 10 % nach Größe, auf den Zeitraum umgerechnet)
 *   Truppen:  Wachstum der Off- + Deff-Bauernhofplätze (auf 7 Tage umgerechnet) / Ziel (Standard: Median des Stammes, mind. 2 %)
 *   Raubzug:  Quote (Rekord, Soll aus der Welt-Eichung) / Ziel-Quote (Standard 70 %)
 *
 * Nutzung: Schnellleiste  javascript:$.getScript('https://DEINE-URL/gesamtentwicklung.js');void(0);
 */
(function () {
  'use strict';

  const USERSCRIPT_MODE = false; // true = Button einblenden statt sofort öffnen

  const CFG = {
    // Punkte
    stufen: [{ ab: 0, ziel: 15 }, { ab: 30000, ziel: 12.5 }, { ab: 60000, ziel: 10 }],
    zeitraumTage: 7, minAlterStunden: 6, messAbstandStunden: 6, behaltePunkteTage: 28,
    // Truppen
    behalteTruppenTage: 400, truppenZielMin: 2,
    // Raubzüge
    pauseMs: 250, maxSeiten: 400, typRaubzug: 'scavenge',
    sollMax: 44000, sollP0: 2000, eichTop: 100, eichMaxAlter: 14, eichMinAnzahl: 30, eichZiel: 200, eichTage: 7, eichMin: 25000, eichMax: 80000,
    behalteRaubTage: 35,
    // Gesamtwert
    scoreMin: 10, scoreMax: 150,   // jede Zielerfüllung wird für den Gesamtwert auf diesen Bereich begrenzt
  };
  const DEFAULTS = { tags: '', wp: 40, wt: 40, wr: 20, raubZiel: 70, truppenZiel: '', raubNeu: true, stamm: true, details: false };

  // ---------------------------------------------------------------- Grundlagen
  const gd = window.game_data;
  if (window.top !== window.self) return;
  if (!gd) { alert('Bitte im Spiel ausführen (game.php).'); return; }
  if (window.__gzGesamt) { if (!USERSCRIPT_MODE) window.__gzGesamt.open(); return; }

  const nf = new Intl.NumberFormat('de-DE');
  const fmt = (n) => (n == null ? '–' : nf.format(Math.round(n)));
  const fmtP = (n, d) => (n == null ? '–' : n.toFixed(d == null ? 0 : d).replace('.', ',') + ' %');
  const fmtVz = (n, d) => (n == null ? '–' : (n > 0 ? '+' : n < 0 ? '−' : '±') + Math.abs(n).toFixed(d == null ? 1 : d).replace('.', ',') + ' %');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const q = (sel) => document.querySelector('#gz-box ' + sel);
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
  const CKEY = 'gz_cfg_' + gd.world;
  function ladeEinst() { try { return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem(CKEY)) || {}); } catch (e) { return Object.assign({}, DEFAULTS); } }
  function speichereEinst() {
    const e = {
      tags: q('#gz-tags').value, wp: +q('#gz-wp').value, wt: +q('#gz-wt').value, wr: +q('#gz-wr').value,
      raubZiel: +q('#gz-rz').value, truppenZiel: q('#gz-tz').value.trim(), raubNeu: q('#gz-raubneu').checked,
      stamm: q('#gz-stamm').checked, details: q('#gz-details').checked,
    };
    try { localStorage.setItem(CKEY, JSON.stringify(e)); } catch (x) { /* ignorieren */ }
    return e;
  }

  // ================================================================ 1. PUNKTE (Format wie punkte-wachstum.js)
  const SKEY = 'wz_snap_' + gd.world;
  const ladeSnaps = () => { try { const o = JSON.parse(localStorage.getItem(SKEY)); return Array.isArray(o && o.snaps) ? o.snaps : []; } catch (e) { return []; } };
  const speichereSnaps = (snaps) => { try { localStorage.setItem(SKEY, JSON.stringify({ v: 1, snaps })); return true; } catch (e) { return false; } };
  const kodiere = (players) => players.map((p) => p.id + ':' + p.punkte).join(';');
  const dekodiere = (s) => { const m = new Map(); String(s || '').split(';').forEach((x) => { const i = x.indexOf(':'); if (i > 0) m.set(x.slice(0, i), +x.slice(i + 1)); }); return m; };
  function messenPunkte(snaps, players, jetzt) {
    const last = snaps[snaps.length - 1];
    let neu = false;
    if (!last || jetzt - last.t >= CFG.messAbstandStunden * 3600e3) { snaps.push({ t: jetzt, p: kodiere(players) }); neu = true; }
    const grenze = jetzt - CFG.behaltePunkteTage * 864e5;
    const tk = (t) => new Date(t).toDateString();
    const heute = tk(jetzt), gesehen = new Set();
    return { snaps: snaps.filter((s) => s.t >= grenze).filter((s) => { const k = tk(s.t); if (k === heute) return true; if (gesehen.has(k)) return false; gesehen.add(k); return true; }), neu };
  }
  const zielFuer = (p0) => { let z = CFG.stufen[0].ziel; CFG.stufen.forEach((s) => { if (p0 >= s.ab) z = s.ziel; }); return z; };
  const zielZeitraum = (z, tage) => (Math.pow(1 + z / 100, tage / CFG.zeitraumTage) - 1) * 100;
  function punkteTeil(id, pts, dek, jetzt) {
    let best = null;
    dek.forEach((s) => {
      const alter = (jetzt - s.t) / 864e5;
      if (alter * 24 < CFG.minAlterStunden) return;
      const p0 = s.map.get(id);
      if (!p0) return;
      const abw = Math.abs(alter - CFG.zeitraumTage);
      if (!best || abw < best.abw) best = { alter, p0, abw };
    });
    if (!best) return null;
    const zuw = (pts / best.p0 - 1) * 100, ziel = zielZeitraum(zielFuer(best.p0), best.alter);
    return { zuw, tage: best.alter, erf: ziel > 0 ? (zuw / ziel) * 100 : null };
  }

  // ================================================================ 2. TRUPPEN (Format wie truppen-verlauf.js)
  const UNITS = { spear: { bh: 1, g: 'def' }, sword: { bh: 1, g: 'def' }, axe: { bh: 1, g: 'off' }, archer: { bh: 1, g: 'def' }, spy: { bh: 2, g: '' }, light: { bh: 4, g: 'off' }, marcher: { bh: 5, g: 'off' }, heavy: { bh: 6, g: 'def' }, ram: { bh: 5, g: 'off' }, catapult: { bh: 8, g: 'off' }, knight: { bh: 10, g: '' }, snob: { bh: 100, g: '' } };
  const RAUBEINH = ['spear', 'sword', 'axe', 'archer', 'light', 'marcher', 'heavy'];   // Einheiten, die auf Raubzug gehen können
  const uInfo = (u) => UNITS[u] || { bh: 0, g: '' };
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
  // Je Spieler: Off-BH, Deff-BH, raubzugfähige BH (null = nicht freigegeben)
  function truppenWerte(snap) {
    const out = new Map();
    Object.entries(snap.p).forEach(([id, [, , vals]]) => {
      const sum = (f) => { let s = 0; for (let i = 0; i < snap.u.length; i++) { const U = uInfo(snap.u[i]); if (!f(snap.u[i], U)) continue; if (vals[i] == null) return null; s += vals[i] * U.bh; } return s; };
      const off = sum((u, U) => U.g === 'off'), def = sum((u, U) => U.g === 'def'), raub = sum((u) => RAUBEINH.includes(u));
      out.set(id, { od: off != null && def != null ? off + def : null, raub });
    });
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
    if (!(e.wp + e.wt + e.wr > 0)) return setStatus('Mindestens ein Gewicht muss größer als 0 sein.', true);
    q('#gz-start').disabled = true; q('#gz-auswerten').disabled = true;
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
        // 1. Punkte
        const m = messenPunkte(ladeSnaps(), players, jetzt);
        if (!speichereSnaps(m.snaps)) hinweise.push('Punkte-Messung konnte nicht gespeichert werden.');
        // 2. Truppen
        setStatus('Lese Truppenübersicht…');
        try { const t = await leseTruppen(); if (!t.ok) hinweise.push('Truppen konnten nicht gespeichert werden.'); } catch (x) { hinweise.push('Truppenübersicht nicht lesbar (' + x.message + ') – gespeicherte Werte werden verwendet.'); }
        // 3. Raubzüge
        if (e.raubNeu) {
          try { raub = await ladeRangliste(setStatus); } catch (x) { hinweise.push('Raubzug-Rangliste nicht lesbar (' + x.message + ') – gespeicherte Werte werden verwendet.'); }
        }
      }
      setStatus('Werte aus…');
      const C = bestimmeC(raub, players);

      // Raubzug-Rekorde speichern (gleiches Format wie im Raubzug-Skript, zusätzlich Datum als 3. Eintrag) bzw. gespeicherte laden
      const rHist = ladeRHist(), heuteKey = tagKey(new Date());
      let rekord = new Map();   // id -> { v, datum }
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

      // Teilwerte berechnen
      const dek = ladeSnaps().map((s) => ({ t: s.t, map: dekodiere(s.p) }));
      const tHist = ladeTHist(), tKeys = Object.keys(tHist).sort();
      const tLatest = tKeys.length ? tKeys[tKeys.length - 1] : null;
      let tBase = null;
      if (tLatest) {
        const c = tKeys.filter((k) => k < tLatest);
        if (c.length) { const ziel = dn(tLatest) - CFG.zeitraumTage; tBase = c.reduce((b, k) => (Math.abs(dn(k) - ziel) < Math.abs(dn(b) - ziel) ? k : b), c[0]); }
      }
      const tNow = tLatest ? truppenWerte(tHist[tLatest]) : new Map();
      const tOld = tBase ? truppenWerte(tHist[tBase]) : new Map();
      const tTage = tBase ? dn(tLatest) - dn(tBase) : null;
      if (tLatest && tLatest < heuteKey) hinweise.push(`Truppen-Stand vom ${tLatest.split('-').reverse().join('.')} (nicht von heute).`);

      const rows = members.map((p) => {
        const r = { id: p.id, name: p.name, tag: tagVon[p.ally], punkte: p.punkte, doerfer: p.doerfer };
        const pt = punkteTeil(p.id, p.punkte, dek, jetzt);
        r.zuwP = pt ? pt.zuw : null; r.ep = pt ? pt.erf : null;
        const tn = tNow.get(p.id), to = tOld.get(p.id);
        r.bh = tn ? tn.od : null;
        r.dichte = r.bh != null && p.punkte ? (r.bh / p.punkte) * 1000 : null;
        r.truppenStatus = !tn ? 'fehlt' : tn.od == null ? 'frei' : !tTage ? 'verlauf' : 'ok';
        r.zuwT = null;
        if (tn && tn.od != null && to && to.od != null && tTage) {
          if (to.od > 0) { const rr = tn.od / to.od - 1; r.zuwT = (Math.pow(1 + rr, CFG.zeitraumTage / tTage) - 1) * 100; }
          else if (tn.od === 0) r.zuwT = 0;
        }
        const rk = rekord.get(p.id);
        const soll = sollProTag(p.punkte, p.doerfer, C);
        r.quote = rk && soll > 0 ? (rk.v / soll) * 100 : null;
        r.rekordDatum = rk ? rk.datum : '';
        r.rekordAlter = rk ? alterInTagen(rk.datum) : null;
        r.beute = rk ? rk.v : null;
        r.eff = tn && tn.raub > 0 && rk ? (rk.v / tn.raub) * 1000 : null;
        r.er = r.quote != null ? (r.quote / e.raubZiel) * 100 : null;
        return r;
      });
      // Truppen-Ziel: fest oder Median des Stammes
      const gT = rows.filter((r) => r.zuwT != null).map((r) => r.zuwT);
      let tZiel = null, tZielText = '';
      if (e.truppenZiel !== '' && !isNaN(+e.truppenZiel) && +e.truppenZiel > 0) { tZiel = +e.truppenZiel; tZielText = `Truppen-Ziel: ${tZiel.toString().replace('.', ',')} % pro Woche (fest)`; }
      else if (gT.length) { tZiel = Math.max(median(gT), CFG.truppenZielMin); tZielText = `Truppen-Ziel: ${tZiel.toFixed(1).replace('.', ',')} % pro Woche (Median von ${gT.length} Spielern, mindestens ${CFG.truppenZielMin} %)`; }
      rows.forEach((r) => {
        r.et = r.zuwT != null && tZiel ? (r.zuwT / tZiel) * 100 : null;
        const teile = [['p', r.ep, e.wp], ['t', r.et, e.wt], ['r', r.er, e.wr]].filter((x) => x[1] != null && x[2] > 0);
        const wsum = teile.reduce((a, x) => a + x[2], 0);
        r.gesamt = teile.length ? Math.exp(teile.reduce((a, x) => a + x[2] * Math.log(cap(x[1]) / 100), 0) / wsum) * 100 : null;
        r.fehlt = [];
        if (r.ep == null) r.fehlt.push('Punkte');
        if (r.et == null) r.fehlt.push('Truppen');
        if (r.er == null) r.fehlt.push('Raubzug');
        r.hinweis = hinweisFuer(r);
      });
      const dichteMed = median(rows.filter((r) => r.dichte != null).map((r) => r.dichte));
      rows.forEach((r) => { r.dichteMed = dichteMed; });
      if (tZielText) hinweise.unshift(tZielText);
      hinweise.unshift(`Gewichte: Punkte ${e.wp} / Truppen ${e.wt} / Raubzüge ${e.wr}; Raubzug-Ziel-Quote ${e.raubZiel} % (C = ${fmt(C)})`);
      ergebnis = { rows, hinweise, e, tTage, jetzt };
      zeigeErgebnis();
    } catch (x) {
      console.error(x);
      setStatus('Fehler: ' + x.message, true);
    } finally {
      q('#gz-start').disabled = false; q('#gz-auswerten').disabled = false;
    }
  }

  // Kurzer Hinweis, wo das Ungleichgewicht liegt
  function hinweisFuer(r) {
    const h = [];
    if (r.truppenStatus === 'frei' || r.truppenStatus === 'fehlt') h.push('Truppen nicht freigegeben');
    else if (r.truppenStatus === 'verlauf') h.push('Truppen: noch kein Vergleich');
    if (r.ep == null) h.push('Punkte: noch kein Vergleich');
    if (r.ep != null && r.et != null && r.ep >= 100 && r.et < 60) h.push('Punkte ohne Truppen');
    else if (r.ep != null && r.et != null && r.et >= 100 && r.ep < 60) h.push('Truppen ohne Punkte');
    if (r.er != null && r.er < 50 && ((r.et != null && r.et >= 100) || (r.ep != null && r.ep >= 100))) h.push('Wenig Raubzüge');
    if (r.rekordAlter != null && r.rekordAlter > 14) h.push('Raubzug-Rekord alt');
    return h.join('; ');
  }

  // ================================================================ Spalten (gemeinsam für Tabelle, Kopieren, BB-Code, CSV, Bild)
  const pc = (v, d) => fmtP(v, d);
  const COLS = [
    { k: 'name', t: 'Spieler', txt: (r) => r.name, val: (r) => r.name, kompakt: 1 },
    { k: 'tag', t: 'Stamm', txt: (r) => r.tag, val: (r) => r.tag, kompakt: 1, stamm: 1 },
    { k: 'gesamt', t: 'Gesamt', num: 1, txt: (r) => pc(r.gesamt), val: (r) => r.gesamt, kl: (r) => klasseVon(r.gesamt), fett: 1, kompakt: 1 },
    { k: 'ep', t: 'Punkte', num: 1, txt: (r) => pc(r.ep), val: (r) => r.ep, kl: (r) => klasseVon(r.ep), kompakt: 1, title: 'Zielerfüllung Punkte-Wachstum' },
    { k: 'et', t: 'Truppen', num: 1, txt: (r) => pc(r.et), val: (r) => r.et, kl: (r) => klasseVon(r.et), kompakt: 1, title: 'Zielerfüllung Truppen-Wachstum (Off+Deff)' },
    { k: 'er', t: 'Raubzug', num: 1, txt: (r) => pc(r.er), val: (r) => r.er, kl: (r) => klasseVon(r.er), kompakt: 1, title: 'Zielerfüllung Raubzug-Quote' },
    { k: 'hinweis', t: 'Hinweis', txt: (r) => r.hinweis, val: (r) => r.hinweis, kompakt: 1, grau: 1 },
    { k: 'punkte', t: 'Punkte aktuell', num: 1, txt: (r) => fmt(r.punkte), val: (r) => r.punkte },
    { k: 'zuwP', t: 'Δ Punkte', num: 1, txt: (r) => fmtVz(r.zuwP), val: (r) => r.zuwP },
    { k: 'bh', t: 'Off+Deff-BH', num: 1, txt: (r) => fmt(r.bh), val: (r) => r.bh },
    { k: 'zuwT', t: 'Δ Truppen/Woche', num: 1, txt: (r) => fmtVz(r.zuwT), val: (r) => r.zuwT },
    { k: 'dichte', t: 'BH je 1.000 Pkt', num: 1, txt: (r) => (r.dichte == null ? '–' : fmt(r.dichte)), val: (r) => r.dichte, title: 'Truppen-Dichte: Off+Deff-Bauernhofplätze je 1.000 Punkte' },
    { k: 'quote', t: 'Raubzug-Quote', num: 1, txt: (r) => pc(r.quote), val: (r) => r.quote },
    { k: 'rekordDatum', t: 'Rekord am', txt: (r) => r.rekordDatum || '–', val: (r) => r.rekordDatum },
    { k: 'eff', t: 'Beute je 1.000 BH', num: 1, txt: (r) => (r.eff == null ? '–' : fmt(r.eff)), val: (r) => r.eff, title: 'Raubzug-Beute je 1.000 Bauernhofplätze raubzugfähiger Truppen' },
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
    q('#gz-result').style.display = 'block';
    setStatus(`Fertig: ${ergebnis.rows.length} Spieler ausgewertet (${new Date(ergebnis.jetzt).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' })}).`);
    renderTabelle();
  }

  function renderTabelle() {
    if (!ergebnis) return;
    ergebnis.e = Object.assign(ergebnis.e, { stamm: q('#gz-stamm').checked, details: q('#gz-details').checked });
    const rows = sortiert(), cols = spalten();
    const ok = rows.filter((r) => r.gesamt != null && r.gesamt >= 100).length, bew = rows.filter((r) => r.gesamt != null).length;
    q('#gz-summary').innerHTML = `<b>${ok} von ${bew}</b> Spielern erreichen im Gesamtwert mindestens 100 %.<br><span style="color:#555">${ergebnis.hinweise.map(esc).join('<br>')}</span>`;
    let h = '<table class="gz-tab"><thead><tr><th>#</th>' + cols.map((c) => `<th data-k="${c.k}" style="cursor:pointer"${c.title ? ` title="${esc(c.title)}"` : ''}>${esc(c.t)}${sort.k === c.k ? (sort.dir > 0 ? ' ▲' : ' ▼') : ''}</th>`).join('') + '</tr></thead><tbody>';
    rows.forEach((r, i) => {
      h += `<tr class="gz-${klasseVon(r.gesamt)}"><td>${i + 1}</td>` + cols.map((c) => {
        const kl = c.kl ? c.kl(r) : '';
        const st = (c.num ? 'text-align:right;' : '') + (kl && c.k !== 'gesamt' ? `color:${farbeVon(kl)};font-weight:bold;` : '') + (c.fett ? 'font-weight:bold;' : '') + (c.grau ? 'color:#8a5a00;' : '');
        return `<td style="${st}">${esc(c.txt(r))}</td>`;
      }).join('') + '</tr>';
    });
    q('#gz-table').innerHTML = h + '</tbody></table>';
    q('#gz-table').querySelectorAll('th[data-k]').forEach((th) => {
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
    let t = `[b]Gesamtentwicklung Welt ${gd.world}[/b] – Stand ${new Date(ergebnis.jetzt).toLocaleDateString('de-DE')}, Gewichte Punkte ${ergebnis.e.wp} / Truppen ${ergebnis.e.wt} / Raubzüge ${ergebnis.e.wr}\n`;
    t += '[table]\n[**]#' + cols.map((c) => '[||]' + c.t).join('') + '[/**]\n';
    sortiert().forEach((r, i) => {
      t += `[*]${i + 1}` + cols.map((c) => {
        let s = c.k === 'name' ? `[player]${r.name}[/player]` : c.txt(r);
        const kl = c.kl ? c.kl(r) : '';
        if (kl) s = `[color=${farbeVon(kl)}][b]${s}[/b][/color]`;
        return '[|]' + s;
      }).join('') + '\n';
    });
    return t + '[/table]\n[i]Gesamtwert = gewichtetes geometrisches Mittel der Zielerfüllungen (100 % = Ziel erreicht).[/i]';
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
    g.fillText(`Gesamtentwicklung Welt ${gd.world} – Gewichte Punkte ${ergebnis.e.wp} / Truppen ${ergebnis.e.wt} / Raubzüge ${ergebnis.e.wr}`, 10, kopfH / 2);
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
    g.fillText('100 % = Ziel erreicht; Gesamtwert = gewichtetes geometrisches Mittel der drei Zielerfüllungen', 10, Ht - fussH / 2);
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
      else { const ta = q('#gz-bb'); q('#gz-bbwrap').style.display = 'block'; ta.value = text; ta.select(); document.execCommand('copy'); }
      msg(ok);
    } catch (e) { msg('Kopieren nicht möglich – bitte CSV nutzen.', true); }
  }
  function msg(t, fehler) { const el = q('#gz-msg'); el.textContent = t; el.style.color = fehler ? RED : GREEN; }
  function setStatus(t, fehler) { const el = q('#gz-status'); el.textContent = t; el.style.color = fehler ? RED : '#000'; }

  // ================================================================ Fenster
  function bauen() {
    if (document.getElementById('gz-box')) return;
    const style = document.createElement('style');
    style.textContent = `
      #gz-box{position:fixed;top:4vh;left:50%;transform:translateX(-50%);width:min(1250px,96vw);max-height:92vh;overflow:auto;z-index:99999;background:#f4e4bc;border:2px solid #7d510f;padding:12px;font-size:12px;color:#000;box-shadow:0 4px 20px rgba(0,0,0,.5)}
      #gz-box h3{margin:0 0 8px}
      #gz-box .gz-close{position:absolute;right:8px;top:6px;cursor:pointer;font-size:18px;font-weight:bold}
      #gz-box textarea{width:100%;box-sizing:border-box}
      #gz-box input[type=number]{width:55px}
      #gz-box .gz-tab{border-collapse:collapse;width:100%}
      #gz-box .gz-tab th{background:#c1a264;padding:3px 6px;text-align:left;white-space:nowrap}
      #gz-box .gz-tab td{padding:2px 6px;border-bottom:1px solid #d8c18a;white-space:nowrap}
      #gz-box .gz-ok td{background:#d9efd6}#gz-box .gz-mid td{background:#fbe8b8}#gz-box .gz-bad td{background:#f2cccc}
      #gz-box button{margin:4px 6px 4px 0;cursor:pointer}
      #gz-table{max-height:52vh;overflow:auto;margin-top:6px}
    `;
    document.head.appendChild(style);
    const e = ladeEinst();
    const box = document.createElement('div');
    box.id = 'gz-box';
    box.innerHTML = `
      <span class="gz-close" title="Schließen">×</span>
      <h3>Gesamtentwicklung – Welt ${esc(gd.world)}</h3>
      <p><b>Stamm-Tags</b> (einer pro Zeile oder mit Komma getrennt)<br><textarea id="gz-tags" rows="2" placeholder="z. B. ABC, XYZ">${esc(e.tags)}</textarea></p>
      <details><summary><b>Einstellungen</b> (Gewichte, Ziele)</summary>
        <p>Gewichte: Punkte <input type="number" id="gz-wp" min="0" max="100" value="${e.wp}"> Truppen <input type="number" id="gz-wt" min="0" max="100" value="${e.wt}"> Raubzüge <input type="number" id="gz-wr" min="0" max="100" value="${e.wr}"> (Verhältnis zählt)<br>
        Raubzug-Ziel-Quote: <input type="number" id="gz-rz" min="10" max="300" value="${e.raubZiel}"> % (ab dieser Quote 100 % Zielerfüllung)<br>
        Truppen-Ziel pro Woche: <input type="number" id="gz-tz" min="0" step="0.5" value="${esc(e.truppenZiel)}" placeholder="leer"> % (leer = Median des Stammes, mindestens ${CFG.truppenZielMin} %)</p>
      </details>
      <label><input type="checkbox" id="gz-raubneu"${e.raubNeu ? ' checked' : ''}> Raubzug-Rangliste neu laden (ca. 30 Sekunden; sonst gespeicherte Werte)</label><br>
      <button id="gz-start">Alles auslesen &amp; auswerten</button><button id="gz-auswerten" title="Keine Abrufe, nur gespeicherte Daten">Nur gespeicherte Daten auswerten</button>
      <div id="gz-status" style="margin:4px 0"></div>
      <div id="gz-result" style="display:none">
        <div><label><input type="checkbox" id="gz-stamm"${e.stamm ? ' checked' : ''}> Stamm anzeigen</label> <label><input type="checkbox" id="gz-details"${e.details ? ' checked' : ''}> Detailspalten</label>
          <button id="gz-kopier" title="Für Excel / Google Tabellen">Für Tabelle kopieren</button><button id="gz-csv">CSV</button><button id="gz-png">Bild (PNG)</button><button id="gz-pngcopy">Bild kopieren</button><button id="gz-bbbtn">BB-Code</button></div>
        <div id="gz-msg" style="min-height:16px"></div>
        <div id="gz-summary" style="margin:4px 0"></div>
        <div id="gz-bbwrap" style="display:none"><textarea id="gz-bb" rows="8" readonly></textarea><button id="gz-copy">In Zwischenablage kopieren</button></div>
        <div id="gz-table"></div>
        <p style="margin:8px 0 0;color:#555">Alle drei Teilwerte sind Zielerfüllungen (100 % = Ziel erreicht). Gesamtwert = gewichtetes geometrisches Mittel, jede Zielerfüllung wird dafür auf ${CFG.scoreMin}–${CFG.scoreMax} % begrenzt: ein schwacher Bereich lässt sich nicht durch einen starken ausgleichen. Fehlt ein Teilwert, wird der Gesamtwert aus den übrigen berechnet (Hinweis in der Tabelle). Punkte: Zuwachs ÷ Wochenziel (${CFG.stufen.map((s) => fmtP(s.ziel, 1)).join(' / ')} nach Größe). Truppen: Wachstum der Off- und Deff-Bauernhofplätze auf 7 Tage umgerechnet ÷ Ziel. Raubzug: Quote des Rekords ÷ Ziel-Quote.</p>
      </div>`;
    document.body.appendChild(box);
    q('.gz-close').onclick = () => (box.style.display = 'none');
    q('#gz-start').onclick = () => starten(true);
    q('#gz-auswerten').onclick = () => starten(false);
    q('#gz-stamm').onchange = () => { speichereEinst(); renderTabelle(); };
    q('#gz-details').onchange = () => { speichereEinst(); renderTabelle(); };
    q('#gz-kopier').onclick = () => ergebnis && kopieren(tsv(), 'Tabelle kopiert – in Excel oder Google Tabellen mit Strg+V einfügen.');
    q('#gz-csv').onclick = () => ergebnis && dateiLaden(`gesamt_${gd.world}_${tagKey(new Date())}.csv`, csv(), 'text/csv;charset=utf-8');
    q('#gz-png').onclick = async () => { if (ergebnis) { dateiLaden(`gesamt_${gd.world}_${tagKey(new Date())}.png`, await bildBlob()); msg('Bild gespeichert.'); } };
    q('#gz-pngcopy').onclick = async () => {
      if (!ergebnis) return;
      try {
        if (!(navigator.clipboard && window.ClipboardItem)) throw new Error('nicht unterstützt');
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': bildBlob() })]);
        msg('Bild kopiert – in Discord mit Strg+V einfügen.');
      } catch (x) { msg('Kopieren nicht möglich – bitte „Bild (PNG)“ nutzen.', true); }
    };
    q('#gz-bbbtn').onclick = () => { if (ergebnis) { q('#gz-bbwrap').style.display = 'block'; q('#gz-bb').value = bbCode(); } };
    q('#gz-copy').onclick = () => kopieren(q('#gz-bb').value, 'BB-Code kopiert.');
  }

  function open() {
    bauen();
    document.getElementById('gz-box').style.display = 'block';
    if (!ergebnis && q('#gz-tags').value.trim()) starten(true);   // Stämme bekannt: gleich einlesen
  }

  window.__gzGesamt = { open };

  if (USERSCRIPT_MODE) {
    const b = document.createElement('button');
    b.textContent = 'Gesamtentwicklung';
    b.style.cssText = 'position:fixed;left:8px;bottom:72px;z-index:99998;cursor:pointer';
    b.onclick = open;
    document.body.appendChild(b);
  } else {
    open();
  }
})();
