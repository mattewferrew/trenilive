const express = require('express');
const cors = require('cors');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.static(__dirname));

const VT_BASE = 'http://www.viaggiatreno.it/infomobilita/resteasy/viaggiatreno';
const FETCH_TIMEOUT_MS = 6000;
const MAX_CACHE_ENTRIES = 500;
const cache = new Map();

function getCache(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.exp) {
    cache.delete(key);
    return null;
  }
  return entry.val;
}

function setCache(key, val, ttlMs) {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey) cache.delete(oldestKey);
  }
  cache.set(key, { val, exp: Date.now() + ttlMs });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function vtFetch(url, { timeoutMs = FETCH_TIMEOUT_MS, retries = 1 } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0',
          Accept: 'application/json, text/plain, */*'
        }
      });
      if (res.ok || attempt === retries) return res;
    } catch (err) {
      lastErr = err;
      if (attempt === retries) throw err;
    } finally {
      clearTimeout(timer);
    }
    await sleep(250 * (attempt + 1));
  }
  throw lastErr || new Error('Errore di rete ViaggiaTreno');
}

function toMs(val, refDate) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number' && Number.isFinite(val) && val > 1e9) return val;
  const num = Number(val);
  if (Number.isFinite(num) && num > 1e9) return num;

  const str = String(val).trim();
  const hm = str.match(/^(\d{1,2}):(\d{2})$/);
  if (hm) {
    const base = refDate ? new Date(refDate) : new Date();
    if (Number.isNaN(base.getTime())) return null;
    base.setHours(Number(hm[1]), Number(hm[2]), 0, 0);
    return base.getTime();
  }
  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

const STOP_WORDS = new Set([
  'DI', 'DE', 'DEL', 'DELLA', 'DELLE', 'DEI', 'DEGLI', 'DEG',
  'DA', 'A', 'IN', 'E', 'S', 'SAN', 'SANTA', 'SANTO', 'SANTI',
  'FS', 'STAZIONE', 'SCALO', 'BIVIO'
]);

const GENERIC_SUFFIXES = new Set([
  'CENTRALE', 'C', 'PORTA', 'NUOVA', 'GARIBALDI', 'LAGO', 'MARE',
  'TERME', 'AV', 'MEDIOPADANA', 'SMN', 'PN', 'PG', 'TB', 'BO', 'FI'
]);

function normalizeStationName(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/['’`´.-]+/g, ' ')
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stationTokens(name) {
  return normalizeStationName(name)
    .split(' ')
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));
}

function coreTokens(name) {
  const toks = stationTokens(name);
  const filtered = toks.filter((t) => !GENERIC_SUFFIXES.has(t));
  return filtered.length > 0 ? filtered : toks;
}

function scoreStationCandidate(query, candidateName) {
  const qNorm = normalizeStationName(query);
  const cNorm = normalizeStationName(candidateName);
  if (!qNorm || !cNorm) return -1;
  if (qNorm === cNorm) return 100;
  if (cNorm.startsWith(qNorm + ' ')) return 90;
  if (cNorm.includes(qNorm)) return 80;

  const qCore = coreTokens(query);
  const cTokens = new Set(stationTokens(candidateName));
  if (qCore.length === 0 || cTokens.size === 0) return 0;

  const hits = qCore.filter((t) => cTokens.has(t)).length;
  if (hits === qCore.length) return 70 + hits;
  if (hits > 0) return 40 + hits * 10;
  return 0;
}

function stationsMatch(a, b) {
  const na = normalizeStationName(a);
  const nb = normalizeStationName(b);
  if (!na || !nb) return false;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;

  const ta = coreTokens(a);
  const tb = coreTokens(b);
  if (ta.length === 0 || tb.length === 0) return false;

  const shorter = ta.length <= tb.length ? ta : tb;
  const longerSet = new Set(ta.length <= tb.length ? tb : ta);
  const hits = shorter.filter((tok) => longerSet.has(tok)).length;

  if (shorter.length === 1) return longerSet.has(shorter[0]);
  return hits === shorter.length || hits >= 2;
}

function isStationCode(val) {
  return /^S\d+$/i.test(String(val || '').trim());
}

function cleanStationLabel(val, fallback) {
  const s = String(val || '').trim();
  if (!s || isStationCode(s)) return fallback;
  return s;
}

function formatRomeOffset(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Rome',
    timeZoneName: 'shortOffset'
  }).formatToParts(date);
  const tzPart = parts.find((p) => p.type === 'timeZoneName')?.value || 'GMT+1';
  const match = tzPart.match(/^GMT([+-])(\d{1,2})(?::(\d{2}))?$/);
  if (!match) return '+0100';
  const sign = match[1];
  const hours = String(match[2]).padStart(2, '0');
  const mins = String(match[3] || '00').padStart(2, '0');
  return `${sign}${hours}${mins}`;
}

function buildSearchQueries(input) {
  const clean = String(input || '').trim();
  const norm = normalizeStationName(clean);
  const core = coreTokens(clean);
  const queries = [];
  const add = (q) => {
    const t = String(q || '').trim();
    if (t.length >= 2 && !queries.some((x) => normalizeStationName(x) === normalizeStationName(t))) {
      queries.push(t);
    }
  };

  add(clean);
  if (norm && norm !== clean.toUpperCase()) add(norm);
  if (core.length > 0) add(core.join(' '));
  if (core.length > 1) add(core[0]);
  if (core.length >= 2) add(`${core[0]} ${core[1]}`);
  return queries;
}

async function queryAutocompleteCandidates(query) {
  const cacheKey = `st_list:${normalizeStationName(query)}`;
  const cached = getCache(cacheKey);
  if (cached) return cached;

  const r = await vtFetch(`${VT_BASE}/autocompletaStazione/${encodeURIComponent(query)}`);
  if (!r.ok) return [];
  const txt = await r.text();
  const items = txt
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [nome, codice] = line.split('|');
      return { nome: (nome || '').trim(), codice: (codice || '').trim() };
    })
    .filter((x) => x.nome && x.codice);

  setCache(cacheKey, items, 10 * 60 * 1000);
  return items;
}

async function collectCandidateStationCodes(inputs, limitPerInput = 5) {
  const codes = [];
  const seen = new Set();
  const addCode = (c) => {
    const up = String(c || '').trim().toUpperCase();
    if (/^S\d+$/i.test(up) && !seen.has(up)) {
      seen.add(up);
      codes.push(up);
    }
  };

  for (const raw of inputs) {
    const clean = String(raw || '').trim();
    if (!clean) continue;
    if (/^S\d+/i.test(clean)) {
      addCode(clean);
      continue;
    }

    const queries = buildSearchQueries(clean);
    const byCode = new Map();
    for (const q of queries) {
      const items = await queryAutocompleteCandidates(q);
      for (const it of items) {
        if (!byCode.has(it.codice)) byCode.set(it.codice, it);
      }
    }

    const ranked = Array.from(byCode.values()).sort(
      (a, b) => scoreStationCandidate(clean, b.nome) - scoreStationCandidate(clean, a.nome)
    );
    for (const it of ranked.slice(0, limitPerInput)) {
      addCode(it.codice);
    }
  }

  return codes;
}

async function fetchAndamento(numero, codiceStazione, timestamp) {
  const cacheKey = `and:${codiceStazione}:${numero}:${timestamp}`;
  const cached = getCache(cacheKey);
  if (cached) return cached;

  const statusRes = await vtFetch(
    `${VT_BASE}/andamentoTreno/${codiceStazione}/${encodeURIComponent(numero)}/${timestamp}`
  );
  if (!statusRes.ok) return null;
  const json = await statusRes.json().catch(() => null);
  if (json) setCache(cacheKey, json, 15 * 1000);
  return json;
}

async function resolveAutocomplete(numero) {
  const cacheKey = `auto:${numero}`;
  const cached = getCache(cacheKey);
  if (cached) return cached;

  const autoRes = await vtFetch(
    `${VT_BASE}/cercaNumeroTrenoTrenoAutocomplete/${encodeURIComponent(numero)}`
  );
  if (!autoRes.ok) return null;
  const autoText = await autoRes.text();
  if (!autoText.trim()) return null;

  const firstLine = autoText.trim().split('\n')[0];
  const pipeParts = firstLine.split('|');
  const dashParts = (pipeParts[1] || '').split('-');
  const codiceStazione = dashParts[1];
  const timestamp = dashParts[2];
  if (!codiceStazione || !timestamp) return null;
  const out = { codiceStazione, timestamp };
  setCache(cacheKey, out, 60 * 1000);
  return out;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await fn(items[i], i);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
  await Promise.all(workers);
  return results;
}

function findLastStationIndex(fermate, rawLastName) {
  const lastNorm = normalizeStationName(rawLastName);
  if (!lastNorm) return -1;

  const exactIdx = fermate.findIndex((f) => normalizeStationName(f.stazione) === lastNorm);
  if (exactIdx !== -1) return exactIdx;

  return fermate.findIndex((f) => stationsMatch(f.stazione, rawLastName));
}

function buildFermate(rawFermate, refDate, data) {
  const fermate = (Array.isArray(rawFermate) ? rawFermate : []).map((f) => {
    const programmata = toMs(f.programmata, refDate);
    const arrivoEffettivo = toMs(f.arrivoReale ?? f.effettiva, refDate);
    const partenzaEffettivo = toMs(f.partenzaReale, refDate);
    const arrivoPrevisto = toMs(f.arrivoPrevisto, refDate);
    const partenzaPrevista = toMs(f.partenzaPrevista, refDate);
    const completataBase = Boolean(partenzaEffettivo || arrivoEffettivo);

    return {
      stazione: f.stazione,
      programmata,
      arrivoEffettivo,
      partenzaEffettivo,
      arrivoPrevisto,
      partenzaPrevista,
      completata: completataBase,
      binarioPrevisto: f.binarioProgrammatoArrivoDescrizione || f.binarioProgrammatoPartenzaDescrizione || null,
      binarioReale: f.binarioEffettivoArrivoDescrizione || f.binarioEffettivoPartenzaDescrizione || null
    };
  });

  const lastIdx = findLastStationIndex(fermate, data.stazioneUltimoRilevamento);

  let lastDoneIdx = fermate.reduce((acc, f, idx) => (f.completata ? idx : acc), -1);
  if (lastIdx !== -1) {
    const idxCutoff = data.inStazione ? lastIdx - 1 : lastIdx;
    if (idxCutoff > lastDoneIdx) lastDoneIdx = idxCutoff;
  }

  return fermate.map((f, idx) => ({
    ...f,
    completata: Boolean(f.completata || (lastDoneIdx !== -1 && idx <= lastDoneIdx))
  }));
}

function findStationIdx(fermate, targetNorm) {
  if (!targetNorm) return -1;
  const normTarget = normalizeStationName(targetNorm);
  const exact = fermate.findIndex((f) => normalizeStationName(f.stazione) === normTarget);
  if (exact !== -1) return exact;
  return fermate.findIndex((f) => stationsMatch(f.stazione, normTarget));
}

function estimateStopPassageMs(stop, ritardoMin, refDate) {
  if (!stop) return null;
  const prevMs = toMs(stop.partenzaPrevista || stop.arrivoPrevisto, refDate);
  if (Number.isFinite(prevMs)) return prevMs;
  const progMs = toMs(stop.programmata, refDate);
  if (Number.isFinite(progMs)) {
    const rit = Number.isFinite(ritardoMin) ? ritardoMin : 0;
    return progMs + rit * 60 * 1000;
  }
  return null;
}

app.get('/', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/api/stazioni/:query', async (req, res) => {
  const q = req.params.query.trim();
  if (q.length < 2) return res.json([]);
  try {
    const queries = buildSearchQueries(q);
    const byCode = new Map();

    for (const candidateQ of queries) {
      const items = await queryAutocompleteCandidates(candidateQ);
      for (const it of items) {
        if (!byCode.has(it.codice)) byCode.set(it.codice, it);
      }
      if (byCode.size >= 8 && candidateQ === queries[0]) break;
    }

    const merged = Array.from(byCode.values()).sort(
      (a, b) => scoreStationCandidate(q, b.nome) - scoreStationCandidate(q, a.nome)
    );
    res.json(merged.slice(0, 8));
  } catch (err) {
    console.error('stazioni:', err.message);
    res.status(500).json({ error: 'Errore ricerca stazioni.' });
  }
});

app.get('/api/soluzioni', async (req, res) => {
  const daRaw = String(req.query.da || '').trim();
  const daNomeRaw = String(req.query.daNome || '').trim();
  const aRaw = String(req.query.a || '').trim();
  if (!daRaw || !aRaw) {
    return res.status(400).json({ error: 'Specifica stazione di partenza (da) e arrivo (a).' });
  }

  const daLabel = cleanStationLabel(daNomeRaw, cleanStationLabel(daRaw, daRaw));

  try {
    const candidateCodes = await collectCandidateStationCodes([daRaw, daNomeRaw], 5);
    if (candidateCodes.length === 0) {
      return res.status(404).json({ error: `Stazione di partenza non trovata: ${daLabel}` });
    }

    const nowMs = Date.now();
    const minPassMs = nowMs - 5 * 60 * 1000;
    const maxPassMs = nowMs + 2 * 60 * 60 * 1000;
    const rawLookbackMs = nowMs - 3 * 60 * 60 * 1000;

    const now = new Date(nowMs);
    const pad = (n) => String(n).padStart(2, '0');
    const nowVt = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:00`;

    let depList = [];
    let usedDepRes = false;

    for (const code of candidateCodes) {
      let depRes = await vtFetch(`${VT_BASE}/partenze/${encodeURIComponent(code)}/${encodeURIComponent(nowVt)}`);
      if (!depRes.ok) {
        const vtDate = encodeURIComponent(now.toUTCString().replace('GMT', `GMT${formatRomeOffset(now)}`));
        depRes = await vtFetch(`${VT_BASE}/partenze/${encodeURIComponent(code)}/${vtDate}`);
      }
      if (!depRes.ok) continue;

      const list = await depRes.json().catch(() => []);
      usedDepRes = true;
      if (Array.isArray(list) && list.length > 0) {
        depList = list;
        break;
      }
    }

    if (!usedDepRes) {
      return res.status(502).json({ error: 'ViaggiaTreno /partenze non disponibile.' });
    }

    const fromNorm = normalizeStationName(daLabel);
    const targetNorm = normalizeStationName(aRaw);
    const rawList = (Array.isArray(depList) ? depList : []).slice(0, 80);

    const enriched = await mapLimit(rawList, 5, async (t) => {
      const ritardoMin = Number(t.ritardo ?? 0);
      const depProgMs = toMs(t.compOrarioPartenza || t.orarioPartenza || t.dataPartenza, nowMs);
      const depEstMs = Number.isFinite(depProgMs) ? depProgMs + Math.max(0, ritardoMin) * 60 * 1000 : null;

      if (Number.isFinite(depEstMs) && depEstMs < rawLookbackMs) {
        return null;
      }

      const destMatches = stationsMatch(t.destinazione, aRaw);

      let andamento = null;
      if (t.numeroTreno) {
        try {
          let codOrigine = t.codOrigine || t.codiceOrigine;
          let timestamp = t.dataPartenza;

          if (!codOrigine || !timestamp) {
            const auto = await resolveAutocomplete(t.numeroTreno);
            codOrigine = codOrigine || auto?.codiceStazione;
            timestamp = timestamp || auto?.timestamp;
          }

          if (codOrigine && timestamp) {
            andamento = await fetchAndamento(t.numeroTreno, codOrigine, timestamp);
          }
        } catch {}
      }

      const fermate = Array.isArray(andamento?.fermate) ? andamento.fermate : [];
      let match = false;
      let sortMs = depEstMs ?? depProgMs ?? Number.MAX_SAFE_INTEGER;

      if (fermate.length > 0) {
        let idxDa = /^S\d+$/i.test(fromNorm)
          ? fermate.findIndex((f) => String(f.id || '').toUpperCase() === fromNorm)
          : findStationIdx(fermate, fromNorm);
        if (idxDa === -1) {
          idxDa = fermate.findIndex((f) => stationsMatch(f.stazione, daLabel) || stationsMatch(f.stazione, daRaw));
        }
        const idxA = findStationIdx(fermate, targetNorm);

        if (idxA !== -1 && (idxDa === -1 || idxDa < idxA)) {
          const refDate = andamento.orarioPartenza || andamento.compOrarioPartenza || nowMs;
          const ritAnd = Number(andamento.ritardo ?? ritardoMin);
          const stopDa = idxDa !== -1 ? fermate[idxDa] : null;
          const isDaDone = Boolean(stopDa && (stopDa.partenzaReale || stopDa.arrivoReale));
          const passMs = stopDa ? estimateStopPassageMs(stopDa, ritAnd, refDate) : depEstMs;
          if (Number.isFinite(passMs)) sortMs = passMs;

          const inWindow = !Number.isFinite(passMs) || (passMs >= minPassMs && passMs <= maxPassMs);
          if (inWindow || (!isDaDone && Number.isFinite(passMs) && passMs <= maxPassMs && ritAnd > 0)) {
            match = true;
          }
        }
      } else if (destMatches) {
        match = true;
      }

      const statoRaw = String(andamento?.stazioneUltimoRilevamento || t.stazioneUltimoRilevamento || '').trim();
      const nonPartito = Boolean(t.nonPartito ?? andamento?.nonPartito);
      const mancatoRilevamento = !statoRaw && !nonPartito;

      return match
        ? {
            numero: String(t.numeroTreno),
            categoria: t.categoriaDescrizione || t.categoria || 'TRENO',
            origine: cleanStationLabel(t.origine, daLabel),
            destinazione: cleanStationLabel(t.destinazione, aRaw),
            partenza: t.compOrarioPartenza || null,
            ritardo: Number(andamento?.ritardo ?? ritardoMin),
            nonPartito,
            mancatoRilevamento,
            _sortMs: sortMs
          }
        : null;
    });

    const matches = enriched
      .filter(Boolean)
      .sort((a, b) => a._sortMs - b._sortMs)
      .slice(0, 20)
      .map(({ _sortMs, ...rest }) => rest);

    let finalMatches = matches;
    if (finalMatches.length < 5) {
      const seen = new Set(finalMatches.map((m) => m.numero));
      const extras = [];
      for (const t of rawList) {
        const num = String(t.numeroTreno || '');
        if (!num || seen.has(num)) continue;
        if (stationsMatch(t.destinazione, aRaw)) {
          seen.add(num);
          extras.push({
            numero: num,
            categoria: t.categoriaDescrizione || t.categoria || 'TRENO',
            origine: cleanStationLabel(t.origine, daLabel),
            destinazione: cleanStationLabel(t.destinazione, aRaw),
            partenza: t.compOrarioPartenza || null,
            ritardo: Number(t.ritardo ?? 0),
            nonPartito: Boolean(t.nonPartito),
            mancatoRilevamento: !String(t.stazioneUltimoRilevamento || '').trim() && !t.nonPartito
          });
          if (finalMatches.length + extras.length >= 5) break;
        }
      }
      finalMatches = finalMatches.concat(extras);
    }

    res.json({ treni: finalMatches.slice(0, 20) });
  } catch (err) {
    console.error('soluzioni:', err.message);
    res.status(500).json({ error: 'Errore nella ricerca treni.' });
  }
});

app.get('/api/treno/:numero', async (req, res) => {
  const numero = req.params.numero.trim();
  if (!numero || !/^[A-Za-z0-9]+$/.test(numero)) {
    return res.status(400).json({ error: 'Numero treno non valido.' });
  }

  try {
    const auto = await resolveAutocomplete(numero);
    if (!auto) {
      return res.status(404).json({ error: 'Treno non trovato o non in circolazione oggi.' });
    }

    const data = await fetchAndamento(numero, auto.codiceStazione, auto.timestamp);
    if (!data) {
      return res.status(502).json({ error: 'ViaggiaTreno ha risposto con errore.' });
    }

    const refDate = data.orarioPartenza || data.compOrarioPartenza || Number(auto.timestamp) || Date.now();
    const ultimoRilevamentoMs = toMs(data.oraUltimoRilevamento || data.compOraUltimoRilevamento, refDate);
    const fermate = buildFermate(data.fermate, refDate, data);

    const anomalie = [];
    const hasStazioneRil = Boolean(data.stazioneUltimoRilevamento);
    const hasOraRil = Boolean(data.compOraUltimoRilevamento);
    if (!hasStazioneRil || !hasOraRil) {
      anomalie.push('Mancato rilevamento da ViaggiaTreno');
    }
    const ageMin = Number.isFinite(ultimoRilevamentoMs)
      ? Math.round((Date.now() - ultimoRilevamentoMs) / 60000)
      : null;
    if (ageMin !== null && ageMin >= 20) {
      anomalie.push(`Segnale vecchio di ${ageMin} min`);
    }
    const nextStop = fermate.find((f) => !f.completata);
    const ritNum = Number(data.ritardo);
    if (nextStop && Number.isFinite(nextStop.programmata) && Number.isFinite(ritNum)) {
      const prevMs = nextStop.partenzaPrevista || nextStop.arrivoPrevisto;
      if (Number.isFinite(prevMs)) {
        const ritImplicito = Math.round((prevMs - nextStop.programmata) / 60000);
        if (Math.abs(ritImplicito - ritNum) >= 3) {
          anomalie.push(`Ritardo incoerente: API ${ritNum} min vs fermata ${ritImplicito} min`);
        }
      }
    }

    res.set('Cache-Control', 'no-store');
    res.json({
      numero: data.numeroTreno,
      categoria: data.compNumeroTreno,
      origine: data.origine,
      destinazione: data.destinazione,
      ritardo: data.ritardo,
      stato: data.inStazione ? 'In stazione' : 'In viaggio',
      ultimaStazione: data.stazioneUltimoRilevamento || 'Non ancora rilevato',
      ultimoRilevamento: data.compOraUltimoRilevamento || '--:--',
      ultimoRilevamentoMs,
      fermate,
      anomalie
    });
  } catch (err) {
    console.error('treno:', err.message);
    res.status(500).json({ error: 'Errore nel recupero dati da ViaggiaTreno.' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => console.log(`Attivo su porta ${PORT}`));