const TatamiMaster = {
    API_URL: (function() {
        const isLocalOrPrivateHost = (h) => {
            const hn = String(h || '').toLowerCase();
            if (hn === 'localhost' || hn === '127.0.0.1' || hn === '::1' || hn === '[::1]') return true;
            return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(hn);
        };
        try {
            let overrideApi = null;
            try {
                const params = new URLSearchParams(window.location.search || '');
                const rawOverride = params.get('api') || (window.sessionStorage && sessionStorage.getItem('tatamiApiUrlOverride'));
                if (rawOverride) {
                    const parsed = new URL(rawOverride, window.location.origin);
                    const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
                    const sameOrigin = parsed.origin === window.location.origin;
                    const devLocalAllowed = isLocalOrPrivateHost(window.location.hostname) &&
                        (isLocalOrPrivateHost(parsed.hostname) || parsed.hostname === window.location.hostname);
                    if (isHttp && (sameOrigin || devLocalAllowed)) {
                        overrideApi = parsed.href;
                        if (window.sessionStorage) {
                            sessionStorage.setItem('tatamiApiUrlOverride', overrideApi);
                        }
                    } else if (window.sessionStorage) {
                        sessionStorage.removeItem('tatamiApiUrlOverride');
                    }
                }
            } catch (storageErr) {
                try { if (window.sessionStorage) sessionStorage.removeItem('tatamiApiUrlOverride'); } catch (e2) {}
            }
            if (overrideApi) {
                return overrideApi.replace(/\/+$/, '');
            }
            const host = window.location.hostname;
            if (host && host !== 'localhost' && host !== '127.0.0.1') {
                if (isLocalOrPrivateHost(host)) {
                    const proto = window.location.protocol === 'https:' ? 'https:' : 'http:';
                    const port = proto === 'https:' ? '7045' : '5008';
                    return `${proto}//${host}:${port}/api`;
                }
                // Éles publikus domainen (pl. https://sajatdomain.hu) az Nginx ugyanazon a címen (/api) szolgálja ki a C# Backendet
                return `${window.location.origin}/api`;
            }
        } catch (e) {}
        return 'https://localhost:7045/api';
    })(),
    hooks: {},
    _liveEventSource: null,
    _liveVersion: 0,
    _liveDataVersion: 0,
    _liveConnected: false,
    _apiGetInFlight: {},
    _visibilitySyncBound: false,

    WIN_TYPES: {
        'IPPON':   { kod: 'IPPON',   rovid: 'IPP', cimke: 'Egyből Ippon',                        pont: 3 },
        'AWASETE': { kod: 'AWASETE', rovid: 'AWA', cimke: '2x Waza-ari (Awasete Ippon)',         pont: 3 },
        'WAZAARI': { kod: 'WAZAARI', rovid: 'WAZ', cimke: '1x Waza-ari előny',                   pont: 2 },
        'HANTEI':  { kod: 'HANTEI',  rovid: 'HAN', cimke: 'Bírói döntés (Döntetlen után)',       pont: 1 },
        'SIKAKU':  { kod: 'SIKAKU',  rovid: 'SIK', cimke: 'Leléptetés (2 Genten / Kizárás)',     pont: 3 },
        'KIKEN':   { kod: 'KIKEN',   rovid: 'KIK', cimke: 'Nem jelent meg / Feladta (Kiken)',    pont: 3 }
    },

    // --- HIVATALOS KYOKUSHIN KUMITE KÜZDŐIDŐ ÉS HOSSZABBÍTÁSI SZABÁLYTÁBLA ---
    // Pontosan a korcsoport-táblázat szerint:
    // Gyerek 3,2,1: 1+1 perc | Serdülő: 1,5+1 perc | Ifjúsági: 2+1 perc | Junior: 2+2+1 perc | Felnőtt: 2+2+mérlegelés*+2 perc | Senior: 1,5+1,5 perc
    KUMITE_IDO_SZABALYOK: {
        'GYEREK': {
            kulcs: 'GYEREK',
            korcsoportNev: 'Gyerek 3,2,1',
            keplet: '1 + 1 perc',
            teljesCimke: 'Gyerek 3,2,1 (1 + 1 perc)',
            fazisok: [
                { kod: 'ALAP',    nev: 'Alapidő (1 perc)',      rovid: 'ALAPIDŐ',        mp: 60, isMerlegeles: false },
                { kod: 'HOSSZ_1', nev: 'Hosszabbítás (1 perc)', rovid: 'HOSSZABBÍTÁS',   mp: 60, isMerlegeles: false }
            ]
        },
        'SERDULO': {
            kulcs: 'SERDULO',
            korcsoportNev: 'Serdülő',
            keplet: '1,5 + 1 perc',
            teljesCimke: 'Serdülő (1,5 + 1 perc)',
            fazisok: [
                { kod: 'ALAP',    nev: 'Alapidő (1,5 perc)',    rovid: 'ALAPIDŐ',        mp: 90, isMerlegeles: false },
                { kod: 'HOSSZ_1', nev: 'Hosszabbítás (1 perc)', rovid: 'HOSSZABBÍTÁS',   mp: 60, isMerlegeles: false }
            ]
        },
        'IFJUSAGI': {
            kulcs: 'IFJUSAGI',
            korcsoportNev: 'Ifjúsági',
            keplet: '2 + 1 perc',
            teljesCimke: 'Ifjúsági (2 + 1 perc)',
            fazisok: [
                { kod: 'ALAP',    nev: 'Alapidő (2 perc)',      rovid: 'ALAPIDŐ',        mp: 120, isMerlegeles: false },
                { kod: 'HOSSZ_1', nev: 'Hosszabbítás (1 perc)', rovid: 'HOSSZABBÍTÁS',   mp: 60,  isMerlegeles: false }
            ]
        },
        'JUNIOR': {
            kulcs: 'JUNIOR',
            korcsoportNev: 'Junior',
            keplet: '2 + 2 + 1 perc',
            teljesCimke: 'Junior (2 + 2 + 1 perc)',
            fazisok: [
                { kod: 'ALAP',    nev: 'Alapidő (2 perc)',         rovid: 'ALAPIDŐ',         mp: 120, isMerlegeles: false },
                { kod: 'HOSSZ_1', nev: '1. Hosszabbítás (2 perc)', rovid: '1. HOSSZABBÍTÁS', mp: 120, isMerlegeles: false },
                { kod: 'HOSSZ_2', nev: '2. Hosszabbítás (1 perc)', rovid: '2. HOSSZABBÍTÁS', mp: 60,  isMerlegeles: false }
            ]
        },
        'FELNOTT': {
            kulcs: 'FELNOTT',
            korcsoportNev: 'Felnőtt',
            keplet: '2 + 2 + mérlegelés* + 2 perc',
            teljesCimke: 'Felnőtt (2 + 2 + mérlegelés* + 2 perc)',
            fazisok: [
                { kod: 'ALAP',       nev: 'Alapidő (2 perc)',            rovid: 'ALAPIDŐ',            mp: 120, isMerlegeles: false },
                { kod: 'HOSSZ_1',    nev: '1. Hosszabbítás (2 perc)',    rovid: '1. HOSSZABBÍTÁS',    mp: 120, isMerlegeles: false },
                { kod: 'MERLEGELES', nev: 'Mérlegelés* (Súlyellenőrzés)', rovid: 'MÉRLEGELÉS*',       mp: 0,   isMerlegeles: true  },
                { kod: 'HOSSZ_2',    nev: 'Végső Hosszabbítás (2 perc)', rovid: 'VÉGSŐ HOSSZABBÍTÁS', mp: 120, isMerlegeles: false }
            ]
        },
        'SENIOR': {
            kulcs: 'SENIOR',
            korcsoportNev: 'Senior',
            keplet: '1,5 + 1,5 perc',
            teljesCimke: 'Senior (1,5 + 1,5 perc)',
            fazisok: [
                { kod: 'ALAP',    nev: 'Alapidő (1,5 perc)',      rovid: 'ALAPIDŐ',      mp: 90, isMerlegeles: false },
                { kod: 'HOSSZ_1', nev: 'Hosszabbítás (1,5 perc)', rovid: 'HOSSZABBÍTÁS', mp: 90, isMerlegeles: false }
            ]
        }
    },

    lekerKumiteIdoSzabaly: function(kategoria, overrideKulcs = null) {
        if (overrideKulcs && this.KUMITE_IDO_SZABALYOK[overrideKulcs]) {
            return this.KUMITE_IDO_SZABALYOK[overrideKulcs];
        }
        if (!kategoria) {
            return this.KUMITE_IDO_SZABALYOK['FELNOTT'];
        }

        const nyersNev = String(kategoria.name || '').toLowerCase()
            .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        const minAge = parseInt(kategoria.minAge) || 0;
        const maxAge = parseInt(kategoria.maxAge) || 0;

        // 1. Név alapú kulcsszó-felismerés (magyar és nemzetközi megnevezésekre is)
        if (nyersNev.includes('senior') || nyersNev.includes('veteran') || nyersNev.includes('masters') ||
            nyersNev.includes('35+') || nyersNev.includes('35-') || nyersNev.includes('40+') || nyersNev.includes('45+') || nyersNev.includes('50+')) {
            return this.KUMITE_IDO_SZABALYOK['SENIOR'];
        }
        if (nyersNev.includes('gyerek') || nyersNev.includes('gyermek') || nyersNev.includes('kids') || nyersNev.includes('child') ||
            /\b(u8|u9|u10|u11|6-7|8-9|10-11)\b/.test(nyersNev)) {
            return this.KUMITE_IDO_SZABALYOK['GYEREK'];
        }
        if (nyersNev.includes('serdulo') || /\b(u12|u13|12-13)\b/.test(nyersNev)) {
            return this.KUMITE_IDO_SZABALYOK['SERDULO'];
        }
        if (nyersNev.includes('ifjusagi') || /\b(ifi|kadet|cadet|u14|u15|14-15)\b/.test(nyersNev)) {
            return this.KUMITE_IDO_SZABALYOK['IFJUSAGI'];
        }
        if (nyersNev.includes('junior') || /\b(u16|u17|u18|16-17)\b/.test(nyersNev)) {
            return this.KUMITE_IDO_SZABALYOK['JUNIOR'];
        }
        if (nyersNev.includes('felnott') || nyersNev.includes('adult') || /\b(18-34|18\+|u21|u22)\b/.test(nyersNev)) {
            return this.KUMITE_IDO_SZABALYOK['FELNOTT'];
        }

        // 2. Életkor-határ (minAge / maxAge) alapú pontos besorolás
        if (minAge >= 35) return this.KUMITE_IDO_SZABALYOK['SENIOR'];
        if (maxAge > 0 && maxAge <= 11) return this.KUMITE_IDO_SZABALYOK['GYEREK'];
        if ((minAge >= 12 && maxAge > 0 && maxAge <= 13) || maxAge === 13) return this.KUMITE_IDO_SZABALYOK['SERDULO'];
        if ((minAge >= 14 && maxAge > 0 && maxAge <= 15) || maxAge === 15) return this.KUMITE_IDO_SZABALYOK['IFJUSAGI'];
        if ((minAge >= 16 && maxAge > 0 && maxAge <= 17) || maxAge === 17) return this.KUMITE_IDO_SZABALYOK['JUNIOR'];

        return this.KUMITE_IDO_SZABALYOK['FELNOTT'];
    },

    // Átlagos mérkőzés-időtartam becslés (mp) a "Mikor küzdök?" élő várakozási idő kalkulátorhoz
    becsulMeccsIdotartamMp: function(kategoria) {
        if (!kategoria) return 150;
        const isKata = (kategoria.matchType && kategoria.matchType.toUpperCase() === 'KATA');
        if (isKata) {
            return 90; // Kata bemutatás + bírói pontozás átlagosan ~1,5 perc
        }
        const szabaly = this.lekerKumiteIdoSzabaly(kategoria);
        const alapMp = (szabaly.fazisok && szabaly.fazisok[0]) ? szabaly.fazisok[0].mp : 120;
        // Alapidő + tatamira lépés, bírói döntés és átlagos hosszabbítási ráhagyás (+45 mp)
        return alapMp + 45;
    },

    becsulMeccsTatamiIdopontok: function(tatamik, kategoriak, meccsek, nowMs = null) {
        const eredmeny = {};
        const alapIdoMs = typeof nowMs === 'number' ? nowMs : Date.now();
        const tatLista = Array.isArray(tatamik) ? tatamik : [];
        const katLista = Array.isArray(kategoriak) ? kategoriak : [];
        const meccsLista = Array.isArray(meccsek) ? meccsek : [];

        const tatamiCsoportok = new Map();
        for (const m of meccsLista) {
            if (!m || m.isFinished) continue;
            const mKat = katLista.find(k => k.id === m.categoryId);
            const mIsKata = (mKat && mKat.matchType && mKat.matchType.toUpperCase() === 'KATA');
            if (mIsKata) {
                if (m.competitor1Id === null || m.competitor1Id === undefined) continue;
            } else if (m.competitor1Id !== null && m.competitor2Id === null && m.winnerId !== null) {
                continue;
            }
            const tKey = String(m.tatamiId || (mKat && mKat.tatamiId) || 0);
            if (!tatamiCsoportok.has(tKey)) tatamiCsoportok.set(tKey, []);
            tatamiCsoportok.get(tKey).push(m);
        }

        for (const [tKey, sor] of tatamiCsoportok.entries()) {
            sor.sort((a, b) => (a.matchOrder - b.matchOrder) || (a.id - b.id));
            const tObj = tatLista.find(t => String(t.id) === tKey);
            const tatamiNev = tObj ? tObj.name : (tKey !== '0' ? `Tatami #${tKey}` : 'Nincs tatami');
            const liveTatami = (tKey !== '0') ? this.lekerLiveTatamiAllapot(tKey) : null;
            const szunetMp = (liveTatami && typeof liveTatami.pauseUntilMs === 'number' && liveTatami.pauseUntilMs > alapIdoMs)
                ? Math.max(0, Math.round((liveTatami.pauseUntilMs - alapIdoMs) / 1000))
                : 0;

            let osszMp = szunetMp;
            sor.forEach((m, idx) => {
                const mKat = katLista.find(k => k.id === m.categoryId);
                const isMost = (idx === 0 && m.competitor1Id !== null && szunetMp === 0);
                const perc = (idx === 0 && szunetMp === 0) ? 0 : Math.max(1, Math.round(osszMp / 60));
                const varhatoDate = new Date(alapIdoMs + osszMp * 1000);
                const varhatoIdo = varhatoDate.toLocaleTimeString('hu-HU', { hour: '2-digit', minute: '2-digit' });

                eredmeny[m.id] = {
                    tatamiNev,
                    elotteDb: idx,
                    becsultPerc: perc,
                    varhatoIdo,
                    statuszKod: isMost ? 'MOST' : (idx === 1 ? 'FELKESZUL' : 'VARAKOZIK'),
                    statusBanner: (liveTatami && liveTatami.statusBanner) || '',
                    statusText: (liveTatami && liveTatami.statusText) || ''
                };

                if (idx === 0 && liveTatami && String(liveTatami.matchId) === String(m.id) && typeof liveTatami.remainingSeconds === 'number') {
                    osszMp += Math.max(25, liveTatami.remainingSeconds + 30);
                } else {
                    osszMp += this.becsulMeccsIdotartamMp(mKat);
                }
            });
        }
        return eredmeny;
    },

    // --- VONALRAJZOS (LINE-ART) SVG IKON KÖNYVTÁR ---
    ICONS: {
        'trophy': '<path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22"/><path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2Z"/>',
        'medal': '<path d="M7.21 15 2.66 7.14a2 2 0 0 1 .13-2.2L4.4 2.8A2 2 0 0 1 6 2h12a2 2 0 0 1 1.6.8l1.6 2.14a2 2 0 0 1 .14 2.2L16.79 15"/><path d="M11 12 5.12 2.2"/><path d="m13 12 5.88-9.8"/><path d="M8 7h8"/><circle cx="12" cy="17" r="5"/><path d="M12 18v-2h-.5"/>',
        'award': '<circle cx="12" cy="8" r="6"/><path d="M15.477 12.89 17 22l-5-3-5 3 1.523-9.11"/>',
        'chart': '<line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/>',
        'lock': '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
        'unlock': '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/>',
        'shield-check': '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/>',
        'user': '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
        'users': '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
        'user-plus': '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><line x1="19" x2="19" y1="8" y2="14"/><line x1="22" x2="16" y1="11" y2="11"/>',
        'edit': '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
        'trash': '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>',
        'check': '<polyline points="20 6 9 17 4 12"/>',
        'x': '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
        'alert': '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
        'ban': '<circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/>',
        'info': '<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>',
        'calendar': '<rect width="18" height="18" x="3" y="4" rx="2" ry="2"/><line x1="16" x2="16" y1="2" y2="6"/><line x1="8" x2="8" y1="2" y2="6"/><line x1="3" x2="21" y1="10" y2="10"/>',
        'file': '<path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/><line x1="16" x2="8" y1="13" y2="13"/><line x1="16" x2="8" y1="17" y2="17"/>',
        'image': '<rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>',
        'plus': '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
        'arrow-right': '<line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/>',
        'arrow-left': '<line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>',
        'undo': '<path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/>',
        'refresh': '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
        'search': '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
        'print': '<polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect width="12" height="8" x="6" y="14"/>',
        'home': '<path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/>',
        'scale': '<path d="m16 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z"/><path d="m2 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z"/><path d="M7 21h10"/><path d="M12 3v18"/><path d="M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2"/>',
        'shuffle': '<path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22"/><polyline points="18 2 22 6 18 10"/><path d="M2 6h1.9c1.5 0 2.9.9 3.6 2.2"/><path d="M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8"/><polyline points="18 14 22 18 18 22"/>',
        'star': '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
        'grid': '<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>',
        'folder': '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
        'git-branch': '<line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
        'megaphone': '<path d="m3 11 18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/>',
        'monitor': '<rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/>',
        'smartphone': '<rect width="14" height="20" x="5" y="2" rx="2" ry="2"/><path d="M12 18h.01"/>',
        'video': '<path d="m22 8-6 4 6 4V8Z"/><rect width="14" height="12" x="2" y="6" rx="2" ry="2"/>',
        'settings': '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
        'clock': '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
        'play': '<polygon points="5 3 19 12 5 21 5 3"/>',
        'pause': '<rect width="4" height="16" x="6" y="4"/><rect width="4" height="16" x="14" y="4"/>',
        'eye': '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
        'eye-off': '<path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/>',
        'pin': '<line x1="12" x2="12" y1="17" y2="22"/><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0-4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z"/>',
        'chevron-down': '<polyline points="6 9 12 15 18 9"/>',
        'chevron-up': '<polyline points="18 15 12 9 6 15"/>',
        'chevron-right': '<polyline points="9 18 15 12 9 6"/>',
        'shield': '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
        'target': '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>',
        'save': '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/>',
        'bolt': '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
        'clipboard': '<rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>',
        'circle': '<circle cx="12" cy="12" r="8"/>',
        'circle-dot': '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3"/>',
        'qr': '<rect width="5" height="5" x="3" y="3" rx="1"/><rect width="5" height="5" x="16" y="3" rx="1"/><rect width="5" height="5" x="3" y="16" rx="1"/><path d="M21 16h-3a2 2 0 0 0-2 2v3"/><path d="M21 21v.01"/><path d="M12 7v3a2 2 0 0 1-2 2H7"/><path d="M3 12h.01"/><path d="M12 3h.01"/><path d="M12 16v.01"/><path d="M16 12h1"/><path d="M21 12v.01"/><path d="M12 21v-1"/>',
        'volume': '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>',
        'volume-x': '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/>',
        'bell': '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
        'wifi': '<path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/>',
        'fingerprint': '<path d="M12 10a2 2 0 0 0-2 2c0 1.02-.1 2.51-.26 4"/><path d="M14 13.12c0 2.38 0 6.38-1 8.88"/><path d="M17.29 21.02c.12-.6.43-2.3.5-3.02"/><path d="M2 12a10 10 0 0 1 18-6"/><path d="M2 16h.01"/><path d="M21.8 16c.2-2 .131-5.354 0-6"/><path d="M5 19.5C5.5 18 6 15 6 12a6 6 0 0 1 .34-2"/><path d="M8.65 22c.21-.66.45-1.32.57-2"/><path d="M9 6.8a6 6 0 0 1 9 5.2v2"/>',
        'key': '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>'
    },

    icon: function(name, size = 16, extraClass = '') {
        const svgContent = this.ICONS[name] || this.ICONS['circle'];
        return `<svg class="tm-line-icon ${extraClass}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-0.18em;flex-shrink:0;display:inline-block;">${svgContent}</svg>`;
    },

    // --- HIVATALOS TATAMI MASTER™ VEKTOROS EMBLÉMA (KANKU-TATAMI OKTOGON LOGÓ) ---
    brandLogoSvg: function(size = 30, extraClass = 'tm-brand-logo') {
        return `<svg class="${extraClass}" width="${size}" height="${size}" viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="TATAMI MASTER™ Hivatalos Védjegy Logó">
            <polygon points="19,2 45,2 62,19 62,45 45,62 19,62 2,45 2,19" fill="#18181B" stroke="#FAF8F5" stroke-width="2.5" stroke-linejoin="round"/>
            <polygon points="21.5,6.5 42.5,6.5 57.5,21.5 57.5,42.5 42.5,57.5 21.5,57.5 6.5,42.5 6.5,21.5" fill="none" stroke="#FAF8F5" stroke-width="1.2" stroke-opacity="0.45" stroke-linejoin="round"/>
            <polygon points="32,10.5 51,32 32,53.5 13,32" fill="#18181B" stroke="#FAF8F5" stroke-width="2.3" stroke-linejoin="round"/>
            <circle cx="32" cy="17.5" r="2.3" fill="#FAF8F5"/>
            <path d="M20 24.5H44" stroke="#FAF8F5" stroke-width="2.8" stroke-linecap="round"/>
            <path d="M32 24.5V46" stroke="#FAF8F5" stroke-width="2.8" stroke-linecap="round"/>
            <path d="M22.5 41.5V29.5L32 37.5L41.5 29.5V41.5" stroke="#FAF8F5" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>`;
    },

    // --- VALÓS IDEJŰ (LIVE) ESZKÖZÖK KÖZÖTTI SZINKRONIZÁCIÓ (SSE + POLLING TARTALÉK + LOCALSTORAGE) ---
    initLiveSync: function() {
        if (this._liveSyncInditva) return;
        this._liveSyncInditva = true;

        // 1. Azonos gépen belüli azonnali szinkronizáció
        window.addEventListener('storage', (ev) => {
            if (!ev.key) return;
            if (ev.key === 'tatamiAdatok' || ev.key.startsWith('tatamiAdatok_')) {
                try {
                    const parsed = ev.newValue ? JSON.parse(ev.newValue) : null;
                    if (parsed) this.trigger('liveTatamiFrissult', parsed);
                } catch (e) {}
            } else if (['kataEredmenyek', 'kataDontoMeccsIdk', 'kumiteReszletek', 'tatamiVersenyAdatMap'].includes(ev.key) || ev.key.startsWith('tatamiNevezesLezarva_')) {
                this.trigger('liveAdatValtozott', { key: ev.key });
            }
        });

        // 2. Szerveroldali valós idejű (külön gépek, telefonok, TV-k, OBS közötti) szinkronizáció
        this._csatlakozzLiveStreamhez();

        // 3. Könnyűsúlyú biztonsági ellenőrzés arra az esetre, ha a Wi-Fi ideiglenesen bontaná az EventSource kapcsolatot
        setInterval(() => {
            if (!this._liveConnected && document.visibilityState !== 'hidden') {
                this.szinkronizalLiveSnapshotCsendben();
            }
        }, 2000);

        // 4. Visszatéréskor (fülváltás / telefon feloldás) azonnali szinkronizáció és SSE újracsatlakozás
        if (!this._visibilitySyncBound && typeof document !== 'undefined') {
            this._visibilitySyncBound = true;
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'visible') {
                    this.szinkronizalLiveSnapshotCsendben();
                    if (!this._liveConnected) {
                        this._csatlakozzLiveStreamhez();
                    }
                }
            });
        }
    },

    _alkalmazBejovoSnapshot: function(snap) {
        if (!snap || typeof snap !== 'object') return;
        const prevDataVer = this._liveDataVersion;
        if (snap.version) this._liveVersion = snap.version;
        if (snap.dataVersion) this._liveDataVersion = snap.dataVersion;

        // Megosztott állapotok szinkronizálása localStorage-ba (hogy minden meglévő lekérdező függvény azonnal lássa külön gépen is)
        if (snap.shared && typeof snap.shared === 'object') {
            this._alkalmazMegosztottAllapotHelyben('kataEredmenyek', snap.shared.kataEredmenyek);
            this._alkalmazMegosztottAllapotHelyben('kataDontoMeccsIdk', snap.shared.kataDontoMeccsIdk);
            this._alkalmazMegosztottAllapotHelyben('kumiteReszletek', snap.shared.kumiteReszletek);
            this._alkalmazMegosztottAllapotHelyben('versenyAdatMap', snap.shared.versenyAdatMap);
            this._alkalmazMegosztottAllapotHelyben('nevezesLezarva', snap.shared.nevezesLezarva);
            this._alkalmazMegosztottAllapotHelyben('oklevelSablonok', snap.shared.oklevelSablonok);
            this._alkalmazMegosztottAllapotHelyben('versenyMellekletek', snap.shared.versenyMellekletek);
            this._alkalmazMegosztottAllapotHelyben('dijatadoAllapot', snap.shared.dijatadoAllapot);
            this._alkalmazMegosztottAllapotHelyben('versenyBeallitasok', snap.shared.versenyBeallitasok);
            this._alkalmazMegosztottAllapotHelyben('versenyzoExtraAdatok', snap.shared.versenyzoExtraAdatok);
            if (snap.shared.tatamiKlubSablonok_v1 !== undefined) {
                this._alkalmazMegosztottAllapotHelyben('tatamiKlubSablonok_v1', snap.shared.tatamiKlubSablonok_v1);
            }
        }

        // Élő Tatami eredményjelzők szinkronizálása
        if (snap.tatamik && typeof snap.tatamik === 'object') {
            for (const tKey of Object.keys(snap.tatamik)) {
                const tAdat = snap.tatamik[tKey];
                if (tAdat && typeof tAdat === 'object') {
                    try {
                        localStorage.setItem('tatamiAdatok_' + tKey, JSON.stringify(tAdat));
                    } catch (e) {}
                }
            }
        }
        if (snap.latestTatami && typeof snap.latestTatami === 'object') {
            try {
                localStorage.setItem('tatamiAdatok', JSON.stringify(snap.latestTatami));
            } catch (e) {}
            this.trigger('liveTatamiFrissult', snap.latestTatami);
        }

        if (prevDataVer > 0 && snap.dataVersion && snap.dataVersion !== prevDataVer) {
            this.trigger('liveAdatValtozott', { type: 'data_changed', dataVersion: snap.dataVersion });
        }
    },

    _alkalmazMegosztottAllapotHelyben: function(key, val) {
        if (val === undefined || val === null) return;
        try {
            if (key === 'kataEredmenyek' || key === 'kataDontoMeccsIdk' || key === 'kumiteReszletek') {
                localStorage.setItem(key, JSON.stringify(val));
            } else if (key === 'versenyAdatMap') {
                localStorage.setItem('tatamiVersenyAdatMap', JSON.stringify(val));
            } else if (key === 'nevezesLezarva' && typeof val === 'object') {
                for (const vId of Object.keys(val)) {
                    localStorage.setItem('tatamiNevezesLezarva_' + vId, val[vId] ? 'true' : 'false');
                }
            } else if (key === 'oklevelSablonok' && typeof val === 'object') {
                localStorage.setItem('tatamiOklevelSablonok', JSON.stringify(val));
            } else if (key === 'versenyMellekletek' && typeof val === 'object') {
                localStorage.setItem('versenyMellekletek', JSON.stringify(val));
            } else if (key === 'dijatadoAllapot' && typeof val === 'object') {
                localStorage.setItem('tatamiDijatadoAllapot', JSON.stringify(val));
            } else if (key === 'versenyBeallitasok' && typeof val === 'object') {
                localStorage.setItem('tatamiVersenyBeallitasok', JSON.stringify(val));
            } else if (key === 'versenyzoExtraAdatok' && typeof val === 'object') {
                localStorage.setItem('tatamiVersenyzoExtraAdatok', JSON.stringify(val));
            } else if (key === 'tatamiKlubSablonok_v1' && typeof val === 'object') {
                localStorage.setItem('tatamiKlubSablonok_v1', JSON.stringify(val));
            }
        } catch (e) {}
    },

    _csatlakozzLiveStreamhez: function() {
        if (typeof EventSource === 'undefined') {
            this.szinkronizalLiveSnapshotCsendben();
            return;
        }
        try {
            if (this._liveEventSource) {
                this._liveEventSource.close();
            }
            const es = new EventSource(this.API_URL + '/LiveArena/stream');
            this._liveEventSource = es;

            es.onopen = () => {
                this._liveConnected = true;
                this.trigger('liveKapcsolatValtozott', { connected: true });
            };

            es.addEventListener('snapshot', (e) => {
                this._liveConnected = true;
                try {
                    const snap = JSON.parse(e.data);
                    this._alkalmazBejovoSnapshot(snap);
                    if (this.lekerAuthToken()) {
                        this.szinkronizalLiveSnapshotCsendben(true);
                    }
                } catch (err) {}
            });

            es.addEventListener('tatami_updated', (e) => {
                try {
                    const msg = JSON.parse(e.data);
                    if (msg.version) this._liveVersion = msg.version;
                    if (msg.tatami) {
                        const tKey = msg.tatamiKey || msg.tatami.tatamiId || 'default';
                        localStorage.setItem('tatamiAdatok_' + tKey, JSON.stringify(msg.tatami));
                        localStorage.setItem('tatamiAdatok', JSON.stringify(msg.tatami));
                        this.trigger('liveTatamiFrissult', msg.tatami);
                    }
                } catch (err) {}
            });

            es.addEventListener('shared_updated', (e) => {
                try {
                    const msg = JSON.parse(e.data);
                    if (msg.version) this._liveVersion = msg.version;
                    this._alkalmazMegosztottAllapotHelyben(msg.key, msg.value);
                    this.trigger('liveAdatValtozott', { type: 'shared_updated', key: msg.key });
                } catch (err) {}
            });

            es.addEventListener('data_changed', (e) => {
                try {
                    const msg = JSON.parse(e.data);
                    if (msg.version) this._liveVersion = msg.version;
                    if (msg.dataVersion) this._liveDataVersion = msg.dataVersion;
                    this.trigger('liveAdatValtozott', msg);
                } catch (err) {}
            });

            es.addEventListener('reset_all', () => {
                try {
                    localStorage.removeItem('kataEredmenyek');
                    localStorage.removeItem('kataDontoMeccsIdk');
                    localStorage.removeItem('kumiteReszletek');
                    localStorage.removeItem('tatamiVersenyAdatMap');
                    localStorage.removeItem('tatamiOklevelSablonok');
                    localStorage.removeItem('versenyMellekletek');
                    localStorage.removeItem('tatamiDijatadoAllapot');
                    localStorage.removeItem('tatamiVersenyBeallitasok');
                    localStorage.removeItem('tatamiVersenyzoExtraAdatok');
                    Object.keys(localStorage).forEach(k => {
                        if (k.startsWith('tatamiNevezesLezarva_') || k.startsWith('tatamiAdatok') || k.startsWith('tatamiKovetettVersenyzok_')) {
                            localStorage.removeItem(k);
                        }
                    });
                } catch (err) {}
                this.trigger('liveAdatValtozott', { type: 'reset_all' });
            });

            es.onerror = () => {
                this._liveConnected = false;
                this.trigger('liveKapcsolatValtozott', { connected: false });
            };
        } catch (e) {
            this._liveConnected = false;
        }
    },

    szinkronizalLiveSnapshotCsendben: async function(forceFull = false) {
        try {
            const since = forceFull ? 0 : (this._liveVersion || 0);
            const token = this.lekerAuthToken();
            const opts = token ? { headers: this.epitsAuthHeaders() } : undefined;
            const res = await fetch(`${this.API_URL}/LiveArena/snapshot?sinceVersion=${since}`, opts);
            if (!res.ok) return;
            const snap = await res.json();
            if (snap && snap.changed) {
                this._alkalmazBejovoSnapshot(snap);
            }
        } catch (e) {}
    },

    kuldesLiveTatamiAllapot: function(tatamiAdatok) {
        if (!tatamiAdatok || typeof tatamiAdatok !== 'object') return;
        const tKey = String(tatamiAdatok.tatamiId || 'default');
        try {
            const jsonStr = JSON.stringify(tatamiAdatok);
            localStorage.setItem('tatamiAdatok', jsonStr);
            localStorage.setItem('tatamiAdatok_' + tKey, jsonStr);
        } catch (e) {}

        fetch(this.API_URL + '/LiveArena/tatami', {
            method: 'POST',
            headers: this.epitsAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify(tatamiAdatok)
        }).catch(() => {});
    },

    kuldesLiveMegosztottAllapot: function(kulcs, ertek, merge = false) {
        fetch(this.API_URL + '/LiveArena/shared', {
            method: 'POST',
            headers: this.epitsAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ key: kulcs, value: ertek, merge: merge })
        }).catch(() => {});
    },

    lekerLiveTatamiAllapot: function(tatamiId = null) {
        if (tatamiId) {
            const specifikus = this.safeJsonParse('tatamiAdatok_' + tatamiId, null);
            if (specifikus) return specifikus;
        }
        return this.safeJsonParse('tatamiAdatok', null);
    },

    // --- AKTÍV VERSENY (MULTI-TOURNAMENT) KONTEXTUS ÉS AUTOMATIKUS KIVÁLASZTÁS ---
    initVersenyKontextus: function() {
        try {
            const params = new URLSearchParams(window.location.search);
            const urlVersenyId = parseInt(params.get('versenyId'));
            if (!isNaN(urlVersenyId) && urlVersenyId > 0) {
                localStorage.setItem('aktualisVersenyId', String(urlVersenyId));
                sessionStorage.setItem('tatamiManualVersenyId', String(urlVersenyId));
            }
        } catch (e) {}
    },

    keresLegaktualisabbVerseny: function(versenyek) {
        if (!Array.isArray(versenyek) || versenyek.length === 0) return null;
        if (versenyek.length === 1) return versenyek[0];

        const most = new Date();
        const maNap = new Date(most.getFullYear(), most.getMonth(), most.getDate()).getTime();
        const egyNapMs = 24 * 60 * 60 * 1000;

        const ertekel = (v) => {
            const st = (v.status || 'ÉLŐ / NYITVA').toUpperCase();
            const isLezartStatusz = st.includes('LEZÁR');

            let statuszPont = 2;
            if (isLezartStatusz) {
                statuszPont = 0;
            } else if (st.includes('ÉLŐ') || st.includes('NYITVA')) {
                statuszPont = 3;
            } else if (st.includes('NEVEZ')) {
                statuszPont = 2;
            }

            let vNap = maNap;
            if (v.date) {
                const d = new Date(v.date);
                if (!isNaN(d.getTime())) {
                    vNap = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
                }
            }

            const kulonbsegNap = Math.round((vNap - maNap) / egyNapMs);
            let idoKategoria = 2;
            if (Math.abs(kulonbsegNap) <= 1) {
                idoKategoria = 3;
            } else if (kulonbsegNap > 1) {
                idoKategoria = 2;
            } else {
                idoKategoria = 1;
            }

            return {
                v: v,
                statuszPont: statuszPont,
                idoKategoria: idoKategoria,
                absTavolsagNap: Math.abs(kulonbsegNap),
                id: v.id || 0
            };
        };

        const rangsorolt = versenyek.map(ertekel).sort((a, b) => {
            if (b.statuszPont !== a.statuszPont) return b.statuszPont - a.statuszPont;
            if (b.idoKategoria !== a.idoKategoria) return b.idoKategoria - a.idoKategoria;
            if (a.absTavolsagNap !== b.absTavolsagNap) return a.absTavolsagNap - b.absTavolsagNap;
            return b.id - a.id;
        });

        return rangsorolt[0].v;
    },

    isAutomatikusVersenyMod: function() {
        try {
            const params = new URLSearchParams(window.location.search);
            if (params.has('versenyId')) return false;
            return !sessionStorage.getItem('tatamiManualVersenyId');
        } catch (e) {
            return true;
        }
    },

    valasztdAutoAktualisVersenyt: function(versenyLista = null) {
        try {
            sessionStorage.removeItem('tatamiManualVersenyId');
            const url = new URL(window.location.href);
            if (url.searchParams.has('versenyId')) {
                url.searchParams.delete('versenyId');
                window.history.replaceState({}, '', url.toString());
            }
        } catch (e) {}

        const lista = Array.isArray(versenyLista)
            ? versenyLista
            : this.safeJsonParse('tatamiVersenyekCache', []);
        const autoV = this.keresLegaktualisabbVerseny(lista);
        if (autoV) {
            this.mentAktualisVerseny(autoV.id, autoV.name, false);
        }
        return autoV;
    },

    lekerAktualisVersenyId: function() {
        try {
            const params = new URLSearchParams(window.location.search);
            const urlVersenyId = parseInt(params.get('versenyId'));
            if (!isNaN(urlVersenyId) && urlVersenyId > 0) {
                return urlVersenyId;
            }
            const manualId = parseInt(sessionStorage.getItem('tatamiManualVersenyId'));
            if (!isNaN(manualId) && manualId > 0) {
                return manualId;
            }
        } catch (e) {}

        const cache = this.safeJsonParse('tatamiVersenyekCache', []);
        if (Array.isArray(cache) && cache.length > 0) {
            const autoV = this.keresLegaktualisabbVerseny(cache);
            if (autoV && autoV.id) return autoV.id;
        }
        return parseInt(localStorage.getItem('aktualisVersenyId')) || 1;
    },

    lekerAktualisVersenyNev: function() {
        return localStorage.getItem('aktualisVersenyNev') || 'Shobu HSE Országos Bajnokság 2026';
    },

    mentAktualisVerseny: function(id, nev, manualisValasztas = false) {
        const numId = parseInt(id) || 1;
        localStorage.setItem('aktualisVersenyId', String(numId));
        try {
            if (manualisValasztas) {
                sessionStorage.setItem('tatamiManualVersenyId', String(numId));
            }
        } catch (e) {}

        if (nev) {
            localStorage.setItem('aktualisVersenyNev', nev);
        } else {
            const cache = this.safeJsonParse('tatamiVersenyekCache', []);
            const talalat = cache.find(v => v.id === numId);
            if (talalat && talalat.name) {
                localStorage.setItem('aktualisVersenyNev', talalat.name);
            }
        }
        try {
            const url = new URL(window.location.href);
            if (url.searchParams.has('versenyId')) {
                url.searchParams.set('versenyId', String(numId));
                window.history.replaceState({}, '', url.toString());
            }
        } catch (e) {}
    },

    lekerVersenyAdatMap: function() {
        const alap = {
            alapVersenyId: 1,
            Competitors: {},
            Categories: {},
            Tatamis: {},
            Registrations: {},
            Matches: {}
        };
        const mentett = this.safeJsonParse('tatamiVersenyAdatMap', null);
        if (!mentett || typeof mentett !== 'object') return alap;
        return {
            alapVersenyId: mentett.alapVersenyId || 1,
            Competitors: mentett.Competitors || {},
            Categories: mentett.Categories || {},
            Tatamis: mentett.Tatamis || {},
            Registrations: mentett.Registrations || {},
            Matches: mentett.Matches || {}
        };
    },

    mentVersenyAdatMap: function(map) {
        try {
            localStorage.setItem('tatamiVersenyAdatMap', JSON.stringify(map));
            this.kuldesLiveMegosztottAllapot('versenyAdatMap', map, false);
        } catch (e) {}
    },

    hozzarendelEntitasVersenyhez: function(tipus, entitasId, versenyId = null) {
        if (!entitasId) return;
        const celVersenyId = parseInt(versenyId) || this.lekerAktualisVersenyId();
        const map = this.lekerVersenyAdatMap();
        if (!map[tipus]) map[tipus] = {};
        map[tipus][String(entitasId)] = celVersenyId;
        this.mentVersenyAdatMap(map);
    },

    lekerEntitasVersenyId: function(tipus, entitasId, alapVersenyId = null) {
        const map = this.lekerVersenyAdatMap();
        const alapId = alapVersenyId || map.alapVersenyId || 1;
        if (map[tipus] && map[tipus][String(entitasId)] !== undefined) {
            return parseInt(map[tipus][String(entitasId)]);
        }
        return alapId;
    },

    // --- VERSENY BEÁLLÍTÁSOK (NEVEZÉSI HATÁRIDŐ + JAPÁN / EURÓPAI ÉLETKOR-SZABÁLY) & NEVEZÉSLEZÁRÁS ---
    lekerVersenyBeallitasokMap: function() {
        const mentett = this.safeJsonParse('tatamiVersenyBeallitasok', {});
        return (mentett && typeof mentett === 'object') ? mentett : {};
    },

    lekerVersenyBeallitas: function(versenyId = null) {
        const vId = String(parseInt(versenyId, 10) || this.lekerAktualisVersenyId() || 1);
        const map = this.lekerVersenyBeallitasokMap();
        const alap = {
            registrationDeadline: '',
            ageRule: 'JAPAN',
            manualUnlockedAfterDeadline: false
        };
        const mentett = map[vId];
        if (!mentett || typeof mentett !== 'object') return alap;
        return {
            registrationDeadline: String(mentett.registrationDeadline || ''),
            ageRule: (mentett.ageRule === 'EUROPEAN') ? 'EUROPEAN' : 'JAPAN',
            manualUnlockedAfterDeadline: Boolean(mentett.manualUnlockedAfterDeadline)
        };
    },

    mentVersenyBeallitas: function(versenyId, valtozasok = {}) {
        const vId = String(parseInt(versenyId, 10) || this.lekerAktualisVersenyId() || 1);
        const map = this.lekerVersenyBeallitasokMap();
        const jelenlegi = this.lekerVersenyBeallitas(vId);
        map[vId] = Object.assign({}, jelenlegi, valtozasok || {});
        if (map[vId].ageRule !== 'EUROPEAN') map[vId].ageRule = 'JAPAN';
        try {
            localStorage.setItem('tatamiVersenyBeallitasok', JSON.stringify(map));
        } catch (e) {}
        const delta = {};
        delta[vId] = map[vId];
        this.kuldesLiveMegosztottAllapot('versenyBeallitasok', delta, true);
        return map[vId];
    },

    isNevezesiHataridoLejart: function(versenyId = null, nowMs = null) {
        const vId = parseInt(versenyId, 10) || this.lekerAktualisVersenyId();
        const beallitas = this.lekerVersenyBeallitas(vId);
        if (!beallitas || !beallitas.registrationDeadline) return false;
        const hataridoMs = new Date(beallitas.registrationDeadline).getTime();
        if (isNaN(hataridoMs)) return false;
        const mostMs = (typeof nowMs === 'number') ? nowMs : Date.now();
        return mostMs >= hataridoMs;
    },

    formazNevezesiHatarido: function(hataridoStr) {
        if (!hataridoStr) return '';
        const d = new Date(hataridoStr);
        if (isNaN(d.getTime())) return String(hataridoStr);
        return d.toLocaleString('hu-HU', {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit'
        });
    },

    isNevezesLezarva: function(versenyId = null, nowMs = null) {
        const vId = parseInt(versenyId) || this.lekerAktualisVersenyId();
        const perVerseny = localStorage.getItem('tatamiNevezesLezarva_' + vId);
        if (perVerseny === 'true') {
            return true;
        }
        const beallitas = this.lekerVersenyBeallitas(vId);
        if (this.isNevezesiHataridoLejart(vId, nowMs) && !beallitas.manualUnlockedAfterDeadline) {
            return true;
        }
        return false;
    },

    setNevezesLezarva: function(lezarva, versenyId = null) {
        const vId = parseInt(versenyId) || this.lekerAktualisVersenyId();
        localStorage.setItem('tatamiNevezesLezarva_' + vId, lezarva ? 'true' : 'false');
        const payload = {};
        payload[String(vId)] = !!lezarva;
        this.kuldesLiveMegosztottAllapot('nevezesLezarva', payload, true);

        const beallitas = this.lekerVersenyBeallitas(vId);
        if (beallitas && beallitas.registrationDeadline) {
            if (!lezarva && this.isNevezesiHataridoLejart(vId)) {
                this.mentVersenyBeallitas(vId, { manualUnlockedAfterDeadline: true });
            } else if (lezarva) {
                this.mentVersenyBeallitas(vId, { manualUnlockedAfterDeadline: false });
            }
        }
    },

    // --- VERSENYZŐ EXTRA METAADATOK (TELJES SZÜLETÉSI DÁTUM: ÉV-HÓ-NAP + NEM) ÉS JAPÁN / EURÓPAI ÉLETKOR-SZÁMÍTÁS ---
    lekerVersenyzoExtraMap: function() {
        const mentett = this.safeJsonParse('tatamiVersenyzoExtraAdatok', {});
        return (mentett && typeof mentett === 'object') ? mentett : {};
    },

    lekerVersenyzoExtra: function(compId) {
        if (compId === null || compId === undefined) return { birthDate: '', gender: '' };
        const map = this.lekerVersenyzoExtraMap();
        const rec = map[String(compId)];
        if (!rec || typeof rec !== 'object') return { birthDate: '', gender: '' };
        return {
            birthDate: String(rec.birthDate || ''),
            gender: String(rec.gender || '')
        };
    },

    mentVersenyzoExtra: function(compId, valtozasok = {}) {
        if (compId === null || compId === undefined) return null;
        const cKey = String(compId);
        const map = this.lekerVersenyzoExtraMap();
        const jelenlegi = this.lekerVersenyzoExtra(compId);
        map[cKey] = Object.assign({}, jelenlegi, valtozasok || {});
        try {
            localStorage.setItem('tatamiVersenyzoExtraAdatok', JSON.stringify(map));
        } catch (e) {}
        const delta = {};
        delta[cKey] = map[cKey];
        this.kuldesLiveMegosztottAllapot('versenyzoExtraAdatok', delta, true);
        return map[cKey];
    },

    normalizalSzulDatum: function(ertek, fallbackEv = null) {
        let nyersDatum = '';
        let nyersEv = (fallbackEv !== null && fallbackEv !== undefined && fallbackEv !== '') ? parseInt(fallbackEv, 10) : null;
        if (ertek && typeof ertek === 'object') {
            const ex = (ertek.id !== undefined) ? this.lekerVersenyzoExtra(ertek.id) : { birthDate: '' };
            nyersDatum = String(ertek.birthDate || ex.birthDate || '').trim();
            if (ertek.birthYear) nyersEv = parseInt(ertek.birthYear, 10);
        } else if (typeof ertek === 'string') {
            nyersDatum = ertek.trim();
        } else if (typeof ertek === 'number' && !isNaN(ertek)) {
            nyersEv = Math.trunc(ertek);
        }

        const mTeljes = nyersDatum.match(/^(\d{4})[.\-/\\\s]+(\d{1,2})[.\-/\\\s]+(\d{1,2})\.?$/);
        if (mTeljes) {
            const y = parseInt(mTeljes[1], 10);
            const m = parseInt(mTeljes[2], 10);
            const d = parseInt(mTeljes[3], 10);
            if (y >= 1900 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
                const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
                return { birthDate: iso, birthYear: y, month: m, day: d, hasFullDate: true };
            }
        }

        const mEv = nyersDatum.match(/^(\d{4})\.?$/);
        if (mEv) {
            const y = parseInt(mEv[1], 10);
            if (y >= 1900 && y <= 2100) {
                return { birthDate: '', birthYear: y, month: null, day: null, hasFullDate: false };
            }
        }

        if (nyersEv && !isNaN(nyersEv) && nyersEv >= 1900 && nyersEv <= 2100) {
            return { birthDate: '', birthYear: nyersEv, month: null, day: null, hasFullDate: false };
        }

        return { birthDate: '', birthYear: null, month: null, day: null, hasFullDate: false };
    },

    lekerAktivVersenyDatumEsKorSzabaly: function(opciok = null) {
        let vId = this.lekerAktualisVersenyId();
        let explicitDatum = '';
        let explicitRule = '';

        if (typeof opciok === 'number' && !isNaN(opciok)) {
            vId = opciok;
        } else if (typeof opciok === 'string' && opciok.trim()) {
            explicitDatum = opciok.trim();
        } else if (opciok && typeof opciok === 'object') {
            if (opciok.versenyId) vId = parseInt(opciok.versenyId, 10) || vId;
            if (opciok.versenyDatum || opciok.tournamentDate) explicitDatum = String(opciok.versenyDatum || opciok.tournamentDate).trim();
            if (opciok.ageRule) explicitRule = String(opciok.ageRule).toUpperCase();
        }

        const beallitas = this.lekerVersenyBeallitas(vId);
        const ageRule = (explicitRule === 'EUROPEAN' || explicitRule === 'JAPAN')
            ? explicitRule
            : (beallitas.ageRule || 'JAPAN');

        let datumStr = explicitDatum;
        let vObj = null;
        if (!datumStr) {
            const cache = this.safeJsonParse('tatamiVersenyekCache', []);
            vObj = Array.isArray(cache) ? (cache.find(v => v.id === vId) || cache[0]) : null;
            if (vObj && vObj.date) datumStr = String(vObj.date);
        }

        let tYear, tMonth, tDay;
        const isoMatch = String(datumStr || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (isoMatch) {
            tYear = parseInt(isoMatch[1], 10);
            tMonth = parseInt(isoMatch[2], 10);
            tDay = parseInt(isoMatch[3], 10);
        } else {
            const refDate = datumStr ? new Date(datumStr) : new Date();
            const validDate = isNaN(refDate.getTime()) ? new Date() : refDate;
            tYear = validDate.getFullYear();
            tMonth = validDate.getMonth() + 1;
            tDay = validDate.getDate();
        }

        // Ha a nyitott (még nem lezárult) verseny dátuma régebbi, mint a mai nap (pl. régi alapértelmezett dátum),
        // akkor a mai dátummal számolunk, hogy senkit ne mutasson 1 évvel fiatalabbnak a valós koránál!
        const isLezarult = Boolean(vObj && String(vObj.status || '').toUpperCase().includes('LEZÁR'));
        if (!explicitDatum && !isLezarult) {
            const ma = new Date();
            const mY = ma.getFullYear();
            const mM = ma.getMonth() + 1;
            const mD = ma.getDate();
            if (tYear < mY || (tYear === mY && (tMonth < mM || (tMonth === mM && tDay < mD)))) {
                tYear = mY;
                tMonth = mM;
                tDay = mD;
            }
        }

        return {
            versenyId: vId,
            ageRule,
            tYear,
            tMonth,
            tDay,
            tournamentDateIso: `${tYear}-${String(tMonth).padStart(2, '0')}-${String(tDay).padStart(2, '0')}`
        };
    },

    szamolVersenyzoKor: function(szulDatumVagyVersenyzo, opciok = null) {
        const norm = this.normalizalSzulDatum(szulDatumVagyVersenyzo);
        if (!norm.birthYear) return null;

        const ref = this.lekerAktivVersenyDatumEsKorSzabaly(opciok);
        if (norm.birthYear > ref.tYear) return null;

        if (ref.ageRule === 'JAPAN' && norm.hasFullDate) {
            let kor = ref.tYear - norm.birthYear;
            if (ref.tMonth < norm.month || (ref.tMonth === norm.month && ref.tDay < norm.day)) {
                kor--;
            }
            return Math.max(0, kor);
        }
        return Math.max(0, ref.tYear - norm.birthYear);
    },

    formazSzulDatum: function(ertek, fallbackEv = null) {
        const norm = this.normalizalSzulDatum(ertek, fallbackEv);
        if (norm.hasFullDate) {
            return `${norm.birthYear}. ${String(norm.month).padStart(2, '0')}. ${String(norm.day).padStart(2, '0')}.`;
        }
        if (norm.birthYear) return String(norm.birthYear);
        return '-';
    },

    formazSzulDatumEsKor: function(ertek, opciok = null) {
        const norm = this.normalizalSzulDatum(ertek);
        if (!norm.birthYear) return '-';
        const datumStr = this.formazSzulDatum(norm);
        const kor = this.szamolVersenyzoKor(norm, opciok);
        return (kor !== null) ? `${datumStr} (${kor} év)` : datumStr;
    },

    // --- KYOKUSHIN KUMITE FORMÁTUM SZABÁLY ---
    // 2..4 fő: Körmérkőzés (1 csoport)
    // 5 fő: Brazil módszer 3-2 (A[3] + B[2] csoport -> A2 vs B2 rájátszás -> A1, B1, D3 3 fős döntő körmérkőzés = 8 meccs)
    // 6 fő: Brazil módszer 3-3 (A[3] + B[3] csoport -> A2 vs B2 rájátszás -> A1, B1, D3 3 fős döntő körmérkőzés = 10 meccs)
    // 7+ fő: Egyenes kieséses ágrajz
    isKumiteKormeccsLetszam: function(indulokSzama) {
        return (parseInt(indulokSzama, 10) || 0) <= 4;
    },

    isKumiteBrazilLetszam: function(indulokSzama) {
        const n = parseInt(indulokSzama, 10) || 0;
        return n === 5 || n === 6;
    },

    isKumiteHatFosLetszam: function(indulokSzama) {
        return (parseInt(indulokSzama, 10) || 0) === 6;
    },

    isKumiteEgyenesKiesesLetszam: function(indulokSzama) {
        return (parseInt(indulokSzama, 10) || 0) >= 7;
    },

    isKumiteAgrajz: function(katMeccsek) {
        if (!Array.isArray(katMeccsek) || katMeccsek.length === 0) return false;
        const n = katMeccsek.length;
        return (n === 7 || n === 15 || n === 31 || n === 63 || n === 127);
    },

    /**
     * Felismeri az 5 fős (3-2) és 6 fős (3-3) Brazil módszeres Kumite kategória meccs-struktúráját.
     * Visszatér null-lal, ha nem Brazil rendszerű.
     */
    elemziBrazilKumiteStruktura: function(katMeccsek) {
        if (!Array.isArray(katMeccsek)) return null;
        const sorted = [...katMeccsek].sort((a, b) => a.id - b.id);
        const n = sorted.length;

        if (n === 8) {
            // 5 fős Brazil 3-2: A[0..2] (3 fő, 3 meccs), B[3] (2 fő, 1 meccs), Rájátszás[4], Döntő[5..7]
            const aIds = new Set();
            for (let i = 0; i < 3; i++) {
                if (sorted[i].competitor1Id) aIds.add(sorted[i].competitor1Id);
                if (sorted[i].competitor2Id) aIds.add(sorted[i].competitor2Id);
            }
            const bIds = new Set();
            if (sorted[3].competitor1Id) bIds.add(sorted[3].competitor1Id);
            if (sorted[3].competitor2Id) bIds.add(sorted[3].competitor2Id);
            const overlap = [...aIds].some(id => bIds.has(id));
            if (aIds.size === 3 && bIds.size === 2 && !overlap) {
                return {
                    tipus: 'BRAZIL_5',
                    letszam: 5,
                    cimke: '5 fős Brazil módszer (3–2 csoport)',
                    csoportA: sorted.slice(0, 3),
                    csoportB: sorted.slice(3, 4),
                    rajatszas: sorted[4],
                    donto: sorted.slice(5, 8)
                };
            }
        }

        if (n === 10) {
            // 6 fős Brazil 3-3: A[0..2] (3 fő, 3 meccs), B[3..5] (3 fő, 3 meccs), Rájátszás[6], Döntő[7..9]
            const aIds = new Set();
            for (let i = 0; i < 3; i++) {
                if (sorted[i].competitor1Id) aIds.add(sorted[i].competitor1Id);
                if (sorted[i].competitor2Id) aIds.add(sorted[i].competitor2Id);
            }
            const bIds = new Set();
            for (let i = 3; i < 6; i++) {
                if (sorted[i].competitor1Id) bIds.add(sorted[i].competitor1Id);
                if (sorted[i].competitor2Id) bIds.add(sorted[i].competitor2Id);
            }
            const overlap = [...aIds].some(id => bIds.has(id));
            if (aIds.size === 3 && bIds.size === 3 && !overlap) {
                return {
                    tipus: 'BRAZIL_6',
                    letszam: 6,
                    cimke: '6 fős Brazil módszer (3–3 csoport)',
                    csoportA: sorted.slice(0, 3),
                    csoportB: sorted.slice(3, 6),
                    rajatszas: sorted[6],
                    donto: sorted.slice(7, 10)
                };
            }
        }

        return null;
    },

    isKumiteBrazilRendszer: function(katMeccsek) {
        return this.elemziBrazilKumiteStruktura(katMeccsek) !== null;
    },

    /**
     * Csoporttabella számítása győzelmek, súlyozott pont és egymás elleni eredmény alapján.
     */
    szamolCsoportTabella: function(meccsek, kumiteAdatok = null) {
        const kumTar = kumiteAdatok || this.lekerKumiteReszletek();
        const stat = {};
        const headToHead = {};

        for (const m of (meccsek || [])) {
            [m.competitor1Id, m.competitor2Id].forEach(id => {
                if (id && !stat[id]) {
                    stat[id] = { id, lejatszott: 0, gy: 0, v: 0, sulyPont: 0, modok: [] };
                }
            });
            if (m.isFinished && m.winnerId && m.competitor1Id && m.competitor2Id) {
                const vesztesId = (m.winnerId === m.competitor1Id) ? m.competitor2Id : m.competitor1Id;
                const r = kumTar[m.id];
                const modKod = (r && r.winType) ? r.winType : 'HANTEI';
                const wt = this.WIN_TYPES[modKod] || this.WIN_TYPES['HANTEI'];
                if (stat[m.winnerId]) {
                    stat[m.winnerId].lejatszott++;
                    stat[m.winnerId].gy++;
                    stat[m.winnerId].sulyPont += wt.pont;
                    stat[m.winnerId].modok.push(wt.rovid + ' (' + wt.cimke + ')');
                }
                if (stat[vesztesId]) {
                    stat[vesztesId].lejatszott++;
                    stat[vesztesId].v++;
                }
                headToHead[`${m.winnerId}_${vesztesId}`] = 1;
                headToHead[`${vesztesId}_${m.winnerId}`] = -1;
            }
        }

        return Object.values(stat).sort((a, b) => {
            if (b.gy !== a.gy) return b.gy - a.gy;
            if (b.sulyPont !== a.sulyPont) return b.sulyPont - a.sulyPont;
            const h2h = headToHead[`${b.id}_${a.id}`] || 0;
            if (h2h !== 0) return h2h;
            return a.v - b.v;
        });
    },

    /**
     * 5 fős (3-2) és 6 fős (3-3) Brazil módszeres Kumite mérkőzések generálása:
     * - A csoport (3 fő) körmérkőzés (3 meccs)
     * - B csoport (2 fő = 1 meccs, vagy 3 fő = 3 meccs)
     * - Rájátszás a 3. döntős helyért: A2 vs B2 (1 meccs)
     * - 3 fős Döntő körmérkőzés az 1–3. helyért: A1 vs B1, A1 vs D3, B1 vs D3 (3 meccs)
     */
    generalBrazilKumiteMeccsek: function(categoryId, tatamiId, kiemeltek = [], tobbiek = [], startOrder = 1) {
        const kiemeltSor = [...(kiemeltek || [])];
        const egyebSor = [...(tobbiek || [])];
        const ossz = [...kiemeltSor, ...egyebSor];
        const n = ossz.length;

        if (n !== 5 && n !== 6) {
            return this.generalEgyenesKiesesMeccsek(categoryId, tatamiId, kiemeltek, tobbiek, startOrder);
        }

        const celA = 3;
        const celB = n === 5 ? 2 : 3;
        const csoportA = [];
        const csoportB = [];

        const kulcsszoKlub = (v) => String((v && v.club) || '').trim().toLowerCase();
        const azonosKlubSzam = (csop, klub) => klub ? csop.filter(x => kulcsszoKlub(x) === klub).length : 0;

        // 1. Kiemeltek szétosztása (1. -> A, 2. -> B, majd felváltva)
        for (let i = 0; i < kiemeltSor.length; i++) {
            const v = kiemeltSor[i];
            if (csoportA.length >= celA) csoportB.push(v);
            else if (csoportB.length >= celB) csoportA.push(v);
            else if (i % 2 === 0) csoportA.push(v);
            else csoportB.push(v);
        }

        // 2. Többi versenyző elosztása klubszétválasztással
        for (const v of egyebSor) {
            const k = kulcsszoKlub(v);
            if (csoportA.length >= celA) { csoportB.push(v); continue; }
            if (csoportB.length >= celB) { csoportA.push(v); continue; }
            const dbA = azonosKlubSzam(csoportA, k);
            const dbB = azonosKlubSzam(csoportB, k);
            if (dbA < dbB) csoportA.push(v);
            else if (dbB < dbA) csoportB.push(v);
            else if (csoportA.length <= csoportB.length) csoportA.push(v);
            else csoportB.push(v);
        }

        let sorszam = startOrder;
        const meccsek = [];

        // A csoport (3 fő -> 3 körmeccs)
        for (let i = 0; i < csoportA.length; i++) {
            for (let j = i + 1; j < csoportA.length; j++) {
                meccsek.push({
                    categoryId, tatamiId,
                    competitor1Id: csoportA[i].id, competitor2Id: csoportA[j].id,
                    matchOrder: sorszam++, isFinished: false, winnerId: null
                });
            }
        }

        // B csoport (2 fő -> 1 meccs, vagy 3 fő -> 3 körmeccs)
        for (let i = 0; i < csoportB.length; i++) {
            for (let j = i + 1; j < csoportB.length; j++) {
                meccsek.push({
                    categoryId, tatamiId,
                    competitor1Id: csoportB[i].id, competitor2Id: csoportB[j].id,
                    matchOrder: sorszam++, isFinished: false, winnerId: null
                });
            }
        }

        // Rájátszás a 3. döntős helyért: A2 vs B2
        meccsek.push({
            categoryId, tatamiId,
            competitor1Id: null, competitor2Id: null,
            matchOrder: sorszam++, isFinished: false, winnerId: null
        });

        // 3 fős Döntő Körmérkőzés (1: A1 vs B1, 2: A1 vs D3, 3: B1 vs D3)
        for (let d = 0; d < 3; d++) {
            meccsek.push({
                categoryId, tatamiId,
                competitor1Id: null, competitor2Id: null,
                matchOrder: sorszam++, isFinished: false, winnerId: null
            });
        }

        return meccsek;
    },

    isKumiteHatFosHibrid: function(katMeccsek) {
        if (!Array.isArray(katMeccsek) || katMeccsek.length !== 6) return false;
        const sorted = [...katMeccsek].sort((a, b) => a.id - b.id);
        const elsoHaromIds = new Set();
        for (let i = 0; i < 3; i++) {
            if (sorted[i].competitor1Id) elsoHaromIds.add(sorted[i].competitor1Id);
            if (sorted[i].competitor2Id) elsoHaromIds.add(sorted[i].competitor2Id);
        }
        return elsoHaromIds.size === 6;
    },

    /**
     * 6 fős Kumite Hibrid rendszer generálása:
     * - 1. forduló (3 páros egyenes kieséses selejtező):
     *     1. selejtező: A1 vs A2 -> Győztes 1 (vesztes kiesik)
     *     2. selejtező: B1 vs B2 -> Győztes 2 (vesztes kiesik)
     *     3. selejtező: C1 vs C2 -> Győztes 3 (vesztes kiesik)
     *   (A kiemeltek külön párba kerülnek, az azonos klubbelieket a sorsoló szétválasztja.)
     * - 2. forduló (A 3 győztes döntő körmérkőzése az 1–3. helyért):
     *     4. mérkőzés: 1. selejtező győztese vs. 2. selejtező győztese
     *     5. mérkőzés: 1. selejtező győztese vs. 3. selejtező győztese
     *     6. mérkőzés: 2. selejtező győztese vs. 3. selejtező győztese
     */
    generalHatFosKumiteHibridMeccsek: function(categoryId, tatamiId, kiemeltek = [], tobbiek = [], startOrder = 1) {
        const kiemeltSor = [...(kiemeltek || [])];
        const egyebSor = [...(tobbiek || [])];
        const ossz = [...kiemeltSor, ...egyebSor];
        if (ossz.length !== 6) {
            return this.generalEgyenesKiesesMeccsek(categoryId, tatamiId, kiemeltek, tobbiek, startOrder);
        }

        let sorszam = startOrder;
        const akaLista = [];
        for (let i = 0; i < 3; i++) {
            akaLista.push(kiemeltSor.length > 0 ? kiemeltSor.shift() : egyebSor.shift());
        }
        const shiroPool = [...egyebSor, ...kiemeltSor];
        const selejtezok = [];

        for (let i = 0; i < 3; i++) {
            const aka = akaLista[i];
            const kovAkaKlubok = new Set(akaLista.slice(i + 1).map(x => x.club));
            let valasztottIdx = -1;
            for (let j = 0; j < shiroPool.length; j++) {
                if (shiroPool[j].club === aka.club) continue;
                if (valasztottIdx === -1) valasztottIdx = j;
                if (kovAkaKlubok.has(shiroPool[j].club)) {
                    valasztottIdx = j;
                    break;
                }
            }
            if (valasztottIdx === -1) valasztottIdx = 0;
            const shiro = shiroPool.splice(valasztottIdx, 1)[0];

            selejtezok.push({
                categoryId,
                tatamiId,
                competitor1Id: aka.id,
                competitor2Id: shiro.id,
                matchOrder: sorszam++,
                isFinished: false,
                winnerId: null
            });
        }

        // 3 döntő körmérkőzés a 3 selejtező győztese között (G1-G2, G1-G3, G2-G3)
        const dontoKormeccsek = [
            { categoryId, tatamiId, competitor1Id: null, competitor2Id: null, matchOrder: sorszam++, isFinished: false, winnerId: null },
            { categoryId, tatamiId, competitor1Id: null, competitor2Id: null, matchOrder: sorszam++, isFinished: false, winnerId: null },
            { categoryId, tatamiId, competitor1Id: null, competitor2Id: null, matchOrder: sorszam++, isFinished: false, winnerId: null }
        ];

        return [...selejtezok, ...dontoKormeccsek];
    },

    /**
     * Kiszámítja, hogy egy adott létszámú egyenes kieséses táblán (pl. 8, 16, 32, 64)
     * melyik 1..M táblahelyekre kerülnek a kiemelt versenyzők (pl. 32-es táblán 4 kiemelt: 1., 32., 17., 16. hely).
     */
    szamolKiemeltPoziciok: function(indulokVagyAgrajzMeret) {
        const n = Math.max(2, parseInt(indulokVagyAgrajzMeret, 10) || 8);
        let agrajzMeret = 2;
        while (agrajzMeret < n) agrajzMeret *= 2;
        const r1Meret = agrajzMeret / 2;

        let matchSeeds = [1];
        while (matchSeeds.length < r1Meret) {
            const nextLen = matchSeeds.length * 2;
            const mirrorSum = nextLen + 1;
            const expanded = [];
            for (let i = 0; i < matchSeeds.length; i++) {
                const s = matchSeeds[i];
                if (i % 2 === 0) {
                    expanded.push(s, mirrorSum - s);
                } else {
                    expanded.push(mirrorSum - s, s);
                }
            }
            matchSeeds = expanded;
        }

        const prioritasIndexek = matchSeeds
            .map((seedRank, idx) => ({ seedRank, idx }))
            .sort((a, b) => a.seedRank - b.seedRank)
            .map(item => item.idx);

        // Páros meccsindexnél (0, 8, ...) a negyed/ág felső széle (2*mIdx + 1, pl. 1. és 17. hely),
        // páratlan meccsindexnél (7, 15, ...) a negyed/ág alsó széle (2*mIdx + 2, pl. 16. és 32. hely)!
        const tablaHelyek = prioritasIndexek.map(mIdx => (mIdx % 2 === 0) ? (2 * mIdx + 1) : (2 * mIdx + 2));
        return {
            agrajzMeret,
            r1Meret,
            prioritasIndexek,
            tablaHelyek
        };
    },

    /**
     * Egyenes kieséses (Kumite) ágrajz generálása szabványos kiemeléssel.
     * - A kiemelt versenyzők elsőbbséget kapnak az erőnyerő (bye) helyekre.
     * - A kiemelések és erőnyerők a tábla ellentétes ágaira/negyedeibe kerülnek
     *   (1. kiemelt felül, 2. alul, 3-4. a maradék ellentétes negyedekben stb.),
     *   így az élmezőny csak a végső fordulókban találkozhat.
     */
    generalEgyenesKiesesMeccsek: function(categoryId, tatamiId, kiemeltek = [], tobbiek = [], startOrder = 1) {
        const ossz = [...kiemeltek, ...tobbiek];
        if (ossz.length === 0) return [];

        let sorszam = startOrder;
        if (ossz.length === 1) {
            return [{
                categoryId,
                tatamiId,
                competitor1Id: ossz[0].id,
                competitor2Id: null,
                matchOrder: sorszam,
                isFinished: true,
                winnerId: ossz[0].id
            }];
        }

        let agrajzMeret = 2;
        while (agrajzMeret < ossz.length) agrajzMeret *= 2;

        const r1Meret = agrajzMeret / 2;
        const eronyerokSzama = agrajzMeret - ossz.length;

        // Szabványos ágrajz pozíciók rangsora (pl. 8-as ág / 4 R1 meccs -> [1, 4, 3, 2])
        let matchSeeds = [1];
        while (matchSeeds.length < r1Meret) {
            const nextLen = matchSeeds.length * 2;
            const mirrorSum = nextLen + 1;
            const expanded = [];
            for (let i = 0; i < matchSeeds.length; i++) {
                const s = matchSeeds[i];
                if (i % 2 === 0) {
                    expanded.push(s, mirrorSum - s);
                } else {
                    expanded.push(mirrorSum - s, s);
                }
            }
            matchSeeds = expanded;
        }

        // R1 meccsindexek fontossági sorrendben (1. seed helye, 2. seed helye, ...)
        const prioritasIndexek = matchSeeds
            .map((seedRank, idx) => ({ seedRank, idx }))
            .sort((a, b) => a.seedRank - b.seedRank)
            .map(item => item.idx);

        const elsoKor = new Array(r1Meret).fill(null);
        const kiemeltSor = [...kiemeltek];
        const egyebSor = [...tobbiek];

        // 1. Erőnyerő helyek kiosztása prioritás szerint (kiemeltek előnyt élveznek!)
        for (let p = 0; p < eronyerokSzama; p++) {
            const mIdx = prioritasIndexek[p];
            const versenyzo = kiemeltSor.length > 0 ? kiemeltSor.shift() : egyebSor.shift();
            elsoKor[mIdx] = {
                categoryId,
                tatamiId,
                competitor1Id: versenyzo.id,
                competitor2Id: null,
                isFinished: true,
                winnerId: versenyzo.id
            };
        }

        // 2. Valódi 1. fordulós mérkőzések aka oldalának feltöltése prioritás szerint
        const valodiSlotok = prioritasIndexek.slice(eronyerokSzama);
        const akaKiosztas = [];
        for (let mIdx of valodiSlotok) {
            const aka = kiemeltSor.length > 0 ? kiemeltSor.shift() : egyebSor.shift();
            akaKiosztas.push({ mIdx, aka });
        }

        // Ha több kiemelt volt, mint az összes 1. körös ághely, a fennmaradók a shiro oldal végére kerülnek
        const kiemeltIdSet = new Set(kiemeltek.map(k => k.id));
        const shiroPool = [...egyebSor, ...kiemeltSor];

        // 3. Shiro ellenfél választása (klubütközés kerülése + jövőbeli aka klubok figyelembevétele)
        akaKiosztas.forEach(({ mIdx, aka }, pos) => {
            const kovAkaKlubok = new Set(akaKiosztas.slice(pos + 1).map(x => x.aka.club));
            let valasztottIdx = -1;

            // Először az unseeded jelöltek közül keressünk olyan nem-ütközőt, aki segít elkerülni későbbi ütközést
            for (let i = 0; i < shiroPool.length; i++) {
                if (shiroPool[i].club === aka.club) continue;
                if (valasztottIdx === -1) valasztottIdx = i;
                if (!kiemeltIdSet.has(shiroPool[i].id) && kovAkaKlubok.has(shiroPool[i].club)) {
                    valasztottIdx = i;
                    break;
                }
            }
            if (valasztottIdx === -1) valasztottIdx = 0;

            const shiro = shiroPool.splice(valasztottIdx, 1)[0];
            // Ha kiemelt versenyző kerül egy negyed/félág alsó szélső mérkőzésébe (páratlan meccsindex: pl. 32-es táblán a 8. és 16. meccs),
            // akkor a mérkőzés alsó (SHIRO = 16. és 32.) ághelyére tesszük, hogy a 4 kiemelt pontosan a negyedek legtávolabbi szélein (1., 16., 17., 32. hely) álljon!
            const kiemeltAlsoSzelen = (mIdx % 2 === 1) && kiemeltIdSet.has(aka.id) && !kiemeltIdSet.has(shiro.id);
            elsoKor[mIdx] = {
                categoryId,
                tatamiId,
                competitor1Id: kiemeltAlsoSzelen ? shiro.id : aka.id,
                competitor2Id: kiemeltAlsoSzelen ? aka.id : shiro.id,
                isFinished: false,
                winnerId: null
            };
        });

        // 4. Sorba rendezés fentről lefelé az ágrajz sorrendjében és sorszámozás
        const generalt = [];
        for (let m of elsoKor) {
            m.matchOrder = sorszam++;
            generalt.push(m);
        }

        // 5. Következő fordulók generálása (automatikus továbbjutással az erőnyerőkről)
        let elozoKor = elsoKor;
        let korMeret = agrajzMeret / 4;
        while (korMeret >= 1) {
            const ujKor = [];
            for (let i = 0; i < korMeret; i++) {
                const m1 = elozoKor[i * 2];
                const m2 = elozoKor[i * 2 + 1];
                ujKor.push({
                    categoryId,
                    tatamiId,
                    competitor1Id: (m1 && m1.isFinished) ? m1.winnerId : null,
                    competitor2Id: (m2 && m2.isFinished) ? m2.winnerId : null,
                    matchOrder: sorszam++,
                    isFinished: false,
                    winnerId: null
                });
            }
            generalt.push(...ujKor);
            elozoKor = ujKor;
            korMeret /= 2;
        }

        return generalt;
    },

    // --- KOROSZTÁLYOS, NEMEK SZERINTI ÉS KATEGÓRIÁS SEGÉDFÜGGVÉNYEK ---
    _szovegTartalmazNoiKulcsszot: function(szoveg) {
        const s = String(szoveg || '').toLowerCase().trim();
        if (!s) return false;
        if (s === 'n') return true;
        if (/(?:^|[^a-záéíóöőúüű])(nő|női|noi|nők|nok|lány|lany|lányok|lanyok|leány|leany|leányok|leanyok|hölgy|holgy|hölgyek|holgyek|asszony)(?:$|[^a-záéíóöőúüű])/i.test(s)) {
            return true;
        }
        if (/(?:^|[^a-záéíóöőúüű])(girls?|wom[ae]n|females?|lady|ladies)(?:$|[^a-záéíóöőúüű])/i.test(s)) {
            return true;
        }
        return false;
    },

    _szovegTartalmazFerfiKulcsszot: function(szoveg) {
        const s = String(szoveg || '').toLowerCase().trim();
        if (!s) return false;
        if (s === 'f' || s === 'm') return true;
        if (/(?:^|[^a-záéíóöőúüű])(férfi|ferfi|férfiak|ferfiak|fiú|fiu|fiúk|fiuk)(?:$|[^a-záéíóöőúüű])/i.test(s)) {
            return true;
        }
        // Szóhatáros angol illesztés, hogy a "women" / "woman" / "female" SOHA ne illeszkedjen a "men" / "man" / "male" szavakra!
        if (/(?:^|[^a-záéíóöőúüű])(boys?|m[ae]n|males?)(?:$|[^a-záéíóöőúüű])/i.test(s)) {
            return true;
        }
        return false;
    },

    normalizalVersenyzoNem: function(nemSzoveg) {
        const s = String(nemSzoveg || '').trim();
        if (!s) return null;
        const noi = this._szovegTartalmazNoiKulcsszot(s);
        const ferfi = this._szovegTartalmazFerfiKulcsszot(s);
        if (noi && !ferfi) return 'NOI';
        if (ferfi && !noi) return 'FERFI';
        return null;
    },

    isVegyesKategoria: function(kat) {
        if (!kat) return false;
        const g = String(kat.gender || '').toLowerCase();
        const n = String(kat.name || '').toLowerCase();
        if (n.includes('vegyes') || n.includes('mixed') || n.includes('coed') || n.includes('közös') || n.includes('kozos') || n.includes('csipesz')) {
            return true;
        }
        const nevNoi = this._szovegTartalmazNoiKulcsszot(n);
        const nevFerfi = this._szovegTartalmazFerfiKulcsszot(n);
        if (nevNoi && nevFerfi) return true;
        if (nevNoi || nevFerfi) return false;
        if (g.includes('vegyes') || g.includes('mixed') || g.includes('coed') || g.includes('közös') || g.includes('kozos')) {
            return true;
        }
        return false;
    },

    isNoiKategoria: function(kat) {
        if (!kat || this.isVegyesKategoria(kat)) return false;
        const n = String(kat.name || '');
        const g = String(kat.gender || '');
        const nevNoi = this._szovegTartalmazNoiKulcsszot(n);
        const nevFerfi = this._szovegTartalmazFerfiKulcsszot(n);
        if (nevNoi && !nevFerfi) return true;
        if (nevFerfi && !nevNoi) return false;
        return this._szovegTartalmazNoiKulcsszot(g) && !this._szovegTartalmazFerfiKulcsszot(g);
    },

    isFerfiKategoria: function(kat) {
        if (!kat || this.isVegyesKategoria(kat)) return false;
        const n = String(kat.name || '');
        const g = String(kat.gender || '');
        const nevNoi = this._szovegTartalmazNoiKulcsszot(n);
        const nevFerfi = this._szovegTartalmazFerfiKulcsszot(n);
        if (nevFerfi && !nevNoi) return true;
        if (nevNoi && !nevFerfi) return false;
        return this._szovegTartalmazFerfiKulcsszot(g) && !this._szovegTartalmazNoiKulcsszot(g);
    },

    isSeniorKor: function(kor) {
        return typeof kor === 'number' && !isNaN(kor) && kor >= 35;
    },

    isFelnottKategoria: function(kat) {
        if (!kat) return false;
        const minA = (typeof kat.minAge === 'number' && kat.minAge > 0) ? kat.minAge : 0;
        const maxA = (typeof kat.maxAge === 'number' && kat.maxAge > 0) ? kat.maxAge : 99;
        const nyersNev = String(kat.name || '').toLowerCase()
            .normalize('NFD').replace(/[\u0300-\u036f]/g, '');

        // Utánpótlás / U21 / U22 kategóriák kizárása
        if (/\b(u8|u9|u10|u11|u12|u13|u14|u15|u16|u17|u18|u20|u21|u22)\b/.test(nyersNev)) {
            return false;
        }
        if ((nyersNev.includes('junior') || nyersNev.includes('ifjusagi') || nyersNev.includes('serdulo') || nyersNev.includes('gyerek') || nyersNev.includes('gyermek') || nyersNev.includes('ovis')) &&
            !nyersNev.includes('felnott') && !nyersNev.includes('adult') && !nyersNev.includes('18-34')) {
            return false;
        }
        // Tisztán Senior / Veterán / Masters (35+) kategóriák kizárása (azokat a versenyző saját életkora alapján vizsgáljuk)
        if ((nyersNev.includes('senior') || nyersNev.includes('veteran') || nyersNev.includes('masters') || /(?:^|[^0-9])(35\+|35-|40\+|45\+|50\+)/.test(nyersNev)) &&
            !nyersNev.includes('felnott') && !nyersNev.includes('adult') && !nyersNev.includes('18-34')) {
            return false;
        }

        // 1. Hivatalos Felnőtt korcsoport korhatár (18-34 év, ill. 18-35 év)
        if (minA === 18 && maxA >= 30 && maxA <= 35) {
            return true;
        }
        // 2. Név alapján explicit "18-34", "felnőtt" vagy "adult" kategória
        if (nyersNev.includes('18-34') || nyersNev.includes('felnott') || nyersNev.includes('adult')) {
            if (minA <= 18 && maxA >= 30) {
                return true;
            }
        }
        return false;
    },

    lekerSulySorrendErtek: function(kat) {
        if (!kat || !kat.name) return 9999;
        const nev = String(kat.name);

        // Kata Kyu-csoportok (A -> B -> C kategória)
        if (/-\s*A\s*kateg[oó]ria/i.test(nev)) return 1;
        if (/-\s*B\s*kateg[oó]ria/i.test(nev)) return 2;
        if (/-\s*C\s*kateg[oó]ria/i.test(nev)) return 3;

        // Súlycsoportok (pl. -30 kg, -35 kg, +35 kg) növekvő sorrendben
        const sulyMatch = nev.match(/([+-])\s*(\d+(?:[.,]\d+)?)\s*kg/i);
        if (sulyMatch) {
            const elojel = sulyMatch[1];
            const ertek = parseFloat(sulyMatch[2].replace(',', '.')) || 0;
            return elojel === '+' ? ertek + 0.001 : ertek;
        }
        return 9999;
    },

    lekerKorosztalyKulcs: function(kat) {
        if (!kat) return '999_999';
        const minA = kat.minAge ?? 0;
        const maxA = kat.maxAge ?? 99;
        return `${minA}_${maxA}`;
    },

    kategoriaSorrendHasonlito: function(katA, katB) {
        if (!katA || !katB) return 0;
        const minA = katA.minAge ?? 0;
        const minB = katB.minAge ?? 0;
        if (minA !== minB) return minA - minB;

        const maxA = katA.maxAge ?? 99;
        const maxB = katB.maxAge ?? 99;
        if (maxA !== maxB) return maxA - maxB;

        const noiA = TatamiMaster.isNoiKategoria(katA) ? 0 : 1;
        const noiB = TatamiMaster.isNoiKategoria(katB) ? 0 : 1;
        if (noiA !== noiB) return noiA - noiB;

        const sulyA = TatamiMaster.lekerSulySorrendErtek(katA);
        const sulyB = TatamiMaster.lekerSulySorrendErtek(katB);
        if (sulyA !== sulyB) return sulyA - sulyB;

        return (katA.id || 0) - (katB.id || 0);
    },

    bontKumiteMeccsekFordulokra: function(katMeccsek) {
        const rendezett = [...(katMeccsek || [])].sort((a, b) => a.id - b.id);
        const n = rendezett.length;

        if (this.isKumiteAgrajz(rendezett)) {
            const fordulok = [];
            let korMeret = (n + 1) / 2;
            let idx = 0;
            while (korMeret >= 1) {
                fordulok.push(rendezett.slice(idx, idx + korMeret));
                idx += korMeret;
                korMeret /= 2;
            }
            return fordulok;
        }

        const brazilInfo = this.elemziBrazilKumiteStruktura(rendezett);
        if (brazilInfo) {
            if (brazilInfo.tipus === 'BRAZIL_5') {
                return [
                    [brazilInfo.csoportA[0], brazilInfo.csoportB[0]],
                    [brazilInfo.csoportA[1]],
                    [brazilInfo.csoportA[2]],
                    [brazilInfo.rajatszas],
                    [brazilInfo.donto[0]],
                    [brazilInfo.donto[1]],
                    [brazilInfo.donto[2]]
                ];
            }
            return [
                [brazilInfo.csoportA[0], brazilInfo.csoportB[0]],
                [brazilInfo.csoportA[1], brazilInfo.csoportB[1]],
                [brazilInfo.csoportA[2], brazilInfo.csoportB[2]],
                [brazilInfo.rajatszas],
                [brazilInfo.donto[0]],
                [brazilInfo.donto[1]],
                [brazilInfo.donto[2]]
            ];
        }

        if (this.isKumiteHatFosHibrid(rendezett)) {
            return [
                rendezett.slice(0, 3),
                [rendezett[3]],
                [rendezett[4]],
                [rendezett[5]]
            ];
        }

        const maradek = [...rendezett];
        const korok = [];

        while (maradek.length > 0) {
            const aktualisKor = [];
            const foglaltVersenyzok = new Set();

            for (let i = 0; i < maradek.length; i++) {
                const m = maradek[i];
                const v1 = m.competitor1Id;
                const v2 = m.competitor2Id;

                const v1Foglalt = (v1 && foglaltVersenyzok.has(v1));
                const v2Foglalt = (v2 && foglaltVersenyzok.has(v2));

                if (!v1Foglalt && !v2Foglalt) {
                    aktualisKor.push(m);
                    if (v1) foglaltVersenyzok.add(v1);
                    if (v2) foglaltVersenyzok.add(v2);
                    maradek.splice(i, 1);
                    i--;
                }
            }
            korok.push(aktualisKor);
        }

        return korok;
    },

    /**
     * Egy tatami mérkőzéseinek optimális sorrendbe állítása:
     * 1. ELŐSZÖR MINDEN KATA, korosztályonként (pl. 8-9, majd 10-11, stb.):
     *    - Adott korosztály Lány selejtező(k) -> Adott korosztály Fiú selejtező(k)
     *    - Közvetlenül a korosztály Fiú selejtezője után: Adott korosztály Lány TOP 6 döntő(k) -> Adott korosztály Fiú TOP 6 döntő(k)
     *    - Csak ezután következik a következő Kata korosztály!
     * 2. MIUTÁN NINCS TÖBB KATA A TATAMIN, JÖNNEK A KUMITE KÜZDELMEK:
     *    - Szintén korosztályonként végighaladva (növekvő életkor szerint),
     *    - Korosztályon belül a kategóriákon (Lányok -> Fiúk, súlycsoportok szerint) fordulónként végigmenve egészen a korosztály döntőjéig,
     *    - Majd jöhet a következő Kumite korosztály.
     */
    epitsOptimalisTatamiSorrend: function(tatamiMeccsek, kategoriak) {
        if (!Array.isArray(tatamiMeccsek) || tatamiMeccsek.length === 0) return [];
        const katLista = Array.isArray(kategoriak) ? kategoriak : [];

        const katIdk = [...new Set(tatamiMeccsek.map(m => m.categoryId))];
        const tatamiKategoriak = katIdk
            .map(id => katLista.find(k => k.id === id) || { id: id, name: '', matchType: '', minAge: 999, maxAge: 999 })
            .sort((a, b) => this.kategoriaSorrendHasonlito(a, b));

        const kataKategoriak = tatamiKategoriak.filter(k => k.matchType && k.matchType.toUpperCase() === 'KATA');
        const kumiteKategoriak = tatamiKategoriak.filter(k => !k.matchType || k.matchType.toUpperCase() !== 'KATA');

        const csoportositKorosztalySzerint = (katTomb) => {
            const csoportMap = new Map();
            for (const kat of katTomb) {
                const kulcs = this.lekerKorosztalyKulcs(kat);
                if (!csoportMap.has(kulcs)) csoportMap.set(kulcs, []);
                csoportMap.get(kulcs).push(kat);
            }
            return Array.from(csoportMap.values());
        };

        const vegsoTatamiSorrend = [];

        // 1. FÁZIS: KATA KOROSZTÁLYONKÉNT
        // (Korosztály Lány Selejtező -> Korosztály Fiú Selejtező -> Korosztály Lány Döntő -> Korosztály Fiú Döntő)
        const kataKorosztalyCsoportok = csoportositKorosztalySzerint(kataKategoriak);
        for (const korCsoport of kataKorosztalyCsoportok) {
            // A) Az adott korosztály összes Kata SELEJTEZŐJE (Lányok, majd Fiúk)
            for (const kKat of korCsoport) {
                const selejtezok = tatamiMeccsek
                    .filter(m => m.categoryId === kKat.id && !this.isKataDontoMeccs(m.id))
                    .sort((a, b) => a.id - b.id);
                vegsoTatamiSorrend.push(...selejtezok);
            }
            // B) Közvetlenül a korosztály Fiú selejtezője után: az adott korosztály Kata DÖNTŐI (Lány döntő, majd Fiú döntő)
            for (const kKat of korCsoport) {
                const dontok = tatamiMeccsek
                    .filter(m => m.categoryId === kKat.id && this.isKataDontoMeccs(m.id))
                    .sort((a, b) => a.id - b.id);
                vegsoTatamiSorrend.push(...dontok);
            }
        }

        // 2. FÁZIS: KUMITE KOROSZTÁLYONKÉNT (miután a tatamin nincs több Kata)
        const kumiteKorosztalyCsoportok = csoportositKorosztalySzerint(kumiteKategoriak);
        for (const korCsoport of kumiteKorosztalyCsoportok) {
            const korosztalyForduloMap = [];
            const korosztalyDontok = [];

            for (const kumKat of korCsoport) {
                const mLista = tatamiMeccsek.filter(m => m.categoryId === kumKat.id);
                const fordulok = this.bontKumiteMeccsekFordulokra(mLista);

                if (fordulok.length > 1) {
                    const utolsoFordulo = fordulok.pop();
                    korosztalyDontok.push(...utolsoFordulo);
                }

                korosztalyForduloMap.push({
                    kategoria: kumKat,
                    fordulok: fordulok
                });
            }

            const maxForduloSzam = Math.max(0, ...korosztalyForduloMap.map(x => x.fordulok.length));
            for (let korIdx = 0; korIdx < maxForduloSzam; korIdx++) {
                for (const elem of korosztalyForduloMap) {
                    if (elem.fordulok[korIdx]) {
                        vegsoTatamiSorrend.push(...elem.fordulok[korIdx]);
                    }
                }
            }

            vegsoTatamiSorrend.push(...korosztalyDontok);
        }

        return vegsoTatamiSorrend;
    },

    rendezTatamiMenetrend: async function(celTatamiId = null) {
        const [frissMeccsek, frissKategoriak, frissTatamik] = await Promise.all([
            this.apiGet('Matches'),
            this.apiGet('Categories'),
            this.apiGet('Tatamis')
        ]);

        if (!Array.isArray(frissMeccsek) || frissMeccsek.length === 0) return 0;

        const tatamiIdk = celTatamiId
            ? [parseInt(celTatamiId)]
            : [...new Set([
                ...(Array.isArray(frissTatamik) ? frissTatamik.map(t => t.id) : []),
                ...frissMeccsek.map(m => m.tatamiId)
            ].filter(Boolean))];

        const frissitesiIgeretek = [];

        for (const tId of tatamiIdk) {
            const tatamiMeccsek = frissMeccsek.filter(m => m.tatamiId === tId);
            if (tatamiMeccsek.length === 0) continue;

            const vegsoTatamiSorrend = this.epitsOptimalisTatamiSorrend(tatamiMeccsek, frissKategoriak);

            for (let i = 0; i < vegsoTatamiSorrend.length; i++) {
                const meccs = vegsoTatamiSorrend[i];
                const ujSorszam = i + 1;
                if (meccs.matchOrder !== ujSorszam) {
                    meccs.matchOrder = ujSorszam;
                    frissitesiIgeretek.push(this.apiSend('Matches/' + meccs.id, 'PUT', {
                        id: meccs.id,
                        categoryId: meccs.categoryId,
                        tatamiId: meccs.tatamiId,
                        competitor1Id: meccs.competitor1Id ?? null,
                        competitor2Id: meccs.competitor2Id ?? null,
                        matchOrder: ujSorszam,
                        isFinished: Boolean(meccs.isFinished),
                        winnerId: meccs.winnerId ?? null
                    }));
                }
            }
        }

        if (frissitesiIgeretek.length > 0) {
            await Promise.all(frissitesiIgeretek);
        }
        return frissitesiIgeretek.length;
    },

    // --- EMOJI-MENTESÍTŐ (AUTOMATIKUS KARAKTERTISZTÍTÓ) ---
    stripEmojis: function(str) {
        if (typeof str !== 'string') return str;
        return str.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}\u{2300}-\u{23FF}\u{2B50}\u{2934}\u{2935}\u{25AA}-\u{25FE}\u{2194}-\u{21AA}]/gu, '').replace(/\s{2,}/g, ' ').trim();
    },

    // --- HACKER ELLENI VÉDELEM: XSS TISZTÍTÓ ---
    escapeHtml: function(str) {
        if (typeof str !== 'string') return str;
        return this.stripEmojis(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    },

    sanitizeMediaUrl: function(url, allowDataDocs = false) {
        const raw = String(url || '').trim();
        if (!raw) return '';
        if (/[\u0000-\u001f\u007f"'<>\\]/.test(raw)) return '';
        if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(raw)) {
            return raw.replace(/\s+/g, '');
        }
        if (allowDataDocs && /^data:application\/(?:pdf|msword|vnd\.openxmlformats-officedocument\.wordprocessingml\.document);base64,[A-Za-z0-9+/=\s]+$/i.test(raw)) {
            return raw.replace(/\s+/g, '');
        }
        if (/^https?:\/\/[^\s"'<>]+$/i.test(raw)) {
            return this.escapeHtml(raw);
        }
        return '';
    },

    sanitizePayload: function(obj) {
        if (!obj || typeof obj !== 'object') return obj;
        const tiszta = Array.isArray(obj) ? [] : {};
        for (let k in obj) {
            if (typeof obj[k] === 'string') {
                tiszta[k] = this.stripEmojis(obj[k].replace(/<\/?[^>]+(>|$)/g, ""));
            } else if (typeof obj[k] === 'object' && obj[k] !== null) {
                tiszta[k] = this.sanitizePayload(obj[k]);
            } else {
                tiszta[k] = obj[k];
            }
        }
        return tiszta;
    },

    // --- ISO/IEC 18004 SZABVÁNYÚ, 100% OFFLINE VEKTOROS (SVG) QR-KÓD GENERÁTOR ---
    generalQrSvg: function(szoveg, pixelMeret = 240) {
        const utf8Bytes = Array.from(new TextEncoder().encode(String(szoveg || '')));
        // Verziók 1..10 (ECC Level L: gyors és távolról is könnyen olvasható csarnokplakátokhoz)
        const VERZIO_TABLA = [
            null,
            { ver: 1,  total: 26,  ecPerBlock: 7,  b1: 1, d1: 19,  b2: 0, d2: 0,   align: [] },
            { ver: 2,  total: 44,  ecPerBlock: 10, b1: 1, d1: 34,  b2: 0, d2: 0,   align: [6, 18] },
            { ver: 3,  total: 70,  ecPerBlock: 15, b1: 1, d1: 55,  b2: 0, d2: 0,   align: [6, 22] },
            { ver: 4,  total: 100, ecPerBlock: 20, b1: 1, d1: 80,  b2: 0, d2: 0,   align: [6, 26] },
            { ver: 5,  total: 134, ecPerBlock: 26, b1: 1, d1: 108, b2: 0, d2: 0,   align: [6, 30] },
            { ver: 6,  total: 172, ecPerBlock: 18, b1: 2, d1: 68,  b2: 0, d2: 0,   align: [6, 34] },
            { ver: 7,  total: 196, ecPerBlock: 20, b1: 2, d1: 78,  b2: 0, d2: 0,   align: [6, 22, 38] },
            { ver: 8,  total: 242, ecPerBlock: 24, b1: 2, d1: 97,  b2: 0, d2: 0,   align: [6, 24, 42] },
            { ver: 9,  total: 292, ecPerBlock: 30, b1: 2, d1: 116, b2: 0, d2: 0,   align: [6, 26, 46] },
            { ver: 10, total: 346, ecPerBlock: 18, b1: 2, d1: 68,  b2: 2, d2: 69,  align: [6, 28, 50] }
        ];

        let cfg = VERZIO_TABLA[10];
        for (let v = 1; v <= 10; v++) {
            const c = VERZIO_TABLA[v];
            const dataCap = c.b1 * c.d1 + c.b2 * c.d2;
            const lenBits = v <= 9 ? 8 : 16;
            const maxBytes = Math.floor((dataCap * 8 - 4 - lenBits) / 8);
            if (utf8Bytes.length <= maxBytes) {
                cfg = c;
                break;
            }
        }

        const ver = cfg.ver;
        const dataCapacity = cfg.b1 * cfg.d1 + cfg.b2 * cfg.d2;
        const countBits = ver <= 9 ? 8 : 16;
        const maxAllowed = Math.floor((dataCapacity * 8 - 4 - countBits) / 8);
        const payloadBytes = utf8Bytes.slice(0, maxAllowed);

        // 1. Bitfolyam előállítása (Byte mode = 0100)
        const bits = [];
        const pushBits = (val, len) => {
            for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
        };
        pushBits(0b0100, 4);
        pushBits(payloadBytes.length, countBits);
        for (const b of payloadBytes) pushBits(b, 8);
        pushBits(0, Math.min(4, dataCapacity * 8 - bits.length));
        while (bits.length % 8 !== 0) bits.push(0);

        const dataWords = [];
        for (let i = 0; i < bits.length; i += 8) {
            let byteVal = 0;
            for (let j = 0; j < 8; j++) byteVal = (byteVal << 1) | bits[i + j];
            dataWords.push(byteVal);
        }
        let padToggle = 0;
        while (dataWords.length < dataCapacity) {
            dataWords.push(padToggle % 2 === 0 ? 0xEC : 0x11);
            padToggle++;
        }

        // 2. Reed-Solomon GF(256) hibajavító kódolás (0x11D polinom)
        const gfMultiply = (x, y) => {
            let z = 0;
            for (let i = 7; i >= 0; i--) {
                z = (z << 1) ^ ((z >>> 7) * 0x11D);
                z ^= ((y >>> i) & 1) * x;
            }
            return z;
        };

        const rsDivisor = (deg) => {
            const res = new Array(deg).fill(0);
            res[deg - 1] = 1;
            let root = 1;
            for (let i = 0; i < deg; i++) {
                for (let j = 0; j < deg; j++) {
                    res[j] = gfMultiply(res[j], root);
                    if (j + 1 < deg) res[j] ^= res[j + 1];
                }
                root = gfMultiply(root, 0x02);
            }
            return res;
        };

        const rsRemainder = (data, divisor) => {
            const rem = new Array(divisor.length).fill(0);
            for (const b of data) {
                const factor = b ^ rem.shift();
                rem.push(0);
                divisor.forEach((coef, idx) => {
                    rem[idx] ^= gfMultiply(coef, factor);
                });
            }
            return rem;
        };

        const divisor = rsDivisor(cfg.ecPerBlock);
        const blocksData = [];
        const blocksEc = [];
        let offset = 0;
        for (let i = 0; i < cfg.b1 + cfg.b2; i++) {
            const dLen = i < cfg.b1 ? cfg.d1 : cfg.d2;
            const block = dataWords.slice(offset, offset + dLen);
            offset += dLen;
            blocksData.push(block);
            blocksEc.push(rsRemainder(block, divisor));
        }

        const allCodewords = [];
        const maxDataLen = Math.max(cfg.d1, cfg.d2);
        for (let col = 0; col < maxDataLen; col++) {
            for (let b = 0; b < blocksData.length; b++) {
                if (col < blocksData[b].length) allCodewords.push(blocksData[b][col]);
            }
        }
        for (let col = 0; col < cfg.ecPerBlock; col++) {
            for (let b = 0; b < blocksEc.length; b++) {
                allCodewords.push(blocksEc[b][col]);
            }
        }

        // 3. Modul-mátrix felépítése
        const size = ver * 4 + 17;
        const modules = Array.from({ length: size }, () => new Array(size).fill(false));
        const isFunc = Array.from({ length: size }, () => new Array(size).fill(false));

        const setFunc = (col, row, dark) => {
            if (col < 0 || col >= size || row < 0 || row >= size) return;
            modules[row][col] = !!dark;
            isFunc[row][col] = true;
        };

        const drawFinder = (cx, cy) => {
            for (let dy = -4; dy <= 4; dy++) {
                for (let dx = -4; dx <= 4; dx++) {
                    const dist = Math.max(Math.abs(dx), Math.abs(dy));
                    const xx = cx + dx, yy = cy + dy;
                    if (xx >= 0 && xx < size && yy >= 0 && yy < size) {
                        setFunc(xx, yy, dist !== 2 && dist !== 4);
                    }
                }
            }
        };

        drawFinder(3, 3);
        drawFinder(size - 4, 3);
        drawFinder(3, size - 4);

        for (let i = 0; i < size; i++) {
            if (!isFunc[6][i]) setFunc(i, 6, i % 2 === 0);
            if (!isFunc[i][6]) setFunc(6, i, i % 2 === 0);
        }

        const alignPos = cfg.align;
        for (let i = 0; i < alignPos.length; i++) {
            for (let j = 0; j < alignPos.length; j++) {
                if ((i === 0 && j === 0) || (i === 0 && j === alignPos.length - 1) || (i === alignPos.length - 1 && j === 0)) continue;
                const cx = alignPos[i], cy = alignPos[j];
                for (let dy = -2; dy <= 2; dy++) {
                    for (let dx = -2; dx <= 2; dx++) {
                        setFunc(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
                    }
                }
            }
        }

        const drawFormatBits = (mask) => {
            const data5 = (0b01 << 3) | mask; // ECC Level L = 01
            let rem = data5;
            for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
            const fmtBits = ((data5 << 10) | rem) ^ 0x5412;
            const getBit = (idx) => ((fmtBits >>> idx) & 1) !== 0;

            for (let i = 0; i <= 5; i++) setFunc(8, i, getBit(i));
            setFunc(8, 7, getBit(6));
            setFunc(8, 8, getBit(7));
            setFunc(7, 8, getBit(8));
            for (let i = 9; i < 15; i++) setFunc(14 - i, 8, getBit(i));

            for (let i = 0; i < 8; i++) setFunc(size - 1 - i, 8, getBit(i));
            for (let i = 8; i < 15; i++) setFunc(8, size - 15 + i, getBit(i));
            setFunc(8, size - 8, true);
        };

        drawFormatBits(0);

        if (ver >= 7) {
            let rem = ver;
            for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
            const verBits = (ver << 12) | rem;
            for (let i = 0; i < 18; i++) {
                const bit = ((verBits >>> i) & 1) !== 0;
                const a = size - 11 + (i % 3);
                const b = Math.floor(i / 3);
                setFunc(a, b, bit);
                setFunc(b, a, bit);
            }
        }

        // 4. Zig-zag adatbitek elhelyezése
        let bitIdx = 0;
        for (let right = size - 1; right >= 1; right -= 2) {
            if (right === 6) right = 5;
            for (let vert = 0; vert < size; vert++) {
                for (let j = 0; j < 2; j++) {
                    const col = right - j;
                    const upward = ((right + 1) & 2) === 0;
                    const row = upward ? (size - 1 - vert) : vert;
                    if (!isFunc[row][col] && bitIdx < allCodewords.length * 8) {
                        const byteVal = allCodewords[bitIdx >>> 3];
                        modules[row][col] = ((byteVal >>> (7 - (bitIdx & 7))) & 1) !== 0;
                        bitIdx++;
                    }
                }
            }
        }

        // 5. Maszkolás (0-s maszk: sakktábla minta a maximális kontrasztért)
        const chosenMask = 0;
        for (let r = 0; r < size; r++) {
            for (let c = 0; c < size; c++) {
                if (!isFunc[r][c] && (r + c) % 2 === 0) {
                    modules[r][c] = !modules[r][c];
                }
            }
        }
        drawFormatBits(chosenMask);

        // 6. Tiszta SVG előállítása 4 modulos fehér csendes zónával (Quiet Zone)
        const quiet = 4;
        const totalMods = size + quiet * 2;
        let pathD = '';
        for (let r = 0; r < size; r++) {
            for (let c = 0; c < size; c++) {
                if (modules[r][c]) {
                    pathD += `M${c + quiet},${r + quiet}h1v1h-1z`;
                }
            }
        }
        return `<svg xmlns="http://www.w3.org/2000/svg" width="${pixelMeret}" height="${pixelMeret}" style="max-width:100%;height:auto;" viewBox="0 0 ${totalMods} ${totalMods}" shape-rendering="crispEdges" role="img" aria-label="QR-kód">
            <rect width="100%" height="100%" fill="#FFFFFF"/>
            <path d="${pathD}" fill="#18181B"/>
        </svg>`;
    },

    // --- NYOMTATHATÓ A4 CSARNOK QR-PLAKÁT MODAL („MIKOR KÜZDÖK?” ÉS ÉLŐ KÖVETÉS) ---
    nyitQrPlakatModal: async function(versenyObj = null) {
        const aktUser = this.lekerBejelentkezes();
        if (!aktUser || !aktUser.role || String(aktUser.role).toUpperCase() !== 'ADMIN') {
            this.toast('A QR-kód plakát csak adminisztrátorok számára érhető el.', true);
            return;
        }

        let modal = document.getElementById('tmQrPosterModal');
        if (modal) modal.remove();

        const aktId = (versenyObj && versenyObj.id) ? versenyObj.id : this.lekerAktualisVersenyId();
        const cache = this.safeJsonParse('tatamiVersenyekCache', []);
        const vAdat = versenyObj || cache.find(v => v.id === aktId) || {
            id: aktId,
            name: this.lekerAktualisVersenyNev(),
            organizer: 'Shobu HSE',
            date: new Date().toISOString()
        };

        // Alap URL összeállítása az audience.html oldalhoz
        const utvonal = window.location.pathname;
        const basePath = utvonal.toLowerCase().includes('/views/')
            ? utvonal.substring(0, utvonal.toLowerCase().indexOf('/views/'))
            : utvonal.replace(/\/[^\/]*$/, '');
        let defaultHost = window.location.host || 'localhost';
        let lanIpLista = [];

        try {
            const netRes = await fetch(this.API_URL + '/LiveArena/network-info');
            if (netRes.ok) {
                const netInfo = await netRes.json();
                if (Array.isArray(netInfo.lanIps) && netInfo.lanIps.length > 0) {
                    lanIpLista = netInfo.lanIps;
                    if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
                        const portPart = window.location.port ? (':' + window.location.port) : '';
                        defaultHost = lanIpLista[0] + portPart;
                    }
                }
            }
        } catch (e) {}

        const proto = window.location.protocol === 'https:' ? 'https:' : 'http:';
        const alapUrl = `${proto}//${defaultHost}${basePath}/views/audience.html?versenyId=${aktId}`;
        const datumSzoveg = vAdat.date ? new Date(vAdat.date).toLocaleDateString('hu-HU') : '-';

        if (!document.getElementById('tmQrPosterPrintStyle')) {
            const st = document.createElement('style');
            st.id = 'tmQrPosterPrintStyle';
            st.textContent = `
                @media print {
                    body.tm-printing-qr-poster > *:not(#tmQrPosterModal) { display: none !important; }
                    body.tm-printing-qr-poster { background: #FFFFFF !important; margin: 0 !important; padding: 0 !important; }
                    body.tm-printing-qr-poster #tmQrPosterModal {
                        position: static !important;
                        background: #FFFFFF !important;
                        padding: 0 !important;
                        overflow: visible !important;
                        display: block !important;
                    }
                    body.tm-printing-qr-poster .tm-qr-no-print { display: none !important; }
                    body.tm-printing-qr-poster #tmQrPosterSheet {
                        box-shadow: none !important;
                        border: 3px solid #18181B !important;
                        max-width: 100% !important;
                        margin: 0 auto !important;
                        page-break-inside: avoid !important;
                    }
                }
            `;
            document.head.appendChild(st);
        }

        const ipGombokHtml = lanIpLista.length > 0
            ? `<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:6px;">
                <span style="font-size:0.78rem;font-weight:700;color:#52525B;">Felismert helyi Wi-Fi IP cím(ek):</span>
                ${lanIpLista.map(ip => {
                    const portPart = window.location.port ? (':' + window.location.port) : '';
                    const cel = `${proto}//${ip}${portPart}${basePath}/views/audience.html?versenyId=${aktId}`;
                    return `<button type="button" class="btn btn-outline" style="padding:3px 9px;font-size:0.76rem;" onclick="document.getElementById('tmQrUrlInput').value='${this.escapeHtml(cel)}';TatamiMaster.frissitQrPlakatElonezet();">${this.icon('wifi', 12)} ${this.escapeHtml(ip)}</button>`;
                }).join('')}
               </div>`
            : '';

        modal = document.createElement('div');
        modal.id = 'tmQrPosterModal';
        modal.style.cssText = 'position:fixed;inset:0;background:rgba(24,24,27,0.84);z-index:10010;display:flex;align-items:flex-start;justify-content:center;padding:20px;overflow-y:auto;';
        modal.innerHTML = `
            <div style="background:#FAF8F5;width:100%;max-width:740px;border-radius:14px;padding:22px;box-shadow:0 24px 60px rgba(0,0,0,0.5);border:2px solid #18181B;color:#18181B;">
                <div class="tm-qr-no-print" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;padding-bottom:14px;border-bottom:1px solid #E4E0D7;margin-bottom:14px;">
                    <div style="display:flex;align-items:center;gap:10px;">
                        ${this.icon('qr', 22)}
                        <div>
                            <strong style="font-size:1.12rem;display:block;">Nyomtatható A4 Csarnok QR-Plakát</strong>
                            <span style="font-size:0.82rem;color:#52525B;">Függeszd ki a bejáratnál, a lelátón és a melegítőteremben!</span>
                        </div>
                    </div>
                    <div style="display:flex;gap:8px;flex-wrap:wrap;">
                        <button type="button" class="btn btn-outline-blue" onclick="TatamiMaster.letoltQrSvg()">
                            ${this.icon('save', 15)} QR-kód Letöltése (SVG)
                        </button>
                        <button type="button" class="btn btn-outline-green" onclick="TatamiMaster.nyomtatQrPlakat()">
                            ${this.icon('print', 15)} A4 Plakát Nyomtatása
                        </button>
                        <button type="button" class="btn btn-outline" onclick="document.getElementById('tmQrPosterModal').remove()">
                            ${this.icon('x', 15)} Bezárás
                        </button>
                    </div>
                </div>

                <div class="tm-qr-no-print" style="background:#FFFFFF;border:1px solid #E4E0D7;border-radius:10px;padding:12px 14px;margin-bottom:16px;">
                    <label for="tmQrUrlInput" style="font-size:0.82rem;font-weight:800;color:#18181B;display:block;margin-bottom:4px;">
                        QR-kód célcíme (URL – ha a telefonok helyi Wi-Fi-ről csatlakoznak, a gép helyi IP-címe szerepeljen a localhost helyett):
                    </label>
                    <input type="text" id="tmQrUrlInput" class="input-field" style="width:100%;font-weight:700;font-size:0.88rem;" value="${this.escapeHtml(alapUrl)}" oninput="TatamiMaster.frissitQrPlakatElonezet()">
                    ${ipGombokHtml}
                </div>

                <!-- NYOMTATHATÓ A4 PLAKÁT LAP (CSAK A LÉNYEG) -->
                <div id="tmQrPosterSheet" style="background:#FFFFFF;border:3px solid #18181B;border-radius:12px;padding:34px 24px;text-align:center;">
                    <h1 style="margin:0 0 8px 0;font-size:clamp(1.5rem, 4.5vw, 2.2rem);line-height:1.2;color:#18181B;text-transform:uppercase;letter-spacing:0.6px;">
                        ${this.escapeHtml(vAdat.name || 'Karate Bajnokság')}
                    </h1>
                    <div style="font-size:0.96rem;color:#52525B;font-weight:700;margin-bottom:26px;">
                        ${this.escapeHtml(datumSzoveg)}
                    </div>

                    <div id="tmQrSvgBox" style="display:inline-block;padding:16px;border:3px solid #18181B;border-radius:14px;background:#FFFFFF;margin-bottom:22px;max-width:100%;">
                        ${this.generalQrSvg(alapUrl, 300)}
                    </div>

                    <div style="font-size:1.18rem;font-weight:800;color:#990000;letter-spacing:0.4px;margin-bottom:10px;text-transform:uppercase;">
                        Élő eredmények &amp; ágrajzok — Olvasd be a telefonoddal!
                    </div>
                    <div id="tmQrUrlCaption" style="font-family:Consolas,monospace;font-size:0.84rem;color:#3F3F46;background:#FAF8F5;border:1px solid #E4E0D7;display:inline-block;padding:6px 14px;border-radius:6px;word-break:break-all;max-width:100%;">
                        ${this.escapeHtml(alapUrl)}
                    </div>
                </div>
            </div>
        `;
        document.body.appendChild(modal);
    },

    frissitQrPlakatElonezet: function() {
        const inp = document.getElementById('tmQrUrlInput');
        const svgBox = document.getElementById('tmQrSvgBox');
        const cap = document.getElementById('tmQrUrlCaption');
        if (!inp || !svgBox) return;
        const url = inp.value.trim() || window.location.href;
        svgBox.innerHTML = this.generalQrSvg(url, 300);
        if (cap) cap.innerText = url;
    },

    nyomtatQrPlakat: function() {
        document.body.classList.add('tm-printing-qr-poster');
        setTimeout(() => {
            window.print();
            setTimeout(() => document.body.classList.remove('tm-printing-qr-poster'), 400);
        }, 80);
    },

    letoltQrSvg: function() {
        const svgEl = document.querySelector('#tmQrSvgBox svg');
        if (!svgEl) return;
        const blob = new Blob([svgEl.outerHTML], { type: 'image/svg+xml;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `TATAMI_MASTER_QR_Verseny_${this.lekerAktualisVersenyId()}.svg`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    },

    injectDesignSystem: function() {
        const utvonal = window.location.pathname.toLowerCase();
        const isViews = utvonal.includes('/views/');
        const rootPrefix = isViews ? '../' : '';

        if (!document.getElementById('tmFaviconSvg')) {
            document.querySelectorAll('link[rel*="icon"]').forEach(el => el.remove());

            const favSvg = document.createElement('link');
            favSvg.id = 'tmFaviconSvg';
            favSvg.rel = 'icon';
            favSvg.type = 'image/svg+xml';
            favSvg.href = rootPrefix + 'favicon.svg';
            document.head.appendChild(favSvg);

            const favShortcut = document.createElement('link');
            favShortcut.rel = 'shortcut icon';
            favShortcut.type = 'image/svg+xml';
            favShortcut.href = rootPrefix + 'favicon.svg';
            document.head.appendChild(favShortcut);
        }

        if (!document.querySelector('meta[name="copyright"]')) {
            const metaCopy = document.createElement('meta');
            metaCopy.name = 'copyright';
            metaCopy.content = '© 2026 TATAMI MASTER™ - Shobu HSE. Minden jog fenntartva (All Rights Reserved).';
            document.head.appendChild(metaCopy);

            const metaTm = document.createElement('meta');
            metaTm.name = 'application-name';
            metaTm.content = 'TATAMI MASTER™';
            document.head.appendChild(metaTm);
        }

        if (document.title && document.title.includes('Tatami Master') && !document.title.includes('™')) {
            document.title = document.title.replace('Tatami Master', 'TATAMI MASTER™');
        }

        if (utvonal.includes('tv_kijelzo.html') || utvonal.includes('obs_overlay.html')) return;

        if (!document.getElementById('tmDesignSystemCss')) {
            const prefix = isViews ? '../CSS/' : 'CSS/';
            const link = document.createElement('link');
            link.id = 'tmDesignSystemCss';
            link.rel = 'stylesheet';
            link.href = prefix + 'design_system.css?v=20261228_v2';
            document.head.appendChild(link);
        }

        const runBranding = () => this.injectBrandingAndLegal(rootPrefix);
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', runBranding);
        } else {
            runBranding();
        }
    },

    injectBrandingAndLegal: function(rootPrefix = '') {
        const headerH1 = document.querySelector('.top-header h1');
        if (headerH1) {
            const firstSvg = headerH1.querySelector('svg');
            if (firstSvg && !firstSvg.classList.contains('tm-brand-logo')) {
                const wrapper = document.createElement('span');
                wrapper.style.display = 'inline-flex';
                wrapper.style.alignItems = 'center';
                wrapper.innerHTML = this.brandLogoSvg(30);
                firstSvg.replaceWith(wrapper.firstElementChild);
            }
            const emEl = headerH1.querySelector('em');
            if (emEl && !emEl.innerHTML.includes('™')) {
                emEl.innerHTML = `TATAMI MASTER<sup class="tm-trademark" title="TATAMI MASTER™ – Szerzői jogi védelem alatt álló márkanév és embléma">™</sup>`;
            }
        }

        const utvonal = window.location.pathname.toLowerCase();
        if (utvonal.includes('/views/') && !document.getElementById('adminAktivVersenyBar') && !document.getElementById('audienceVersenyBar') && !document.getElementById('tmSubpageVersenyBar')) {
            this.injectSubpageVersenyBar();
        }

        if (!document.getElementById('tmLegalFooter')) {
            const footer = document.createElement('footer');
            footer.id = 'tmLegalFooter';
            footer.className = 'tm-legal-footer';
            footer.innerHTML = `
                <div class="tm-legal-footer-top">
                    <div class="tm-legal-footer-brand">
                        ${this.brandLogoSvg(24)}
                        <div>
                            <div style="font-weight: 700; color: #18181B;">
                                &copy; 2026 TATAMI MASTER<sup style="font-size:0.7em;">&trade;</sup> – Shobu HSE Kyokushin Karate Versenyrendszer. Minden jog fenntartva.
                            </div>
                            <div style="font-size: 0.75rem; color: #52525B; margin-top: 2px;">
                                A TATAMI MASTER&trade; név, a Kanku-Tatami Oktogon embléma és a szoftveres felület szerzői jogi védelem (1999. évi LXXVI. tv.) alatt áll.
                            </div>
                            <div style="font-size: 0.76rem; color: #3F3F46; margin-top: 3px;">
                                Üzemeltető: <strong>Vácrátóti Harcművészeti Sportegyesület</strong> &bull; Főprojekt tervező és rendszerfejlesztő: <a href="https://www.instagram.com/kolomarki/" target="_blank" rel="noopener noreferrer" style="color:#18181B;font-weight:700;text-decoration:underline;">Kolonics Márk</a> &bull; Design és arculati megvalósítás: <a href="https://www.instagram.com/kovacspeti.enpera/" target="_blank" rel="noopener noreferrer" style="color:#18181B;font-weight:700;text-decoration:underline;">Kovács Péter</a> &bull; Szerverüzemeltetés és tárhely: <a href="https://szerverem.hu/" target="_blank" rel="noopener noreferrer" style="color:#990000;font-weight:700;text-decoration:none;">szerverem.hu</a>
                            </div>
                        </div>
                    </div>
                    <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                        <a href="${rootPrefix}logo.svg" download="TATAMI_MASTER_Official_Logo.svg" class="tm-legal-badge-btn" style="text-decoration:none;">
                            ${this.icon('image', 13)}
                            <span>Hivatalos Logó (SVG)</span>
                        </a>
                        <button type="button" class="tm-legal-badge-btn" onclick="TatamiMaster.mutatVedjegyNyilatkozat('${rootPrefix}')">
                            ${this.icon('shield-check', 14)}
                            <span>Védjegy &amp; Oltalmi Adatlap (&trade; / &copy;)</span>
                        </button>
                    </div>
                </div>
                <nav class="tm-legal-footer-nav" aria-label="Jogi tájékoztatók">
                    <a href="${rootPrefix}jogi.html?v=20261228_v4#impresszum" onclick="if (typeof window.valtsJogiFul === 'function') { window.valtsJogiFul('impresszum', event); }">Impresszum</a>
                    <span class="tm-legal-footer-sep" aria-hidden="true">|</span>
                    <a href="${rootPrefix}jogi.html?v=20261228_v4#adatkezeles" onclick="if (typeof window.valtsJogiFul === 'function') { window.valtsJogiFul('adatkezeles', event); }">Adatkezelési tájékoztató</a>
                    <span class="tm-legal-footer-sep" aria-hidden="true">|</span>
                    <a href="${rootPrefix}jogi.html?v=20261228_v4#suti" onclick="if (typeof window.valtsJogiFul === 'function') { window.valtsJogiFul('suti', event); }">Süti (Cookie) tájékoztató</a>
                    <span class="tm-legal-footer-sep" aria-hidden="true">|</span>
                    <a href="${rootPrefix}jogi.html?v=20261228_v4#aszf" onclick="if (typeof window.valtsJogiFul === 'function') { window.valtsJogiFul('aszf', event); }">Felhasználási feltételek</a>
                </nav>
            `;
            document.body.appendChild(footer);
        }

        this.injectCookieNotice(rootPrefix);
    },

    isCookieNoticeAccepted: function() {
        try {
            const raw = localStorage.getItem('cookie_notice_accepted');
            if (!raw) return false;
            if (raw === 'true' || raw === '1') return true;
            const parsed = JSON.parse(raw);
            if (parsed && parsed.accepted) {
                if (!parsed.expiresAt || Number(parsed.expiresAt) > Date.now()) {
                    return true;
                }
                localStorage.removeItem('cookie_notice_accepted');
            }
        } catch (e) {}
        return false;
    },

    acceptCookieNotice: function() {
        try {
            const oneYearMs = 365 * 24 * 60 * 60 * 1000;
            localStorage.setItem('cookie_notice_accepted', JSON.stringify({
                accepted: true,
                timestamp: Date.now(),
                expiresAt: Date.now() + oneYearMs
            }));
        } catch (e) {}
        const el = document.getElementById('tmCookieNotice');
        if (el) el.remove();
    },

    injectCookieNotice: function(rootPrefix = '') {
        if (this.isCookieNoticeAccepted() || document.getElementById('tmCookieNotice')) return;
        const bar = document.createElement('div');
        bar.id = 'tmCookieNotice';
        bar.className = 'tm-cookie-banner';
        bar.setAttribute('role', 'region');
        bar.setAttribute('aria-label', 'Süti tájékoztató');
        bar.innerHTML = `
            <div class="tm-cookie-banner-text">
                ${this.icon('shield', 18)}
                <span>A tatamimaster.hu a biztonságos működéshez és bejelentkezéshez elengedhetetlen sütiket (cookie-kat) és hCaptcha védelmet használ. Részletek a <a href="${rootPrefix}jogi.html?v=20261228_v4#suti" onclick="if (typeof window.valtsJogiFul === 'function') { window.valtsJogiFul('suti', event); }">Süti tájékoztatóban</a>.</span>
            </div>
            <button type="button" class="tm-cookie-accept-btn" onclick="TatamiMaster.acceptCookieNotice()">Rendben</button>
        `;
        document.body.appendChild(bar);
    },

    injectSubpageVersenyBar: async function() {
        const container = document.querySelector('main.admin-container') || document.querySelector('main');
        if (!container || document.getElementById('tmSubpageVersenyBar')) return;

        const bar = document.createElement('div');
        bar.id = 'tmSubpageVersenyBar';
        bar.className = 'pro-card';
        bar.style.cssText = 'padding:12px 18px;margin-bottom:18px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;border:1.5px solid #18181B;background:#FFFFFF;';
        bar.innerHTML = `
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                <span style="background:#18181B;color:#FAF8F5;padding:4px 10px;border-radius:6px;font-weight:700;font-size:0.78rem;display:inline-flex;align-items:center;gap:6px;">
                    ${this.icon('trophy', 14)} AKTÍV VERSENY
                </span>
                <strong id="tmSubpageVersenyNev" style="font-size:1.02rem;color:#18181B;">${this.escapeHtml(this.lekerAktualisVersenyNev())}</strong>
            </div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <label for="tmSubpageVersenySelect" style="font-size:0.84rem;font-weight:700;color:#52525B;">Verseny váltása:</label>
                <select id="tmSubpageVersenySelect" class="input-field" style="min-width:240px;padding:6px 12px;font-weight:700;" onchange="TatamiMaster.valtsSubpageVersenyt(this.value)"></select>
            </div>
        `;
        container.insertBefore(bar, container.firstChild);

        try {
            const versenyek = await this.apiGet('Tournaments');
            const sel = document.getElementById('tmSubpageVersenySelect');
            const nevEl = document.getElementById('tmSubpageVersenyNev');
            const aktId = this.lekerAktualisVersenyId();
            if (sel && Array.isArray(versenyek)) {
                sel.innerHTML = versenyek.map(v =>
                    `<option value="${v.id}" ${v.id === aktId ? 'selected' : ''}>#${v.id} – ${this.escapeHtml(v.name)} (${this.escapeHtml(v.status || 'ÉLŐ')})</option>`
                ).join('');
            }
            const aktObj = Array.isArray(versenyek) ? versenyek.find(v => v.id === aktId) : null;
            if (aktObj && nevEl) {
                nevEl.innerText = aktObj.name;
            }
        } catch (e) {}
    },

    valtsSubpageVersenyt: function(versenyId) {
        const numId = parseInt(versenyId);
        if (!numId) return;
        const cache = this.safeJsonParse('tatamiVersenyekCache', []);
        const v = cache.find(x => x.id === numId);
        this.mentAktualisVerseny(numId, v ? v.name : '', true);
        window.location.reload();
    },

    mutatVedjegyNyilatkozat: function(rootPrefix = '') {
        let modal = document.getElementById('tmTrademarkModal');
        if (modal) modal.remove();

        modal = document.createElement('div');
        modal.id = 'tmTrademarkModal';
        modal.style.cssText = 'position:fixed;inset:0;background:rgba(24,24,27,0.82);z-index:10005;display:flex;align-items:center;justify-content:center;padding:18px;overflow-y:auto;';
        modal.innerHTML = `
            <div style="background:#FFFFFF;width:100%;max-width:680px;border-radius:14px;padding:28px;box-shadow:0 24px 60px rgba(0,0,0,0.45);border:1.5px solid #18181B;color:#18181B;max-height:92vh;overflow-y:auto;">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:14px;padding-bottom:16px;border-bottom:1px solid #E4E0D7;margin-bottom:18px;">
                    <div style="display:flex;align-items:center;gap:14px;">
                        ${this.brandLogoSvg(52)}
                        <div>
                            <div style="font-size:0.75rem;font-weight:800;color:#52525B;letter-spacing:0.8px;text-transform:uppercase;">Szellemi Tulajdon &amp; Védjegyoltalmi Dokumentáció</div>
                            <h2 style="margin:2px 0 0 0;font-size:1.4rem;">TATAMI MASTER<sup style="font-size:0.6em;">&trade;</sup> Hivatalos Védjegy Adatlap</h2>
                        </div>
                    </div>
                    <button type="button" class="btn btn-outline" style="padding:6px 12px;" onclick="document.getElementById('tmTrademarkModal').remove()">
                        ${this.icon('x', 16)} Bezárás
                    </button>
                </div>

                <div style="background:#FAF8F5;border:1px solid #E4E0D7;border-radius:10px;padding:16px;margin-bottom:16px;font-size:0.88rem;line-height:1.55;">
                    <div style="font-weight:800;margin-bottom:6px;display:flex;align-items:center;gap:6px;">
                        ${this.icon('shield-check', 16)}
                        <span>1. Megjelölés- és Jelöléshasználat (&trade; / &copy;)</span>
                    </div>
                    <p style="margin:0;color:#3F3F46;">
                        A <strong>TATAMI MASTER&trade;</strong> név, a Kanku-Tatami Oktogon embléma és a szoftveres felület a szerzői jogról szóló <strong>1999. évi LXXVI. törvény (Szjt.)</strong> alapján szerzői jogi védelem (&copy;) alatt áll. A megjelölés a kereskedelmi és szakmai forgalomban használt egyedi márkanévként viseli a <strong>&trade; (Trademark)</strong> figyelmeztető jelzést.
                    </p>
                </div>

                <div style="display:grid;grid-template-columns:repeat(auto-fit, minmax(280px, 1fr));gap:14px;margin-bottom:16px;font-size:0.86rem;">
                    <div style="background:#FAF8F5;border:1px solid #E4E0D7;border-radius:10px;padding:14px;">
                        <strong style="display:block;margin-bottom:6px;">2. Ábrás elem (Logó) grafikai leírása:</strong>
                        <div style="color:#3F3F46;line-height:1.5;">
                            • <strong>Forma:</strong> Szabályos nyolcszögletű (oktogon) tatami-küzdőtér pajzs dupla belső szegélyvonallal.<br>
                            • <strong>Központi motívum:</strong> Kyokushin Kanku rombusz-csúcs a felső csúcsban nap-maggal, belsejében geometriai Torii-kaput és fekete övet (Obi) formázó <strong>„TM”</strong> monogrammal.<br>
                            • <strong>Színkódok:</strong> Obszidián fekete (<code>#18181B</code>) és Krémfehér (<code>#FAF8F5</code>).<br>
                            • <strong>Tipográfia:</strong> <code>Bahnschrift</code> geometriai betűtípus.
                        </div>
                    </div>
                    <div style="background:#FAF8F5;border:1px solid #E4E0D7;border-radius:10px;padding:14px;">
                        <strong style="display:block;margin-bottom:6px;">3. Nizzai Osztályozás (SZTNH bejelentéshez):</strong>
                        <div style="color:#3F3F46;line-height:1.5;">
                            • <strong>9. osztály:</strong> Szoftverek és webalkalmazások küzdősport- és karateversenyek lebonyolítására, bírói pontozásra, ágrajz-sorsolásra.<br>
                            • <strong>41. osztály:</strong> Sportversenyek, harcművészeti bajnokságok szervezése, lebonyolítása és élő eredményközlés.<br>
                            • <strong>42. osztály:</strong> Sportinformatikai szoftverfejlesztés és felhőalapú versenyrendszer-szolgáltatás (SaaS).
                        </div>
                    </div>
                </div>

                <div style="background:#FAF8F5;border:1px solid #E4E0D7;border-radius:10px;padding:14px;margin-bottom:14px;font-size:0.84rem;color:#3F3F46;line-height:1.5;">
                    <strong style="color:#18181B;display:block;margin-bottom:4px;">4. Szerzői Jogi Védelem (Copyright &copy; 2026):</strong>
                    A szoftver forráskódja, adatbázis-struktúrája, sorsolási algoritmusa, valamint a <strong>TATAMI MASTER&trade;</strong> vektoros grafikai embléma a szerzői jogról szóló <strong>1999. évi LXXVI. törvény (Szjt.)</strong> alapján a létrejöttével automatikusan szerzői jogi védelem alatt áll. Engedély nélküli másolása, módosítása vagy jogosulatlan felhasználása tilos.
                </div>

                <div style="background:#FAF8F5;border:1px solid #E4E0D7;border-radius:10px;padding:14px;margin-bottom:18px;font-size:0.84rem;color:#3F3F46;line-height:1.55;">
                    <strong style="color:#18181B;display:block;margin-bottom:4px;">5. Projekt Alkotói és Üzemeltetési Háttér:</strong>
                    &bull; <strong>Üzemeltető:</strong> Vácrátóti Harcművészeti Sportegyesület<br>
                    &bull; <strong>Főprojekt tervező és rendszerfejlesztő:</strong> <a href="https://www.instagram.com/kolomarki/" target="_blank" rel="noopener noreferrer" style="color:#18181B;font-weight:700;text-decoration:underline;">Kolonics Márk</a><br>
                    &bull; <strong>Design és arculati megvalósítás:</strong> <a href="https://www.instagram.com/kovacspeti.enpera/" target="_blank" rel="noopener noreferrer" style="color:#18181B;font-weight:700;text-decoration:underline;">Kovács Péter</a><br>
                    &bull; <strong>Szerverüzemeltetés és infrastruktúra:</strong> <a href="https://szerverem.hu/" target="_blank" rel="noopener noreferrer" style="color:#990000;font-weight:700;text-decoration:none;">szerverem.hu</a>
                </div>

                <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
                    <a href="${rootPrefix}logo.svg" download="TATAMI_MASTER_Official_Logo.svg" class="btn btn-outline-blue" style="text-decoration:none;">
                        ${this.icon('image', 15)}
                        <span>Vektoros Logó Letöltése Védjegybejelentéshez (SVG)</span>
                    </a>
                    <button type="button" class="btn btn-outline-green" onclick="window.print()">
                        ${this.icon('print', 15)}
                        <span>Adatlap Nyomtatása</span>
                    </button>
                </div>
            </div>
        `;
        document.body.appendChild(modal);
    },

    safeJsonParse: function(kulcs, alapErtek) {
        try {
            const nyers = localStorage.getItem(kulcs);
            return nyers ? JSON.parse(nyers) : alapErtek;
        } catch (e) {
            localStorage.removeItem(kulcs);
            return alapErtek;
        }
    },

    toast: function(uzenet, tipus = 'siker') {
        let cont = document.getElementById('tmToastContainer');
        if (!cont) {
            cont = document.createElement('div');
            cont.id = 'tmToastContainer';
            document.body.appendChild(cont);
        }
        const lower = String(uzenet).toLowerCase();
        if (lower.includes('hiba') || lower.includes('nem ') || lower.includes('sikaku') || lower.includes('lezárva') || lower.includes('lezárult')) tipus = 'hiba';
        else if (lower.includes('figyelem') || lower.includes('kérlek') || lower.includes('válassz') || lower.includes('add meg')) tipus = 'figyelem';

        const iconName = tipus === 'hiba' ? 'x' : (tipus === 'figyelem' ? 'alert' : 'check');
        const item = document.createElement('div');
        item.className = 'tm-toast ' + tipus;
        item.innerHTML = `<span style="display:flex;align-items:center;gap:10px;">${this.icon(iconName, 17)}<span>${this.escapeHtml(uzenet)}</span></span><button onclick="this.parentElement.remove()" style="background:none;border:none;cursor:pointer;color:inherit;opacity:0.7;display:flex;align-items:center;padding:2px;">${this.icon('x', 15)}</button>`;
        cont.appendChild(item);

        setTimeout(() => { if (item.parentElement) item.remove(); }, 4200);
    },

    mutatRendszerUzenet: function(uzenet, tipus = 'hiba') {
        this.toast(uzenet, tipus);
    },

    on: function(esemenyNev, fv) {
        if (!this.hooks[esemenyNev]) this.hooks[esemenyNev] = [];
        this.hooks[esemenyNev].push(fv);
    },

    trigger: async function(esemenyNev, adat) {
        if (this.hooks[esemenyNev]) {
            for (let fv of this.hooks[esemenyNev]) {
                try { await fv(adat); } catch (e) { console.error(e); }
            }
        }
    },

    hashClientPassword: function(plain) {
        const str = String(plain || '');
        let h1 = 0xdeadbeef ^ str.length;
        let h2 = 0x41c6ce57 ^ str.length;
        for (let i = 0; i < str.length; i++) {
            const ch = str.charCodeAt(i);
            h1 = Math.imul(h1 ^ ch, 2654435761);
            h2 = Math.imul(h2 ^ ch, 1597334677);
        }
        h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
        h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
        return 'CH1_' + (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
    },

    lekerAuthToken: function() {
        const u = this.lekerBejelentkezes();
        return (u && u.token) ? String(u.token) : '';
    },

    epitsAuthHeaders: function(extra = {}) {
        const headers = Object.assign({}, extra || {});
        const token = this.lekerAuthToken();
        if (token) {
            headers['Authorization'] = 'Bearer ' + token;
            headers['X-Tatami-Token'] = token;
            try {
                headers['X-Tatami-Tournament-Id'] = String(this.lekerAktualisVersenyId() || 1);
            } catch (e) {}
        }
        return headers;
    },

    apiGet: async function(vegpont, opciok = null) {
        try {
            const token = this.lekerAuthToken();
            const flightKey = (token ? '1:' : '0:') + vegpont;
            let rawPromise = this._apiGetInFlight[flightKey];
            if (!rawPromise) {
                rawPromise = (async () => {
                    const res = token
                        ? await fetch(this.API_URL + '/' + vegpont, { headers: this.epitsAuthHeaders() })
                        : await fetch(this.API_URL + '/' + vegpont);
                    if (!res.ok) {
                        return { ok: false, status: res.status, text: '' };
                    }
                    const text = await res.text();
                    return { ok: true, status: res.status, text };
                })().finally(() => {
                    delete this._apiGetInFlight[flightKey];
                });
                this._apiGetInFlight[flightKey] = rawPromise;
            }
            const raw = await rawPromise;
            if (!raw.ok) {
                console.warn(`API GET hiba (${vegpont}): HTTP ${raw.status}`);
                return [];
            }
            const adatok = raw.text ? JSON.parse(raw.text) : [];
            if (!Array.isArray(adatok)) return adatok;

            const alapVegpont = vegpont.split('/')[0];

            if (alapVegpont === 'Tournaments') {
                for (let v of adatok) {
                    if (v && v.id !== undefined) {
                        const vb = this.lekerVersenyBeallitas(v.id);
                        if (!v.registrationDeadline && vb.registrationDeadline) {
                            v.registrationDeadline = vb.registrationDeadline;
                        }
                        v.ageRule = vb.ageRule || v.ageRule || 'JAPAN';
                    }
                }
                try {
                    localStorage.setItem('tatamiVersenyekCache', JSON.stringify(adatok));
                } catch (e) {}

                if (adatok.length > 0) {
                    const map = this.lekerVersenyAdatMap();
                    const legkisebbId = Math.min(...adatok.map(v => v.id));
                    if (!map.alapVersenyId || !adatok.some(v => v.id === map.alapVersenyId)) {
                        map.alapVersenyId = legkisebbId;
                        this.mentVersenyAdatMap(map);
                    }

                    const autoVerseny = this.keresLegaktualisabbVerseny(adatok) || adatok[0];
                    const isAuto = this.isAutomatikusVersenyMod();

                    if (isAuto) {
                        this.mentAktualisVerseny(autoVerseny.id, autoVerseny.name, false);
                    } else {
                        const aktId = this.lekerAktualisVersenyId();
                        const aktVerseny = adatok.find(v => v.id === aktId);
                        if (!aktVerseny) {
                            this.valasztdAutoAktualisVersenyt(adatok);
                        } else if (aktVerseny.name) {
                            localStorage.setItem('aktualisVersenyNev', aktVerseny.name);
                        }
                    }
                }
                return adatok;
            }

            if (alapVegpont === 'Competitors') {
                const extraMap = this.lekerVersenyzoExtraMap();
                for (let elem of adatok) {
                    if (elem && elem.id !== undefined) {
                        const ex = extraMap[String(elem.id)];
                        if (ex) {
                            if (ex.birthDate && !elem.birthDate) elem.birthDate = ex.birthDate;
                            if (ex.gender && !elem.gender) elem.gender = ex.gender;
                        }
                    }
                }
            }

            if (opciok && opciok.mindenVerseny === true) {
                return adatok;
            }

            const aktVersenyId = (opciok && opciok.versenyId)
                ? parseInt(opciok.versenyId)
                : this.lekerAktualisVersenyId();

            const map = this.lekerVersenyAdatMap();
            const alapId = map.alapVersenyId || 1;

            if (alapVegpont === 'Competitors' || alapVegpont === 'Categories' || alapVegpont === 'Tatamis') {
                let valtozott = false;
                if (!map[alapVegpont]) map[alapVegpont] = {};
                for (let elem of adatok) {
                    if (elem && elem.id !== undefined && map[alapVegpont][String(elem.id)] === undefined) {
                        map[alapVegpont][String(elem.id)] = alapId;
                        valtozott = true;
                    }
                }
                if (valtozott) {
                    const user = this.lekerBejelentkezes();
                    const role = (user && user.role) ? String(user.role).toUpperCase() : '';
                    if (role === 'ADMIN' || role === 'JUDGE' || role === 'BIRO') {
                        this.mentVersenyAdatMap(map);
                    } else {
                        try { localStorage.setItem('tatamiVersenyAdatMap', JSON.stringify(map)); } catch (e) {}
                    }
                }

                return adatok.filter(elem => {
                    const elemVersenyId = parseInt(map[alapVegpont][String(elem.id)]) || alapId;
                    return elemVersenyId === aktVersenyId;
                });
            }

            if (alapVegpont === 'Registrations') {
                return adatok.filter(reg => {
                    if (map.Registrations && map.Registrations[String(reg.id)] !== undefined) {
                        return parseInt(map.Registrations[String(reg.id)]) === aktVersenyId;
                    }
                    const compVersenyId = this.lekerEntitasVersenyId('Competitors', reg.competitorId, alapId);
                    const catVersenyId = this.lekerEntitasVersenyId('Categories', reg.categoryId, alapId);
                    return compVersenyId === aktVersenyId && catVersenyId === aktVersenyId;
                });
            }

            if (alapVegpont === 'Matches') {
                return adatok.filter(meccs => {
                    if (map.Matches && map.Matches[String(meccs.id)] !== undefined) {
                        return parseInt(map.Matches[String(meccs.id)]) === aktVersenyId;
                    }
                    const catVersenyId = this.lekerEntitasVersenyId('Categories', meccs.categoryId, alapId);
                    const tatVersenyId = this.lekerEntitasVersenyId('Tatamis', meccs.tatamiId, alapId);
                    return catVersenyId === aktVersenyId || tatVersenyId === aktVersenyId;
                });
            }

            return adatok;
        } catch (err) {
            console.error(`Hálózati hiba (${vegpont}):`, err);
            return [];
        }
    },

    apiSend: async function(vegpont, method, adat, opciok = null) {
        try {
            const alapVegpont = vegpont.split('/')[0];
            let kuldendoAdat = adat ? Object.assign({}, adat) : null;
            let mentendoCompExtra = null;
            let mentendoVersenyBeallitas = null;

            if (kuldendoAdat && alapVegpont === 'Competitors' && (method === 'POST' || method === 'PUT')) {
                const norm = this.normalizalSzulDatum(kuldendoAdat.birthDate || kuldendoAdat.birthYear, kuldendoAdat.birthYear);
                if (norm.birthYear) {
                    kuldendoAdat.birthYear = norm.birthYear;
                }
                if (norm.hasFullDate || kuldendoAdat.birthDate !== undefined || kuldendoAdat.gender !== undefined) {
                    mentendoCompExtra = {};
                    if (norm.hasFullDate) mentendoCompExtra.birthDate = norm.birthDate;
                    else if (kuldendoAdat.birthDate === '') mentendoCompExtra.birthDate = '';
                    if (kuldendoAdat.gender !== undefined) mentendoCompExtra.gender = String(kuldendoAdat.gender || '');
                }
            }

            if (kuldendoAdat && alapVegpont === 'Tournaments' && (method === 'POST' || method === 'PUT')) {
                if (kuldendoAdat.registrationDeadline !== undefined || kuldendoAdat.ageRule !== undefined) {
                    mentendoVersenyBeallitas = {};
                    if (kuldendoAdat.registrationDeadline !== undefined) {
                        mentendoVersenyBeallitas.registrationDeadline = String(kuldendoAdat.registrationDeadline || '');
                        mentendoVersenyBeallitas.manualUnlockedAfterDeadline = false;
                    }
                    if (kuldendoAdat.ageRule !== undefined) {
                        mentendoVersenyBeallitas.ageRule = (kuldendoAdat.ageRule === 'EUROPEAN') ? 'EUROPEAN' : 'JAPAN';
                    }
                }
            }

            const tisztaAdat = kuldendoAdat ? this.sanitizePayload(kuldendoAdat) : null;
            const res = await fetch(this.API_URL + '/' + vegpont, {
                method: method,
                headers: this.epitsAuthHeaders({ 'Content-Type': 'application/json' }),
                body: tisztaAdat ? JSON.stringify(tisztaAdat) : null
            });

            if (method === 'DELETE' && ['Competitors', 'Categories', 'Tatamis', 'Registrations', 'Matches'].includes(alapVegpont) && (res.ok || res.status === 404)) {
                const reszek = vegpont.split('/');
                const toroltId = parseInt(reszek[1]);
                if (!isNaN(toroltId)) {
                    const map = this.lekerVersenyAdatMap();
                    if (map[alapVegpont] && map[alapVegpont][String(toroltId)] !== undefined) {
                        delete map[alapVegpont][String(toroltId)];
                        this.mentVersenyAdatMap(map);
                    }
                }
            }

            if (!res.ok) {
                if (res.status === 401) {
                    this.toast('A biztonsági munkamenet lejárt vagy újra be kell jelentkezni!', 'hiba');
                    const utvonal = (window.location && window.location.pathname ? window.location.pathname : '').toLowerCase();
                    if (utvonal.includes('admin.html') || utvonal.includes('biroi_panel.html')) {
                        try { localStorage.removeItem('tatamiUser'); } catch (e) {}
                        window.location.href = '../index.html?login=1';
                    }
                } else if (res.status === 403) {
                    this.toast('Nincs jogosultság ehhez a művelethez!', 'hiba');
                } else if (!(method === 'DELETE' && res.status === 404 && opciok && opciok.csendes404)) {
                    this.toast(`Szerver hiba (${method} ${vegpont}): HTTP ${res.status}`, 'hiba');
                }
                return res;
            }

            if (vegpont === 'Tournaments/reset-seed' || vegpont === 'Tournaments/reset-empty') {
                localStorage.removeItem('tatamiVersenyAdatMap');
                localStorage.removeItem('kataEredmenyek');
                localStorage.removeItem('kataDontoMeccsIdk');
                localStorage.removeItem('kumiteReszletek');
                localStorage.removeItem('tatamiDijatadoAllapot');
                localStorage.removeItem('tatamiVersenyBeallitasok');
                localStorage.removeItem('tatamiVersenyzoExtraAdatok');
                if (vegpont === 'Tournaments/reset-empty') {
                    localStorage.removeItem('versenyMellekletek');
                    localStorage.removeItem('tatamiOklevelSablonok');
                    localStorage.removeItem('tatamiVersenyekCache');
                    localStorage.removeItem('aktualisVersenyId');
                    localStorage.removeItem('aktualisVersenyNev');
                }
                Object.keys(localStorage).forEach(k => {
                    if (k.startsWith('tatamiNevezesLezarva_') || k.startsWith('tatamiAdatok') || k.startsWith('tatamiKovetettVersenyzok_')) {
                        localStorage.removeItem(k);
                    }
                });
                if (vegpont === 'Tournaments/reset-seed') {
                    this.mentAktualisVerseny(1, 'Shobu HSE Országos Bajnokság 2026');
                }
                return res;
            }

            if (method === 'POST' && ['Competitors', 'Categories', 'Tatamis', 'Registrations', 'Matches'].includes(alapVegpont)) {
                try {
                    const klon = res.clone();
                    const letrejott = await klon.json();
                    if (letrejott && letrejott.id !== undefined) {
                        const celVersenyId = (opciok && opciok.versenyId)
                            ? parseInt(opciok.versenyId)
                            : this.lekerAktualisVersenyId();
                        this.hozzarendelEntitasVersenyhez(alapVegpont, letrejott.id, celVersenyId);
                        if (alapVegpont === 'Competitors' && mentendoCompExtra) {
                            this.mentVersenyzoExtra(letrejott.id, mentendoCompExtra);
                        }
                    }
                } catch (e) {}
            } else if (method === 'PUT' && alapVegpont === 'Competitors' && mentendoCompExtra) {
                const celId = parseInt(vegpont.split('/')[1], 10) || (kuldendoAdat && kuldendoAdat.id);
                if (celId) this.mentVersenyzoExtra(celId, mentendoCompExtra);
            }

            if ((method === 'POST' || method === 'PUT') && alapVegpont === 'Tournaments' && mentendoVersenyBeallitas) {
                try {
                    let celVersId = parseInt(vegpont.split('/')[1], 10) || (kuldendoAdat && kuldendoAdat.id) || 0;
                    if (!celVersId && method === 'POST') {
                        const klon = res.clone();
                        const letrejottV = await klon.json();
                        if (letrejottV && letrejottV.id) celVersId = letrejottV.id;
                    }
                    if (celVersId) {
                        this.mentVersenyBeallitas(celVersId, mentendoVersenyBeallitas);
                    }
                } catch (e) {}
            }

            return res;
        } catch (err) {
            this.toast(`Hálózati hiba! Ellenőrizd, hogy fut-e a C# szerver.`, 'hiba');
            return { ok: false, status: 0, json: async () => ({}) };
        }
    },

    mentBejelentkezes: function(userObj) {
        localStorage.setItem('tatamiUser', JSON.stringify(userObj));
    },

    lekerBejelentkezes: function() {
        return this.safeJsonParse('tatamiUser', null);
    },

    kijelentkezes: function() {
        localStorage.removeItem('tatamiUser');
        const isViews = window.location.pathname.toLowerCase().includes('/views/');
        window.location.href = isViews ? 'audience.html' : 'views/audience.html';
    },

    ellenorizJogosultsag: function() {
        const utvonal = window.location.pathname.toLowerCase();
        const user = this.lekerBejelentkezes();
        const role = (user && user.role) ? String(user.role).toUpperCase() : '';

        if (utvonal.includes('admin.html') || utvonal.includes('kategoriak.html') || utvonal.includes('kiemeles.html')) {
            if (!user || role !== 'ADMIN') {
                window.location.href = '../index.html?login=1';
            }
        } else if (utvonal.includes('biroi_panel.html') || utvonal.includes('nevezes.html')) {
            if (!user || (role !== 'ADMIN' && role !== 'JUDGE' && role !== 'BIRO')) {
                window.location.href = '../index.html?login=1';
            }
        }
    },

    mentVersenyMelleklet: function(versenyNev, plakatBase64, kiirasBase64, kiirasFajlNev) {
        let tarolo = this.safeJsonParse('versenyMellekletek', {});
        tarolo[versenyNev] = {
            plakat: plakatBase64 || null,
            kiiras: kiirasBase64 || null,
            kiirasNev: kiirasFajlNev || 'Versenykiiras.pdf'
        };
        try {
            localStorage.setItem('versenyMellekletek', JSON.stringify(tarolo));
        } catch (e) {
            this.toast("A csatolt fájl mérete túl nagy a böngésző tárolójához!", "figyelem");
        }
        const delta = {};
        delta[versenyNev] = tarolo[versenyNev];
        this.kuldesLiveMegosztottAllapot('versenyMellekletek', delta, true);
    },

    lekerVersenyMellekletek: function() {
        return this.safeJsonParse('versenyMellekletek', {});
    },

    szamolKataErtekeles: function(pontokTomb) {
        const ervenyes = [];
        const hibasIdxek = [];
        (pontokTomb || []).forEach((p, idx) => {
            const raw = parseFloat(String(p === null || p === undefined ? '' : p).replace(',', '.'));
            if (isNaN(raw)) return;
            if (raw < 5.0 || raw > 9.0) {
                hibasIdxek.push(idx);
                return;
            }
            ervenyes.push({
                ertek: Math.round(raw * 10) / 10,
                idx: idx
            });
        });

        if (ervenyes.length < 5 || hibasIdxek.length > 0) {
            let reszOsszeg = ervenyes.reduce((sum, x) => sum + x.ertek, 0);
            return {
                kesz: false, osszeg: Math.round(reszOsszeg * 10) / 10,
                minErtek: 0, maxErtek: 0, vezetoBiro: ervenyes[0]?.ertek || 0,
                minIdx: -1, maxIdx: -1, pontok: pontokTomb, hibasIdxek: hibasIdxek
            };
        }

        let minObj = ervenyes[0];
        for (let x of ervenyes) { if (x.ertek < minObj.ertek) minObj = x; }

        let maxObj = null;
        for (let x of ervenyes) {
            if (x.idx !== minObj.idx && (!maxObj || x.ertek >= maxObj.ertek)) maxObj = x;
        }

        let kozepOsszeg = 0;
        for (let x of ervenyes) {
            if (x.idx !== minObj.idx && x.idx !== maxObj.idx) kozepOsszeg += x.ertek;
        }

        return {
            kesz: true,
            osszeg: Math.round(kozepOsszeg * 10) / 10,
            minErtek: minObj.ertek, maxErtek: maxObj.ertek,
            vezetoBiro: ervenyes[0].ertek,
            minIdx: minObj.idx, maxIdx: maxObj.idx,
            pontok: ervenyes.map(x => x.ertek),
            hibasIdxek: []
        };
    },

    kataSorrendHasonlito: function(a, b) {
        if (b.osszeg !== a.osszeg) return b.osszeg - a.osszeg;
        if (b.minErtek !== a.minErtek) return b.minErtek - a.minErtek;
        if (b.maxErtek !== a.maxErtek) return b.maxErtek - a.maxErtek;
        if (b.vezetoBiro !== a.vezetoBiro) return b.vezetoBiro - a.vezetoBiro;
        return 0;
    },

    // Övfokozat szövegből (pl. "4. kyu", "1. dan") numerikus kyu-szám (Dan = 0)
    parseKyuSzam: function(beltStr) {
        if (!beltStr) return 10;
        const s = String(beltStr).toLowerCase().trim();
        if (s.includes('dan')) return 0;
        const szam = parseInt(s.replace(/[^0-9]/g, ''), 10);
        return isNaN(szam) ? 10 : szam;
    },

    // Közös 5 bírás Kata ranglista és döntős táblázat HTML (Admin 6. menü és Nézői nézet számára)
    epitsKataRanglistaHtml: function(katMeccsek, versenyzok, kataTarolo = null) {
        const tarolo = kataTarolo || this.lekerKataEredmenyek();
        const selejtezo = katMeccsek
            .filter(m => !this.isKataDontoMeccs(m.id))
            .sort((a, b) => (a.matchOrder - b.matchOrder) || (a.id - b.id));
        const donto = katMeccsek
            .filter(m => this.isKataDontoMeccs(m.id))
            .sort((a, b) => (a.matchOrder - b.matchOrder) || (a.id - b.id));

        const selejtezoHelyMap = {};
        selejtezo
            .map(m => ({ competitorId: m.competitor1Id, ...(tarolo[m.id] || { kesz: false, osszeg: 0, minErtek: 0, maxErtek: 0, vezetoBiro: 0 }) }))
            .filter(x => x.kesz)
            .sort(this.kataSorrendHasonlito)
            .forEach((x, idx) => {
                if (x.competitorId) selejtezoHelyMap[x.competitorId] = idx + 1;
            });

        const epitsTabla = (meccsTomb, cim, ikonNev, isSelejtezoTabla) => {
            const lista = meccsTomb.map(m => {
                const v = versenyzok.find(x => x.id === m.competitor1Id);
                const er = tarolo[m.id] || {
                    kesz: false, osszeg: 0, minErtek: 0, maxErtek: 0, vezetoBiro: 0,
                    pontok: ['-', '-', '-', '-', '-'], minIdx: -1, maxIdx: -1
                };
                return { meccs: m, versenyzo: v, ...er };
            });

            const lepontozottak = lista.filter(x => x.kesz).sort(this.kataSorrendHasonlito);
            const varakozok = lista.filter(x => !x.kesz);
            const teljesSorrend = lepontozottak.concat(varakozok);

            let tHtml = `<h3 style="margin-top: 22px; margin-bottom: 10px; color: #18181B; display:flex; align-items:center; gap:8px;">${this.icon(ikonNev, 18)}<span>${cim}</span></h3>`;
            tHtml += '<div style="overflow-x: auto;"><table class="data-table">';
            tHtml += '<tr><th>Helyezés</th><th>Versenyző / Csapat</th><th>B1 (Vezető)</th><th>B2</th><th>B3</th><th>B4</th><th>B5</th><th>Min (Kieső)</th><th>Max (Kieső)</th><th>ÖSSZPONTSZÁM</th><th>Státusz</th></tr>';

            for (let i = 0; i < teljesSorrend.length; i++) {
                const item = teljesSorrend[i];
                const vNev = item.versenyzo
                    ? `<strong>${this.escapeHtml(item.versenyzo.name)}</strong> <small style="color:#52525B;">(${this.escapeHtml(item.versenyzo.club || '')}${item.versenyzo.belt ? ' - ' + this.escapeHtml(item.versenyzo.belt) : ''})</small>`
                    : '-';

                let ujrakatazas = false;
                if (item.kesz) {
                    if (i > 0 && teljesSorrend[i - 1].kesz && this.kataSorrendHasonlito(item, teljesSorrend[i - 1]) === 0) ujrakatazas = true;
                    if (i < teljesSorrend.length - 1 && teljesSorrend[i + 1].kesz && this.kataSorrendHasonlito(item, teljesSorrend[i + 1]) === 0) ujrakatazas = true;
                }

                const top6Jeloles = (isSelejtezoTabla && item.kesz && i < 6);
                const eremJel = (!isSelejtezoTabla && item.kesz && i < 3)
                    ? `${this.icon('medal', 15)} ${i + 1}.`
                    : (item.kesz ? (i + 1) + '.' : '-');
                const sorStilus = (top6Jeloles || (!isSelejtezoTabla && item.kesz && i < 3)) ? 'background-color: #FAF8F5;' : '';

                tHtml += `<tr style="${sorStilus}">`;
                tHtml += `<td><strong>${eremJel}</strong></td>`;
                const selHely = (!isSelejtezoTabla && item.versenyzo && selejtezoHelyMap[item.versenyzo.id])
                    ? ` <small style="color:#52525B;font-weight:700;">(Selejtező: ${selejtezoHelyMap[item.versenyzo.id]}. hely)</small>`
                    : '';
                tHtml += `<td>${vNev}${selHely}${top6Jeloles ? ' <span style="background:#18181B;color:#FAF8F5;padding:2px 7px;border-radius:4px;font-size:0.72rem;font-weight:700;">TOP 6 DÖNTŐS</span>' : ''}</td>`;

                for (let b = 0; b < 5; b++) {
                    const p = (item.pontok && item.pontok[b] !== undefined && item.pontok[b] !== null) ? item.pontok[b] : '-';
                    const st = (b === item.minIdx || b === item.maxIdx) ? 'text-decoration: line-through; color: #A1A1AA;' : 'font-weight: 700; color: #18181B;';
                    tHtml += `<td style="${st}">${this.escapeHtml(String(p))}</td>`;
                }

                tHtml += `<td style="color: #71717A;">${item.kesz ? Number(item.minErtek).toFixed(1) : '-'}</td>`;
                tHtml += `<td style="color: #71717A;">${item.kesz ? Number(item.maxErtek).toFixed(1) : '-'}</td>`;
                tHtml += `<td style="font-size: 1.2rem; font-weight: 800; color: #18181B;">${item.kesz ? Number(item.osszeg).toFixed(1) : '-'}</td>`;
                tHtml += `<td>${ujrakatazas
                    ? `<span style="background:#990000;color:white;padding:3px 8px;border-radius:4px;font-weight:700;display:inline-flex;align-items:center;gap:4px;">${this.icon('alert', 13)} ÚJRAKATÁZÁS!</span>`
                    : (item.kesz
                        ? `<span style="color:#18181B;font-weight:700;display:inline-flex;align-items:center;gap:4px;">${this.icon('check', 14)} Értékelve</span>`
                        : `<span style="color:#52525B;display:inline-flex;align-items:center;gap:4px;">${this.icon('clock', 13)} Rajtszám: #${Number(item.meccs.matchOrder) || 0}</span>`)}</td>`;
                tHtml += '</tr>';
            }
            tHtml += '</table></div>';
            return tHtml;
        };

        let html = `<p style="font-size: 0.84rem; color: #52525B; margin-top: 10px; display:flex; align-items:center; gap:6px;">${this.icon('info', 14)} <em>5 bíró (min &amp; max kiesik, középső 3 összege). Top 6 döntő: 0 pontról, <strong>fordított rajtsorrendben (6. &rarr; 1.)</strong>!</em></p>`;
        if (donto.length > 0) {
            html += epitsTabla(donto, '2. Kör: TOP 6 DÖNTŐ (Éremcsata - 0 pontról)', 'trophy', false);
        }
        if (selejtezo.length > 0) {
            html += epitsTabla(selejtezo, '1. Kör: Selejtező Ranglista', 'clipboard', true);
        }
        return html;
    },

    mentKataEredmeny: function(matchId, competitorId, ertekeles) {
        let tarolo = this.safeJsonParse('kataEredmenyek', {});
        const rekord = { matchId: matchId, competitorId: competitorId, ...ertekeles };
        tarolo[matchId] = rekord;
        localStorage.setItem('kataEredmenyek', JSON.stringify(tarolo));
        const delta = {};
        delta[String(matchId)] = rekord;
        this.kuldesLiveMegosztottAllapot('kataEredmenyek', delta, true);
    },

    lekerKataEredmenyek: function() { return this.safeJsonParse('kataEredmenyek', {}); },

    megjelolKataDontoMeccsek: function(matchIdTomb) {
        let eddigiek = this.safeJsonParse('kataDontoMeccsIdk', []);
        for (let id of matchIdTomb) { if (!eddigiek.includes(id)) eddigiek.push(id); }
        localStorage.setItem('kataDontoMeccsIdk', JSON.stringify(eddigiek));
        this.kuldesLiveMegosztottAllapot('kataDontoMeccsIdk', eddigiek, false);
    },

    isKataDontoMeccs: function(matchId) {
        return this.safeJsonParse('kataDontoMeccsIdk', []).includes(matchId);
    },

    mentKumiteReszletek: function(matchId, adatok) {
        let tarolo = this.safeJsonParse('kumiteReszletek', {});
        tarolo[matchId] = adatok;
        localStorage.setItem('kumiteReszletek', JSON.stringify(tarolo));
        const delta = {};
        delta[String(matchId)] = adatok;
        this.kuldesLiveMegosztottAllapot('kumiteReszletek', delta, true);
    },

    lekerKumiteReszletek: function() { return this.safeJsonParse('kumiteReszletek', {}); },

    // =========================================================
    // SABLON ALAPÚ OKLEVÉL TERVEZŐ ÉS NYOMTATÓ (VERSENYENKÉNT)
    // =========================================================
    alapOklevelSablon: function(versenyObj = null) {
        const datum = (versenyObj && versenyObj.date)
            ? new Date(versenyObj.date).toLocaleDateString('hu-HU')
            : new Date().toLocaleDateString('hu-HU');
        const vNev = (versenyObj && versenyObj.name) ? versenyObj.name : '';
        return {
            orientacio: 'landscape',
            stilus: 'klasszikus',
            cim: 'OKLEVÉL',
            alCim: vNev,
            bevezeto: 'Elért kiemelkedő eredményéért elismerésben részesül',
            mutasKeretEsLogo: true,
            hatterKep: null,
            szovegFuggolegesEltolas: 18,
            balAlairas: 'Főbíró',
            jobbAlairas: 'Versenyigazgató',
            datumSzoveg: datum,
            cimSzin: '#18181B',
            szovegSzin: '#27272A',
            nevSzin: '#18181B',
            kiemelesSzin: '#990000',
            hatterSzin: '#FAF8F5',
            szovegArnyek: false,
            szovegDobozHatter: 'nincs',
            szovegMeretSzorzo: 100
        };
    },

    lekerOklevelSablonok: function() {
        return this.safeJsonParse('tatamiOklevelSablonok', {});
    },

    lekerOklevelSablon: function(versenyId = null, versenyObj = null) {
        const vId = String(versenyId || this.lekerAktualisVersenyId());
        const cache = this.safeJsonParse('tatamiVersenyekCache', []);
        const vAdat = versenyObj || cache.find(v => String(v.id) === vId) || null;
        const alap = this.alapOklevelSablon(vAdat);
        const tarolo = this.lekerOklevelSablonok();
        const mentett = tarolo[vId];
        if (!mentett || typeof mentett !== 'object') return alap;
        const osszefuzott = Object.assign({}, alap, mentett);
        // Régi v1 mentett sablonoknál az üres alCim automatikusan a versenynévre esett vissza
        if (!Object.prototype.hasOwnProperty.call(mentett, 'cimSzin') && mentett.alCim === '' && alap.alCim) {
            osszefuzott.alCim = alap.alCim;
        }
        return osszefuzott;
    },

    mentOklevelSablon: function(versenyId, sablon) {
        const vId = String(versenyId || this.lekerAktualisVersenyId());
        const tarolo = this.lekerOklevelSablonok();
        tarolo[vId] = Object.assign({}, this.alapOklevelSablon(), sablon || {});
        try {
            localStorage.setItem('tatamiOklevelSablonok', JSON.stringify(tarolo));
        } catch (e) {
            this.toast('A sablon mérete túl nagy a helyi tárolóhoz! Próbálj kisebb felbontású háttérképet.', 'hiba');
            return false;
        }
        const delta = {};
        delta[vId] = tarolo[vId];
        this.kuldesLiveMegosztottAllapot('oklevelSablonok', delta, true);
        return true;
    },

    optimalizalSablonKep: function(file) {
        return new Promise((resolve) => {
            if (!file) return resolve(null);
            const reader = new FileReader();
            reader.onerror = () => resolve(null);
            reader.onload = () => {
                const rawUrl = reader.result;
                if (typeof Image === 'undefined' || typeof document === 'undefined') {
                    return resolve(rawUrl);
                }
                const img = new Image();
                img.onerror = () => resolve(rawUrl);
                img.onload = () => {
                    try {
                        const maxDim = 1600;
                        let w = img.naturalWidth || img.width;
                        let h = img.naturalHeight || img.height;
                        if (w > maxDim || h > maxDim) {
                            const scale = Math.min(maxDim / w, maxDim / h);
                            w = Math.round(w * scale);
                            h = Math.round(h * scale);
                        }
                        const canvas = document.createElement('canvas');
                        canvas.width = w;
                        canvas.height = h;
                        const ctx = canvas.getContext('2d');
                        if (!ctx) return resolve(rawUrl);
                        ctx.drawImage(img, 0, 0, w, h);
                        const tomoritett = canvas.toDataURL('image/jpeg', 0.86);
                        resolve((tomoritett && tomoritett.length < rawUrl.length) ? tomoritett : rawUrl);
                    } catch (e) {
                        resolve(rawUrl);
                    }
                };
                img.src = rawUrl;
            };
            reader.readAsDataURL(file);
        });
    },

    epitsEgyOklevelOldalHtml: function(tetel, sablon, versenyObj = null, isElonezet = false) {
        const s = Object.assign({}, this.alapOklevelSablon(versenyObj), sablon || {});
        const cache = this.safeJsonParse('tatamiVersenyekCache', []);
        const vAdat = versenyObj || cache.find(v => v.id === this.lekerAktualisVersenyId()) || { name: this.lekerAktualisVersenyNev() };

        const sanitizeHex = (c, fb) => /^#[0-9a-fA-F]{3,8}$/.test(String(c || '').trim()) ? String(c).trim() : fb;
        const cimSzin = sanitizeHex(s.cimSzin, '#18181B');
        const szovegSzin = sanitizeHex(s.szovegSzin, '#27272A');
        const nevSzin = sanitizeHex(s.nevSzin, '#18181B');
        const kiemelesSzin = sanitizeHex(s.kiemelesSzin, '#990000');
        const hatterSzin = sanitizeHex(s.hatterSzin, '#FAF8F5');

        const sk = Math.max(70, Math.min(135, parseInt(s.szovegMeretSzorzo, 10) || 100)) / 100;
        const szovegMeret = (alapRem) => (alapRem * sk).toFixed(2) + 'rem';
        const arnyekCss = s.szovegArnyek ? 'text-shadow:0 2px 8px rgba(0,0,0,0.9), 0 1px 3px rgba(0,0,0,0.95);' : '';

        let dobozCss = '';
        if (s.szovegDobozHatter === 'vilagos') {
            dobozCss = `background:rgba(255,255,255,0.86);border-radius:12px;padding:${isElonezet ? '10px 14px' : '20px 30px'};box-shadow:0 4px 18px rgba(0,0,0,0.14);width:100%;box-sizing:border-box;`;
        } else if (s.szovegDobozHatter === 'sotet') {
            dobozCss = `background:rgba(15,15,18,0.80);border-radius:12px;padding:${isElonezet ? '10px 14px' : '20px 30px'};box-shadow:0 4px 22px rgba(0,0,0,0.5);border:1px solid rgba(255,255,255,0.18);width:100%;box-sizing:border-box;`;
        }

        const nev = this.escapeHtml(tetel?.nev || 'Versenyző Neve');
        const klub = this.escapeHtml(tetel?.klub || 'Klub / Egyesület');
        const kat = this.escapeHtml(tetel?.kategoria || 'Kategória');
        const helyNum = parseInt(tetel?.helyezes, 10) || 1;
        const nyersAlCim = (s.alCim !== undefined && s.alCim !== null) ? String(s.alCim) : ((vAdat && vAdat.name) || '');
        const versenyNev = this.escapeHtml(nyersAlCim);
        const nyersCim = (s.cim !== undefined && s.cim !== null) ? String(s.cim) : 'OKLEVÉL';
        const cim = this.escapeHtml(nyersCim);
        const nyersDatum = (s.datumSzoveg !== undefined && s.datumSzoveg !== null) ? String(s.datumSzoveg) : '';
        const datumSzoveg = this.escapeHtml(nyersDatum);
        const nyersBalAlairas = (s.balAlairas !== undefined && s.balAlairas !== null) ? String(s.balAlairas) : '';
        const nyersJobbAlairas = (s.jobbAlairas !== undefined && s.jobbAlairas !== null) ? String(s.jobbAlairas) : '';
        const balAlairas = this.escapeHtml(nyersBalAlairas);
        const jobbAlairas = this.escapeHtml(nyersJobbAlairas);

        const behelyettesit = (txt) => {
            return this.escapeHtml(txt || '')
                .replace(/\{nev\}/gi, nev)
                .replace(/\{klub\}/gi, klub)
                .replace(/\{kategoria\}/gi, kat)
                .replace(/\{helyezes\}/gi, `${helyNum}. helyezés`)
                .replace(/\{verseny\}/gi, versenyNev)
                .replace(/\{datum\}/gi, datumSzoveg);
        };
        const nyersBevezeto = (s.bevezeto !== undefined && s.bevezeto !== null) ? String(s.bevezeto) : '';
        const bevezetoHtml = nyersBevezeto.trim() ? behelyettesit(nyersBevezeto) : '';

        const isPortrait = s.orientacio === 'portrait';
        const isModern = s.stilus === 'modern';
        const isEgyeniHatter = s.stilus === 'egyeni_hatter' && !!s.hatterKep;
        const pageW = isElonezet ? '100%' : (isPortrait ? '210mm' : '297mm');
        const pageH = isElonezet ? 'auto' : (isPortrait ? '296mm' : '209.5mm');
        const minHeightStyle = isElonezet ? (isPortrait ? 'aspect-ratio:210/297;' : 'aspect-ratio:297/210;') : '';

        const eltolas = Math.max(4, Math.min(68, parseInt(s.szovegFuggolegesEltolas, 10) || 18));
        const mutasKeret = (s.mutasKeretEsLogo !== false);

        const keretCss = isEgyeniHatter
            ? `border:none; background:${hatterSzin};`
            : (isModern
                ? `background:${hatterSzin}; border:2px solid ${szovegSzin};`
                : `background:${hatterSzin}; border:10px double ${szovegSzin}; outline:2px solid ${kiemelesSzin}; outline-offset:-18px;`);

        const topAccentHtml = (!isEgyeniHatter && isModern)
            ? `<div style="position:absolute;top:0;left:0;right:0;height:14px;background:linear-gradient(90deg, ${kiemelesSzin} 0%, ${kiemelesSzin} 35%, ${szovegSzin} 35%, ${szovegSzin} 100%);"></div>`
            : '';

        const safeHatterKep = isEgyeniHatter ? this.sanitizeMediaUrl(s.hatterKep) : '';
        const bgImgHtml = safeHatterKep
            ? `<img src="${safeHatterKep}" alt="" style="position:absolute;inset:0;width:100%;height:100%;object-fit:fill;z-index:0;pointer-events:none;">`
            : '';

        const headerHtml = mutasKeret
            ? `<div style="margin-bottom:${isElonezet ? '5px' : '10px'};">${this.brandLogoSvg(isElonezet ? 32 : 54)}</div>
               ${cim ? `<h1 style="font-size:${szovegMeret(isElonezet ? 1.6 : 3.0)};letter-spacing:5px;color:${isModern && s.cimSzin === '#18181B' ? kiemelesSzin : cimSzin};margin:0 0 5px 0;font-weight:900;line-height:1.05;${arnyekCss}">${cim}</h1>` : ''}
               ${versenyNev ? `<div style="font-size:${szovegMeret(isElonezet ? 0.85 : 1.3)};font-weight:700;color:${szovegSzin};margin-bottom:${isElonezet ? '10px' : '22px'};text-transform:uppercase;letter-spacing:1px;${arnyekCss}">${versenyNev}</div>` : ''}`
            : '';

        const padTop = isEgyeniHatter ? `${eltolas}%` : (isPortrait ? (isElonezet ? '20px' : '42px') : (isElonezet ? '18px' : '34px'));
        const padSide = isElonezet ? '20px' : '52px';
        const padBottom = isElonezet ? '16px' : '34px';

        const hasFooter = !!(balAlairas || jobbAlairas || datumSzoveg);
        const footerHtml = hasFooter
            ? `<div style="width:100%;display:flex;justify-content:space-between;align-items:flex-end;gap:16px;margin-top:${isElonezet ? '8px' : '18px'};padding-top:8px;">
                <div style="width:${isElonezet ? '100px' : '220px'};${balAlairas ? `border-top:1.5px solid ${szovegSzin};padding-top:5px;` : ''}font-size:${szovegMeret(isElonezet ? 0.7 : 1.0)};font-weight:700;color:${szovegSzin};${arnyekCss}">${balAlairas}</div>
                <div style="font-size:${szovegMeret(isElonezet ? 0.68 : 0.95)};color:${szovegSzin};font-weight:700;${arnyekCss}">${datumSzoveg}</div>
                <div style="width:${isElonezet ? '100px' : '220px'};${jobbAlairas ? `border-top:1.5px solid ${szovegSzin};padding-top:5px;` : ''}font-size:${szovegMeret(isElonezet ? 0.7 : 1.0)};font-weight:700;color:${szovegSzin};${arnyekCss}">${jobbAlairas}</div>
               </div>`
            : '';

        return `<section class="tm-cert-page" style="position:relative;width:${pageW};height:${pageH};${minHeightStyle}margin:0 auto;box-sizing:border-box;overflow:hidden;text-align:center;color:${szovegSzin};font-family:'Bahnschrift','DIN Alternate','Segoe UI',sans-serif;${keretCss}">
            ${bgImgHtml}
            ${topAccentHtml}
            <div style="position:relative;z-index:1;height:100%;box-sizing:border-box;padding:${padTop} ${padSide} ${padBottom};display:flex;flex-direction:column;justify-content:space-between;align-items:center;">
                <div style="${dobozCss}display:flex;flex-direction:column;justify-content:space-between;flex:1;width:100%;">
                    <div style="width:100%;">
                        ${headerHtml}
                        ${bevezetoHtml ? `<p style="font-size:${szovegMeret(isElonezet ? 0.76 : 1.12)};color:${szovegSzin};margin:0 0 ${isElonezet ? '5px' : '10px'} 0;font-weight:600;${arnyekCss}">${bevezetoHtml}</p>` : ''}
                        <h2 style="font-size:${szovegMeret(isElonezet ? 1.4 : 2.6)};margin:4px auto;border-bottom:2.5px solid ${nevSzin};display:inline-block;padding:0 ${isElonezet ? '16px' : '32px'} 4px;font-weight:800;color:${nevSzin};line-height:1.15;${arnyekCss}">${nev}</h2>
                        <div style="font-size:${szovegMeret(isElonezet ? 0.82 : 1.25)};color:${szovegSzin};font-weight:700;margin-top:4px;${arnyekCss}">${klub}</div>
                    </div>

                    <div style="width:100%;margin:${isElonezet ? '6px 0' : '12px 0'};">
                        <p style="font-size:${szovegMeret(isElonezet ? 0.82 : 1.22)};margin:0 0 5px 0;color:${szovegSzin};${arnyekCss}">
                            a(z) <strong>${kat}</strong> kategóriában
                        </p>
                        <div style="font-size:${szovegMeret(isElonezet ? 1.45 : 2.75)};font-weight:900;color:${kiemelesSzin};letter-spacing:2px;line-height:1.1;${arnyekCss}">
                            ${helyNum}. HELYEZÉS
                        </div>
                    </div>

                    ${footerHtml}
                </div>
            </div>
        </section>`;
    },

    epitsOklevelNyomtatoHtml: function(versenyId, tetelek, versenyObj = null) {
        const lista = Array.isArray(tetelek) ? tetelek : [];
        const sablon = this.lekerOklevelSablon(versenyId, versenyObj);
        return {
            sablon,
            pagesHtml: lista.map(t => this.epitsEgyOklevelOldalHtml(t, sablon, versenyObj, false)).join('')
        };
    },

    nyomtatOklevelek: function(versenyId, tetelek, versenyObj = null) {
        const lista = Array.isArray(tetelek) ? tetelek.filter(Boolean) : [];
        if (lista.length === 0) {
            this.toast('Nincs nyomtatható oklevél tétel!', 'figyelem');
            return;
        }

        const { sablon, pagesHtml } = this.epitsOklevelNyomtatoHtml(versenyId, lista, versenyObj);

        if (!document.getElementById('tmCertPrintStyle')) {
            const st = document.createElement('style');
            st.id = 'tmCertPrintStyle';
            st.textContent = `
                #tmCertPrintRoot { display: none; }
                @media print {
                    body.tm-printing-certificates > *:not(#tmCertPrintRoot) { display: none !important; }
                    body.tm-printing-certificates {
                        background: #FFFFFF !important;
                        margin: 0 !important;
                        padding: 0 !important;
                        -webkit-print-color-adjust: exact !important;
                        print-color-adjust: exact !important;
                    }
                    body.tm-printing-certificates #tmCertPrintRoot { display: block !important; width: 100%; }
                    body.tm-printing-certificates .tm-cert-page { page-break-after: always; break-after: page; }
                    body.tm-printing-certificates .tm-cert-page:last-child { page-break-after: auto; break-after: auto; }
                }
            `;
            document.head.appendChild(st);
        }

        let pageSizeStyle = document.getElementById('tmCertPageSizeStyle');
        if (!pageSizeStyle) {
            pageSizeStyle = document.createElement('style');
            pageSizeStyle.id = 'tmCertPageSizeStyle';
            document.head.appendChild(pageSizeStyle);
        }
        const orientCss = sablon.orientacio === 'portrait' ? 'A4 portrait' : 'A4 landscape';
        pageSizeStyle.textContent = `@media print { @page { size: ${orientCss}; margin: 0; } }`;

        let root = document.getElementById('tmCertPrintRoot');
        if (root) root.remove();
        root = document.createElement('div');
        root.id = 'tmCertPrintRoot';
        root.innerHTML = pagesHtml;
        document.body.appendChild(root);

        document.body.classList.add('tm-printing-certificates');

        const cleanup = () => {
            document.body.classList.remove('tm-printing-certificates');
            const r = document.getElementById('tmCertPrintRoot');
            if (r) r.remove();
            const ps = document.getElementById('tmCertPageSizeStyle');
            if (ps) ps.remove();
            window.removeEventListener('afterprint', cleanup);
        };
        window.addEventListener('afterprint', cleanup);

        setTimeout(() => {
            window.print();
            setTimeout(cleanup, 1200);
        }, 120);
    },

    nyitOklevelSablonModal: function(versenyObj = null, osszesNyomtatasCallback = null) {
        const aktUser = this.lekerBejelentkezes();
        if (!aktUser || !aktUser.role || String(aktUser.role).toUpperCase() !== 'ADMIN') {
            this.toast('Az oklevél sablon szerkesztése csak adminisztrátorok számára érhető el.', 'hiba');
            return;
        }

        const existing = document.getElementById('tmCertTemplateModal');
        if (existing) existing.remove();

        const aktId = (versenyObj && versenyObj.id) ? versenyObj.id : this.lekerAktualisVersenyId();
        const cache = this.safeJsonParse('tatamiVersenyekCache', []);
        const vAdat = versenyObj || cache.find(v => v.id === aktId) || {
            id: aktId,
            name: this.lekerAktualisVersenyNev(),
            date: new Date().toISOString()
        };

        let munkaSablon = this.lekerOklevelSablon(aktId, vAdat);

        const modal = document.createElement('div');
        modal.id = 'tmCertTemplateModal';
        modal.style.cssText = 'position:fixed;inset:0;background:rgba(24,24,27,0.84);z-index:10012;display:flex;align-items:flex-start;justify-content:center;padding:18px;overflow-y:auto;';
        modal.onclick = (e) => { if (e.target === modal) modal.remove(); };

        modal.innerHTML = `
            <div style="background:#FAF8F5;width:100%;max-width:1040px;border-radius:14px;padding:22px;box-shadow:0 24px 60px rgba(0,0,0,0.5);border:2px solid #18181B;color:#18181B;">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;padding-bottom:12px;border-bottom:1px solid #E4E0D7;margin-bottom:16px;">
                    <div style="display:flex;align-items:center;gap:10px;">
                        ${this.icon('award', 22)}
                        <div>
                            <strong style="font-size:1.12rem;display:block;">Verseny Oklevél Sablon Beállítása</strong>
                            <span style="font-size:0.82rem;color:#52525B;">${this.escapeHtml(vAdat.name || 'Aktív verseny')} &bull; Használható sablon változók: {nev}, {klub}, {kategoria}, {helyezes}, {verseny}, {datum}</span>
                        </div>
                    </div>
                    <button type="button" class="btn btn-outline" id="tmCertCloseBtn">${this.icon('x', 15)} Bezárás</button>
                </div>

                <div style="display:grid;grid-template-columns:repeat(auto-fit, minmax(min(100%, 340px), 1fr));gap:18px;align-items:start;">
                    <div id="tmCertFormPanel" style="background:#FFFFFF;border:1px solid #E4E0D7;border-radius:10px;padding:16px;display:flex;flex-direction:column;gap:11px;min-width:0;">
                        <style>
                            #tmCertFormPanel .input-field { width: 100%; max-width: 100%; box-sizing: border-box; min-width: 0; }
                        </style>
                        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
                            <div style="min-width:0;">
                                <label style="display:block;font-size:0.78rem;font-weight:700;color:#52525B;margin-bottom:4px;">Oldal tájolása</label>
                                <select id="tmCertOrientSelect" class="input-field">
                                    <option value="landscape">Fekvő A4 (Hagyományos)</option>
                                    <option value="portrait">Álló A4</option>
                                </select>
                            </div>
                            <div style="min-width:0;">
                                <label style="display:block;font-size:0.78rem;font-weight:700;color:#52525B;margin-bottom:4px;">Sablon stílusa</label>
                                <select id="tmCertStyleSelect" class="input-field">
                                    <option value="klasszikus">Klasszikus Díszkeret</option>
                                    <option value="modern">Modern Shobu (Piros-Fekete)</option>
                                    <option value="egyeni_hatter">Egyéni feltöltött háttérkép</option>
                                </select>
                            </div>
                        </div>

                        <div style="background:#FAF8F5;border:1px dashed #CFC9BC;padding:10px 12px;border-radius:8px;">
                            <label style="display:block;font-size:0.8rem;font-weight:700;color:#18181B;margin-bottom:5px;">Saját oklevél háttérkép feltöltése (JPG / PNG):</label>
                            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                                <input type="file" id="tmCertBgFile" accept="image/*" style="font-size:0.82rem;flex:1;min-width:160px;">
                                <button type="button" id="tmCertClearBgBtn" class="btn btn-outline" style="padding:4px 10px;font-size:0.78rem;">Háttér törlése</button>
                            </div>
                        </div>

                        <div style="background:#FAF8F5;border:1px solid #E4E0D7;border-radius:8px;padding:10px 12px;">
                            <div style="font-size:0.78rem;font-weight:800;color:#18181B;margin-bottom:6px;text-transform:uppercase;letter-spacing:0.4px;">Színek és olvashatóság testreszabása</div>
                            <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;">
                                <button type="button" id="tmCertPresetLight" class="btn btn-outline" style="padding:4px 9px;font-size:0.74rem;">Világos alap</button>
                                <button type="button" id="tmCertPresetDark" class="btn btn-outline" style="padding:4px 9px;font-size:0.74rem;background:#18181B;color:#FFFFFF;border-color:#18181B;">Sötét képhez (Fehér &amp; Arany)</button>
                                <button type="button" id="tmCertPresetBox" class="btn btn-outline" style="padding:4px 9px;font-size:0.74rem;">Sötét áttetsző kártya</button>
                            </div>
                            <div style="display:grid;grid-template-columns:repeat(5, minmax(0, 1fr));gap:6px;text-align:center;margin-bottom:8px;">
                                <div>
                                    <label style="display:block;font-size:0.7rem;font-weight:700;color:#52525B;margin-bottom:2px;">Főcím</label>
                                    <input type="color" id="tmCertColCim" value="${this.escapeHtml(munkaSablon.cimSzin)}" style="width:100%;height:30px;padding:1px;border:1px solid #CFC9BC;border-radius:6px;cursor:pointer;">
                                </div>
                                <div>
                                    <label style="display:block;font-size:0.7rem;font-weight:700;color:#52525B;margin-bottom:2px;">Név</label>
                                    <input type="color" id="tmCertColNev" value="${this.escapeHtml(munkaSablon.nevSzin)}" style="width:100%;height:30px;padding:1px;border:1px solid #CFC9BC;border-radius:6px;cursor:pointer;">
                                </div>
                                <div>
                                    <label style="display:block;font-size:0.7rem;font-weight:700;color:#52525B;margin-bottom:2px;">Szöveg</label>
                                    <input type="color" id="tmCertColSzoveg" value="${this.escapeHtml(munkaSablon.szovegSzin)}" style="width:100%;height:30px;padding:1px;border:1px solid #CFC9BC;border-radius:6px;cursor:pointer;">
                                </div>
                                <div>
                                    <label style="display:block;font-size:0.7rem;font-weight:700;color:#52525B;margin-bottom:2px;">Kiemelés</label>
                                    <input type="color" id="tmCertColKiemeles" value="${this.escapeHtml(munkaSablon.kiemelesSzin)}" style="width:100%;height:30px;padding:1px;border:1px solid #CFC9BC;border-radius:6px;cursor:pointer;">
                                </div>
                                <div>
                                    <label style="display:block;font-size:0.7rem;font-weight:700;color:#52525B;margin-bottom:2px;">Háttér</label>
                                    <input type="color" id="tmCertColHatter" value="${this.escapeHtml(munkaSablon.hatterSzin)}" style="width:100%;height:30px;padding:1px;border:1px solid #CFC9BC;border-radius:6px;cursor:pointer;">
                                </div>
                            </div>
                            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;align-items:center;">
                                <div>
                                    <label style="display:block;font-size:0.72rem;font-weight:700;color:#52525B;margin-bottom:2px;">Szövegdoboz háttere</label>
                                    <select id="tmCertBackdropSelect" class="input-field" style="padding:5px 8px;font-size:0.8rem;">
                                        <option value="nincs">Átlátszó (nincs doboz)</option>
                                        <option value="vilagos">Világos áttetsző keret</option>
                                        <option value="sotet">Sötét áttetsző keret</option>
                                    </select>
                                </div>
                                <label style="display:flex;align-items:center;gap:6px;font-size:0.78rem;font-weight:700;cursor:pointer;padding-top:14px;">
                                    <input type="checkbox" id="tmCertShadowCb" ${munkaSablon.szovegArnyek ? 'checked' : ''} style="width:15px;height:15px;accent-color:#18181B;">
                                    <span>Szövegárnyék (kontraszt)</span>
                                </label>
                            </div>
                        </div>

                        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
                            <div style="min-width:0;">
                                <label style="display:block;font-size:0.78rem;font-weight:700;color:#52525B;margin-bottom:4px;">Főcím (üresen = elrejtve)</label>
                                <input type="text" id="tmCertTitleInput" class="input-field" value="${this.escapeHtml(munkaSablon.cim)}">
                            </div>
                            <div style="min-width:0;">
                                <label style="display:block;font-size:0.78rem;font-weight:700;color:#52525B;margin-bottom:4px;">Dátum szöveg (üresen = elrejtve)</label>
                                <input type="text" id="tmCertDateInput" class="input-field" value="${this.escapeHtml(munkaSablon.datumSzoveg)}">
                            </div>
                        </div>

                        <div>
                            <label style="display:block;font-size:0.78rem;font-weight:700;color:#52525B;margin-bottom:4px;">Alcím / Verseny neve (üresen hagyva elrejtve)</label>
                            <input type="text" id="tmCertSubInput" class="input-field" value="${this.escapeHtml(munkaSablon.alCim)}" placeholder="${this.escapeHtml(vAdat.name || '')}">
                        </div>

                        <div>
                            <label style="display:block;font-size:0.78rem;font-weight:700;color:#52525B;margin-bottom:4px;">Bevezető szöveg (üresen hagyva elrejtve)</label>
                            <input type="text" id="tmCertIntroInput" class="input-field" value="${this.escapeHtml(munkaSablon.bevezeto)}">
                        </div>

                        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
                            <div style="min-width:0;">
                                <label style="display:block;font-size:0.78rem;font-weight:700;color:#52525B;margin-bottom:4px;">Bal aláíró (üresen = nincs)</label>
                                <input type="text" id="tmCertLeftSigInput" class="input-field" value="${this.escapeHtml(munkaSablon.balAlairas)}">
                            </div>
                            <div style="min-width:0;">
                                <label style="display:block;font-size:0.78rem;font-weight:700;color:#52525B;margin-bottom:4px;">Jobb aláíró (üresen = nincs)</label>
                                <input type="text" id="tmCertRightSigInput" class="input-field" value="${this.escapeHtml(munkaSablon.jobbAlairas)}">
                            </div>
                        </div>

                        <label style="display:flex;align-items:center;gap:8px;font-size:0.82rem;font-weight:700;cursor:pointer;">
                            <input type="checkbox" id="tmCertShowHeaderCb" ${munkaSablon.mutasKeretEsLogo ? 'checked' : ''} style="width:16px;height:16px;accent-color:#18181B;">
                            <span>Logó és „OKLEVÉL” fejléc megjelenítése (saját képnél kikapcsolható)</span>
                        </label>

                        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
                            <div>
                                <label style="display:flex;justify-content:space-between;font-size:0.75rem;font-weight:700;color:#52525B;margin-bottom:2px;">
                                    <span>Függőleges eltolás</span>
                                    <span id="tmCertOffsetVal">${munkaSablon.szovegFuggolegesEltolas}%</span>
                                </label>
                                <input type="range" id="tmCertOffsetInput" min="4" max="62" value="${munkaSablon.szovegFuggolegesEltolas}" style="width:100%;accent-color:#990000;">
                            </div>
                            <div>
                                <label style="display:flex;justify-content:space-between;font-size:0.75rem;font-weight:700;color:#52525B;margin-bottom:2px;">
                                    <span>Betűméret skála</span>
                                    <span id="tmCertFontScaleVal">${munkaSablon.szovegMeretSzorzo || 100}%</span>
                                </label>
                                <input type="range" id="tmCertFontScaleInput" min="75" max="130" value="${munkaSablon.szovegMeretSzorzo || 100}" style="width:100%;accent-color:#18181B;">
                            </div>
                        </div>

                        <div style="display:flex;gap:8px;flex-wrap:wrap;padding-top:6px;border-top:1px solid #E4E0D7;">
                            <button type="button" id="tmCertSaveBtn" class="btn btn-outline-green" style="flex:1;">${this.icon('save', 15)} Sablon Mentése</button>
                            <button type="button" id="tmCertSamplePrintBtn" class="btn btn-outline-blue">${this.icon('print', 15)} Minta Nyomtatása</button>
                            ${typeof osszesNyomtatasCallback === 'function'
                                ? `<button type="button" id="tmCertBatchPrintBtn" class="btn btn-danger">${this.icon('award', 15)} Dobogósok Nyomtatása</button>`
                                : ''}
                        </div>
                    </div>

                    <div style="background:#FFFFFF;border:1px solid #E4E0D7;border-radius:10px;padding:14px;">
                        <div style="font-size:0.8rem;font-weight:800;color:#52525B;margin-bottom:10px;text-transform:uppercase;letter-spacing:0.6px;">
                            Élő Nyomtatási Előnézet (Minta versenyzővel)
                        </div>
                        <div id="tmCertPreviewFrame" style="width:100%;"></div>
                    </div>
                </div>
            </div>
        `;

        document.body.appendChild(modal);

        document.getElementById('tmCertOrientSelect').value = munkaSablon.orientacio;
        document.getElementById('tmCertStyleSelect').value = munkaSablon.stilus;
        document.getElementById('tmCertBackdropSelect').value = munkaSablon.szovegDobozHatter || 'nincs';

        const olvasUrlap = () => {
            munkaSablon.orientacio = document.getElementById('tmCertOrientSelect').value;
            munkaSablon.stilus = document.getElementById('tmCertStyleSelect').value;
            munkaSablon.cim = document.getElementById('tmCertTitleInput').value;
            munkaSablon.datumSzoveg = document.getElementById('tmCertDateInput').value;
            munkaSablon.alCim = document.getElementById('tmCertSubInput').value;
            munkaSablon.bevezeto = document.getElementById('tmCertIntroInput').value;
            munkaSablon.balAlairas = document.getElementById('tmCertLeftSigInput').value;
            munkaSablon.jobbAlairas = document.getElementById('tmCertRightSigInput').value;
            munkaSablon.mutasKeretEsLogo = document.getElementById('tmCertShowHeaderCb').checked;
            munkaSablon.szovegFuggolegesEltolas = parseInt(document.getElementById('tmCertOffsetInput').value, 10) || 18;
            munkaSablon.cimSzin = document.getElementById('tmCertColCim').value;
            munkaSablon.nevSzin = document.getElementById('tmCertColNev').value;
            munkaSablon.szovegSzin = document.getElementById('tmCertColSzoveg').value;
            munkaSablon.kiemelesSzin = document.getElementById('tmCertColKiemeles').value;
            munkaSablon.hatterSzin = document.getElementById('tmCertColHatter').value;
            munkaSablon.szovegDobozHatter = document.getElementById('tmCertBackdropSelect').value;
            munkaSablon.szovegArnyek = document.getElementById('tmCertShadowCb').checked;
            munkaSablon.szovegMeretSzorzo = parseInt(document.getElementById('tmCertFontScaleInput').value, 10) || 100;
            document.getElementById('tmCertOffsetVal').innerText = munkaSablon.szovegFuggolegesEltolas + '%';
            document.getElementById('tmCertFontScaleVal').innerText = munkaSablon.szovegMeretSzorzo + '%';
        };

        const frissitElonezet = () => {
            olvasUrlap();
            const frame = document.getElementById('tmCertPreviewFrame');
            if (!frame) return;
            frame.innerHTML = this.epitsEgyOklevelOldalHtml(
                { nev: 'Kovács Péter', klub: 'Shobu HSE', kategoria: 'Kumite Men 18-34 y.o.', helyezes: 1 },
                munkaSablon,
                vAdat,
                true
            );
        };

        const alkalmazSzinPreset = (cfg) => {
            document.getElementById('tmCertColCim').value = cfg.cimSzin;
            document.getElementById('tmCertColNev').value = cfg.nevSzin;
            document.getElementById('tmCertColSzoveg').value = cfg.szovegSzin;
            document.getElementById('tmCertColKiemeles').value = cfg.kiemelesSzin;
            document.getElementById('tmCertColHatter').value = cfg.hatterSzin;
            document.getElementById('tmCertBackdropSelect').value = cfg.szovegDobozHatter;
            document.getElementById('tmCertShadowCb').checked = !!cfg.szovegArnyek;
            frissitElonezet();
        };

        document.getElementById('tmCertPresetLight').addEventListener('click', () => alkalmazSzinPreset({
            cimSzin: '#18181B', nevSzin: '#18181B', szovegSzin: '#27272A', kiemelesSzin: '#990000',
            hatterSzin: '#FAF8F5', szovegDobozHatter: 'nincs', szovegArnyek: false
        }));
        document.getElementById('tmCertPresetDark').addEventListener('click', () => alkalmazSzinPreset({
            cimSzin: '#FFFFFF', nevSzin: '#FFFFFF', szovegSzin: '#F4F4F5', kiemelesSzin: '#FACC15',
            hatterSzin: '#18181B', szovegDobozHatter: 'nincs', szovegArnyek: true
        }));
        document.getElementById('tmCertPresetBox').addEventListener('click', () => alkalmazSzinPreset({
            cimSzin: '#FFFFFF', nevSzin: '#FFFFFF', szovegSzin: '#E4E4E7', kiemelesSzin: '#EF4444',
            hatterSzin: '#18181B', szovegDobozHatter: 'sotet', szovegArnyek: false
        }));

        ['tmCertOrientSelect', 'tmCertStyleSelect', 'tmCertTitleInput', 'tmCertDateInput', 'tmCertSubInput', 'tmCertIntroInput', 'tmCertLeftSigInput', 'tmCertRightSigInput', 'tmCertShowHeaderCb', 'tmCertOffsetInput', 'tmCertColCim', 'tmCertColNev', 'tmCertColSzoveg', 'tmCertColKiemeles', 'tmCertColHatter', 'tmCertBackdropSelect', 'tmCertShadowCb', 'tmCertFontScaleInput'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.addEventListener('input', frissitElonezet);
            if (el) el.addEventListener('change', frissitElonezet);
        });

        document.getElementById('tmCertBgFile').addEventListener('change', async (e) => {
            const file = e.target.files && e.target.files[0];
            if (!file) return;
            const dataUrl = await this.optimalizalSablonKep(file);
            if (dataUrl) {
                munkaSablon.hatterKep = dataUrl;
                munkaSablon.stilus = 'egyeni_hatter';
                document.getElementById('tmCertStyleSelect').value = 'egyeni_hatter';
                frissitElonezet();
                this.toast('Háttérkép betöltve az oklevél sablonba!');
            }
        });

        document.getElementById('tmCertClearBgBtn').addEventListener('click', () => {
            munkaSablon.hatterKep = null;
            document.getElementById('tmCertBgFile').value = '';
            if (munkaSablon.stilus === 'egyeni_hatter') {
                munkaSablon.stilus = 'klasszikus';
                document.getElementById('tmCertStyleSelect').value = 'klasszikus';
            }
            frissitElonezet();
        });

        document.getElementById('tmCertCloseBtn').addEventListener('click', () => modal.remove());

        document.getElementById('tmCertSaveBtn').addEventListener('click', () => {
            olvasUrlap();
            if (this.mentOklevelSablon(aktId, munkaSablon)) {
                this.toast(`Oklevél sablon elmentve a(z) „${vAdat.name}” versenyhez!`);
            }
        });

        document.getElementById('tmCertSamplePrintBtn').addEventListener('click', () => {
            olvasUrlap();
            this.mentOklevelSablon(aktId, munkaSablon);
            this.nyomtatOklevelek(
                aktId,
                [{ nev: 'Kovács Péter', klub: 'Shobu HSE', kategoria: 'Kumite Men 18-34 y.o.', helyezes: 1 }],
                vAdat
            );
        });

        const batchBtn = document.getElementById('tmCertBatchPrintBtn');
        if (batchBtn && typeof osszesNyomtatasCallback === 'function') {
            batchBtn.addEventListener('click', () => {
                olvasUrlap();
                this.mentOklevelSablon(aktId, munkaSablon);
                modal.remove();
                osszesNyomtatasCallback(aktId, vAdat);
            });
        }

        frissitElonezet();
    },

    // =========================================================
    // DÍJÁTADÓ / PÓDIUM PIPÁLÓ ÁLLAPOT (4.11)
    // =========================================================
    lekerDijatadoAllapot: function(versenyId = null) {
        const vId = String(versenyId || this.lekerAktualisVersenyId() || 1);
        const osszes = this.safeJsonParse('tatamiDijatadoAllapot', {});
        return (osszes && typeof osszes[vId] === 'object' && osszes[vId]) ? osszes[vId] : {};
    },

    mentKategoriaDijatadoAllapot: function(categoryId, mezoValtozas, versenyId = null) {
        const vId = String(versenyId || this.lekerAktualisVersenyId() || 1);
        const kId = String(categoryId);
        const osszes = this.safeJsonParse('tatamiDijatadoAllapot', {});
        if (!osszes[vId] || typeof osszes[vId] !== 'object') osszes[vId] = {};
        const jelenlegi = osszes[vId][kId] || { nyomtatva: false, atadva: false };
        osszes[vId][kId] = Object.assign({}, jelenlegi, mezoValtozas || {}, {
            updatedAt: new Date().toISOString()
        });
        try {
            localStorage.setItem('tatamiDijatadoAllapot', JSON.stringify(osszes));
        } catch (e) {}
        const delta = {};
        delta[vId] = osszes[vId];
        this.kuldesLiveMegosztottAllapot('dijatadoAllapot', delta, true);
        return osszes[vId][kId];
    },

    // =========================================================
    // AUTOMATIKUS KORCSOPORT- ÉS SÚLYCSOPORT-AJÁNLÓ (3.9 + JAPÁN SZABÁLY, NEM-SZŰRÉS & SENIOR + FELNŐTT 18-34 AJÁNLÁS)
    // =========================================================
    ajanljKategoriakatVersenyzonek: function(kategoriak, szulDatumVagyEv, sulyKg, nemSzoveg = '', opciok = null) {
        const katLista = Array.isArray(kategoriak) ? kategoriak : [];
        const kor = (szulDatumVagyEv !== null && szulDatumVagyEv !== undefined && String(szulDatumVagyEv).trim() !== '')
            ? this.szamolVersenyzoKor(szulDatumVagyEv, opciok)
            : null;
        const suly = (!isNaN(parseFloat(sulyKg)) && parseFloat(sulyKg) > 0) ? parseFloat(sulyKg) : null;
        const nemKod = this.normalizalVersenyzoNem(nemSzoveg);
        const isNoi = (nemKod === 'NOI') ? true : ((nemKod === 'FERFI') ? false : null);
        const isSenior = this.isSeniorKor(kor);

        const nemMegfelel = (k) => {
            if (!k) return false;
            if (isNoi === null) return true;
            if (this.isVegyesKategoria(k)) return true;
            const katNoi = this.isNoiKategoria(k);
            const katFerfi = this.isFerfiKategoria(k);
            // Férfi kiválasztásakor kizárjuk a női kategóriákat; Női kiválasztásakor kizárjuk a férfi kategóriákat
            if (isNoi && katFerfi) return false;
            if (!isNoi && katNoi) return false;
            return true;
        };

        const parseSulyHatar = (nev) => {
            const s = String(nev || '');
            const minusMatch = s.match(/-\s*(\d+(?:[.,]\d+)?)\s*kg/i);
            if (minusMatch) {
                return { tipus: 'MAX', hatar: parseFloat(minusMatch[1].replace(',', '.')) };
            }
            const plusMatch = s.match(/\+\s*(\d+(?:[.,]\d+)?)\s*kg/i);
            if (plusMatch) {
                return { tipus: 'MIN', hatar: parseFloat(plusMatch[1].replace(',', '.')) };
            }
            return null;
        };

        // Kumite súlycsoport szűkítés korcsoport + nem csoportonként (Vegyes = V, Női = N, Férfi = F)
        const szukitKumiteJelolteket = (jeloltek) => {
            const eredmenyIds = [];
            const csoportok = new Map();
            for (const k of jeloltek) {
                const katNemKod = this.isVegyesKategoria(k) ? 'V' : (this.isNoiKategoria(k) ? 'N' : 'F');
                const kulcs = `${k.minAge || 0}_${k.maxAge || 99}_${katNemKod}`;
                if (!csoportok.has(kulcs)) csoportok.set(kulcs, []);
                csoportok.get(kulcs).push(k);
            }

            for (const [, csop] of csoportok.entries()) {
                const sulyosak = csop.map(k => ({ k, sh: parseSulyHatar(k.name) }));
                const vanSulybontas = sulyosak.some(x => x.sh !== null);
                if (!vanSulybontas || suly === null) {
                    csop.forEach(k => eredmenyIds.push(k.id));
                } else {
                    // Keressük a legkisebb -X kg kategóriát, amibe még belefér (suly <= X)
                    const maxosok = sulyosak
                        .filter(x => x.sh && x.sh.tipus === 'MAX' && suly <= x.sh.hatar)
                        .sort((a, b) => a.sh.hatar - b.sh.hatar);
                    if (maxosok.length > 0) {
                        eredmenyIds.push(maxosok[0].k.id);
                    } else {
                        // Ha egyik -X kg-ba sem fér bele, keressük a +Y kg kategóriát (suly >= Y, vagy a legnagyobb +Y)
                        const pluszosok = sulyosak
                            .filter(x => x.sh && x.sh.tipus === 'MIN' && suly >= x.sh.hatar)
                            .sort((a, b) => b.sh.hatar - a.sh.hatar);
                        if (pluszosok.length > 0) {
                            eredmenyIds.push(pluszosok[0].k.id);
                        } else {
                            const barmilyenPlusz = sulyosak.filter(x => x.sh && x.sh.tipus === 'MIN');
                            if (barmilyenPlusz.length > 0) eredmenyIds.push(barmilyenPlusz[0].k.id);
                        }
                    }
                    // Súlyhatár nélküli nyílt kategóriák hozzáadása, ha vannak a csoportban
                    sulyosak.filter(x => x.sh === null).forEach(x => eredmenyIds.push(x.k.id));
                }
            }
            return eredmenyIds;
        };

        const sajatKorKatok = [];
        const felnottExtraKatok = [];

        for (const k of katLista) {
            if (!nemMegfelel(k)) continue;

            if (kor === null) {
                sajatKorKatok.push(k);
                continue;
            }

            const minA = (typeof k.minAge === 'number' && k.minAge > 0) ? k.minAge : 0;
            const maxA = (typeof k.maxAge === 'number' && k.maxAge > 0) ? k.maxAge : 99;
            const korBenneVan = (kor >= minA && kor <= maxA);

            if (isSenior) {
                const nyersNev = String(k.name || '').toLowerCase()
                    .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
                const isFelnott1834 = this.isFelnottKategoria(k);
                // Pl. "Kumite Men 18+ y.o. Open" (minAge: 18, maxAge: 99) szintén a felnőtt opció, ha nincs a nevében a senior szó
                const isFelnott18PlusOpen = (korBenneVan && minA >= 18 && minA < 35 && !nyersNev.includes('senior'));

                if (korBenneVan && !isFelnott1834 && !isFelnott18PlusOpen) {
                    // A senior versenyző saját életkorának megfelelő (pl. 35+, 35-44, 35-49, 45+, 50+) kategóriája
                    sajatKorKatok.push(k);
                } else if (isFelnott1834 || isFelnott18PlusOpen) {
                    // Senior versenyzők számára a Felnőtt (18-34 évesek / 18+ Open) kategóriát is felajánljuk!
                    felnottExtraKatok.push(k);
                }
            } else if (korBenneVan) {
                sajatKorKatok.push(k);
            }
        }

        const bontKataKumite = (lista) => {
            const kata = [];
            const kumiteJeloltek = [];
            for (const k of lista) {
                const isKata = (k.matchType && String(k.matchType).toUpperCase() === 'KATA');
                if (isKata) kata.push(k.id);
                else kumiteJeloltek.push(k);
            }
            const kumite = szukitKumiteJelolteket(kumiteJeloltek);
            return { kata, kumite };
        };

        const sajatBontas = bontKataKumite(sajatKorKatok);
        const felnottBontas = bontKataKumite(felnottExtraKatok);

        const elsodlegesKataIds = Array.from(new Set(sajatBontas.kata));
        const elsodlegesKumiteIds = Array.from(new Set(sajatBontas.kumite));
        const elsodlegesIds = Array.from(new Set([...elsodlegesKataIds, ...elsodlegesKumiteIds]));

        const elsodlegesSet = new Set(elsodlegesIds);
        const felnottKataIds = Array.from(new Set(felnottBontas.kata.filter(id => !elsodlegesSet.has(id))));
        const felnottKumiteIds = Array.from(new Set(felnottBontas.kumite.filter(id => !elsodlegesSet.has(id))));
        const felnottExtraIds = Array.from(new Set([...felnottKataIds, ...felnottKumiteIds]));

        const kataIds = Array.from(new Set([...elsodlegesKataIds, ...felnottKataIds]));
        const kumiteIds = Array.from(new Set([...elsodlegesKumiteIds, ...felnottKumiteIds]));
        const ajanlottIds = Array.from(new Set([...elsodlegesIds, ...felnottExtraIds]));

        return {
            ajanlottIds,
            kataIds,
            kumiteIds,
            elsodlegesIds,
            elsodlegesKataIds,
            elsodlegesKumiteIds,
            felnottExtraIds,
            felnottKataIds,
            felnottKumiteIds,
            kor,
            isSenior,
            isNoi
        };
    },

    // =========================================================
    // EXCEL / CSV EXPORT ÉS TÖMEGES NEVEZÉS IMPORT SEGÉDEK (1.1)
    // =========================================================
    epitsCsvSzoveg: function(fejlecTomb, sorokTomb) {
        const escCsv = (val) => {
            let s = (val === null || val === undefined) ? '' : String(val);
            if (/^[=+\-@\t\r]/.test(s) && !/^-\d+(\.\d+)?$/.test(s)) {
                s = "'" + s;
            }
            if (s.includes(';') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
                return '"' + s.replace(/"/g, '""') + '"';
            }
            return s;
        };
        const fejlecSor = (fejlecTomb || []).map(escCsv).join(';');
        const adatSorok = (sorokTomb || []).map(sor => (sor || []).map(escCsv).join(';'));
        return '\uFEFF' + [fejlecSor, ...adatSorok].join('\r\n');
    },

    letoltCsvFajl: function(fajlNev, fejlecTomb, sorokTomb) {
        const csvTartalom = this.epitsCsvSzoveg(fejlecTomb, sorokTomb);
        if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof document !== 'undefined') {
            const blob = new Blob([csvTartalom], { type: 'text/csv;charset=utf-8;' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = fajlNev || 'tatami_export.csv';
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1200);
        }
        return csvTartalom;
    },

    parseNevezesCsvSzoveg: function(csvSzoveg) {
        const nyers = String(csvSzoveg || '').replace(/^\uFEFF/, '').trim();
        if (!nyers) return [];
        const sorok = nyers.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        const eredmeny = [];

        const bontSor = (sor, sep) => {
            const mezok = [];
            let akt = '';
            let idezojelben = false;
            for (let i = 0; i < sor.length; i++) {
                const ch = sor[i];
                if (ch === '"') {
                    if (idezojelben && sor[i + 1] === '"') {
                        akt += '"';
                        i++;
                    } else {
                        idezojelben = !idezojelben;
                    }
                } else if (ch === sep && !idezojelben) {
                    mezok.push(akt.trim());
                    akt = '';
                } else {
                    akt += ch;
                }
            }
            mezok.push(akt.trim());
            return mezok;
        };

        for (let idx = 0; idx < sorok.length; idx++) {
            const sor = sorok[idx];
            const sep = sor.includes(';') ? ';' : (sor.includes('\t') ? '\t' : ',');
            const oszlopok = bontSor(sor, sep);
            if (oszlopok.length < 2) continue;

            const elsoLower = oszlopok[0].toLowerCase();
            if (idx === 0 && (elsoLower.includes('név') || elsoLower.includes('nev') || elsoLower === 'name')) {
                continue;
            }

            const name = (oszlopok[0] || '').trim();
            if (!name) continue;
            const club = (oszlopok[1] || 'Shobu HSE').trim() || 'Shobu HSE';
            const belt = (oszlopok[2] || '10. kyu').trim() || '10. kyu';
            const weight = parseInt(String(oszlopok[3] || '60').replace(/[^\d]/g, ''), 10) || 60;
            const szulNorm = this.normalizalSzulDatum(oszlopok[4] || '2010');
            const birthYear = szulNorm.birthYear || 2010;
            const birthDate = szulNorm.hasFullDate ? szulNorm.birthDate : '';
            const gender = (oszlopok[5] || '').trim();
            const targetText = (oszlopok[6] || '').trim();

            eredmeny.push({ name, club, belt, weight, birthYear, birthDate, gender, targetText });
        }
        return eredmeny;
    },

    szamolDobogosokEsKlubok: function(kategoriak, meccsek, versenyzok, kataTarolo = null, kumiteAdatok = null) {
        const kTar = kataTarolo || this.lekerKataEredmenyek();
        const kumTar = kumiteAdatok || this.lekerKumiteReszletek();
        const klubPontok = {};
        const kategoriaEredmenyek = [];

        const adKlubErem = (versenyzo, helyezes) => {
            if (!versenyzo || !versenyzo.club) return;
            const klub = versenyzo.club;
            if (!klubPontok[klub]) klubPontok[klub] = { klub: klub, arany: 0, ezust: 0, bronz: 0, pont: 0 };
            if (helyezes === 1) { klubPontok[klub].arany++; klubPontok[klub].pont += 5; }
            if (helyezes === 2) { klubPontok[klub].ezust++; klubPontok[klub].pont += 3; }
            if (helyezes === 3) { klubPontok[klub].bronz++; klubPontok[klub].pont += 1; }
        };

        for (const kat of (kategoriak || [])) {
            const katMeccsek = (meccsek || []).filter(m => m.categoryId === kat.id);
            if (katMeccsek.length === 0) continue;

            const dobogosok = [];
            const isKata = (kat.matchType && kat.matchType.toUpperCase() === 'KATA');

            if (isKata) {
                const dontoMeccsek = katMeccsek.filter(m => this.isKataDontoMeccs(m.id));
                const ertekeltMeccsek = (dontoMeccsek.length > 0 ? dontoMeccsek : katMeccsek)
                    .map(m => kTar[m.id] && kTar[m.id].kesz ? { m: m, ...kTar[m.id] } : null)
                    .filter(Boolean)
                    .sort(this.kataSorrendHasonlito);

                [0, 1, 2].forEach(idx => {
                    if (ertekeltMeccsek[idx]) {
                        dobogosok.push({
                            hely: idx + 1,
                            v: (versenyzok || []).find(x => x.id === ertekeltMeccsek[idx].m.competitor1Id),
                            extra: Number(ertekeltMeccsek[idx].osszeg || 0).toFixed(1) + ' p'
                        });
                    }
                });
            } else {
                const sorted = [...katMeccsek].sort((a, b) => a.id - b.id);
                const n = sorted.length;
                if (this.isKumiteAgrajz(sorted)) {
                    const donto = sorted[n - 1];
                    if (donto && donto.isFinished && donto.winnerId) {
                        const elsoId = donto.winnerId;
                        const masodikId = (donto.competitor1Id === elsoId) ? donto.competitor2Id : donto.competitor1Id;
                        dobogosok.push({ hely: 1, v: (versenyzok || []).find(x => x.id === elsoId), extra: 'Döntő győztese' });
                        if (masodikId) dobogosok.push({ hely: 2, v: (versenyzok || []).find(x => x.id === masodikId), extra: 'Döntős' });

                        if (n >= 3) {
                            [sorted[n - 3], sorted[n - 2]].forEach(ed => {
                                if (ed && ed.isFinished && ed.competitor1Id && ed.competitor2Id) {
                                    const vesztesId = (ed.winnerId === ed.competitor1Id) ? ed.competitor2Id : ed.competitor1Id;
                                    dobogosok.push({ hely: 3, v: (versenyzok || []).find(x => x.id === vesztesId), extra: 'Elődöntős' });
                                }
                            });
                        }
                    }
                } else if (this.isKumiteBrazilRendszer(sorted)) {
                    const br = this.elemziBrazilKumiteStruktura(sorted);
                    const vanLezartDonto = br.donto.some(m => m.isFinished && m.winnerId);
                    if (vanLezartDonto) {
                        const tab = this.szamolCsoportTabella(br.donto, kumTar);
                        [0, 1, 2].forEach(idx => {
                            if (tab[idx]) {
                                dobogosok.push({
                                    hely: idx + 1,
                                    v: (versenyzok || []).find(x => x.id === tab[idx].id),
                                    extra: `${tab[idx].gy} győzelem (${tab[idx].sulyPont} súlypont a 3 fős döntőben)`
                                });
                            }
                        });
                    }
                } else if (this.isKumiteHatFosHibrid(sorted)) {
                    const dontoKormeccsek = sorted.slice(3, 6);
                    const vanLezartDonto = dontoKormeccsek.some(m => m.isFinished && m.winnerId);
                    if (vanLezartDonto) {
                        const stat = {};
                        for (const m of dontoKormeccsek) {
                            if (m.competitor1Id && !stat[m.competitor1Id]) stat[m.competitor1Id] = { id: m.competitor1Id, gy: 0, p: 0 };
                            if (m.competitor2Id && !stat[m.competitor2Id]) stat[m.competitor2Id] = { id: m.competitor2Id, gy: 0, p: 0 };
                            if (m.isFinished && m.winnerId && stat[m.winnerId]) {
                                const r = kumTar[m.id];
                                const wt = this.WIN_TYPES[r && r.winType ? r.winType : 'HANTEI'] || { pont: 1 };
                                stat[m.winnerId].gy++;
                                stat[m.winnerId].p += wt.pont;
                            }
                        }
                        const tab = Object.values(stat).sort((a, b) => (b.gy - a.gy) || (b.p - a.p));
                        [0, 1, 2].forEach(idx => {
                            if (tab[idx]) {
                                dobogosok.push({
                                    hely: idx + 1,
                                    v: (versenyzok || []).find(x => x.id === tab[idx].id),
                                    extra: `${tab[idx].gy} győzelem (${tab[idx].p} súlypont a 3 fős döntőben)`
                                });
                            }
                        });
                    }
                } else {
                    const stat = {};
                    for (const m of katMeccsek) {
                        if (m.competitor1Id && !stat[m.competitor1Id]) stat[m.competitor1Id] = { id: m.competitor1Id, gy: 0, p: 0 };
                        if (m.competitor2Id && !stat[m.competitor2Id]) stat[m.competitor2Id] = { id: m.competitor2Id, gy: 0, p: 0 };
                        if (m.isFinished && m.winnerId && stat[m.winnerId]) {
                            const r = kumTar[m.id];
                            const wt = this.WIN_TYPES[r && r.winType ? r.winType : 'HANTEI'] || { pont: 1 };
                            stat[m.winnerId].gy++;
                            stat[m.winnerId].p += wt.pont;
                        }
                    }
                    const tab = Object.values(stat).sort((a, b) => (b.gy - a.gy) || (b.p - a.p));
                    [0, 1, 2].forEach(idx => {
                        if (tab[idx] && tab[idx].gy > 0) {
                            dobogosok.push({
                                hely: idx + 1,
                                v: (versenyzok || []).find(x => x.id === tab[idx].id),
                                extra: tab[idx].p + ' súlypont'
                            });
                        }
                    });
                }
            }

            const ervenyesDobogosok = dobogosok.filter(d => d && d.v);
            if (ervenyesDobogosok.length > 0) {
                ervenyesDobogosok.forEach(d => adKlubErem(d.v, d.hely));
                kategoriaEredmenyek.push({ kategoria: kat, dobogosok: ervenyesDobogosok });
            }
        }

        const klubLista = Object.values(klubPontok).sort((a, b) => (b.pont - a.pont) || (b.arany - a.arany));
        return { kategoriaEredmenyek, klubLista };
    },

    // ========================================================================
    // JELSZÓ-ERŐSSÉG MÉRŐ ÉS BIZTONSÁGI ELLENŐRZŐ (MIN. 8 KARAKTER, SPEC. KARAKTER, SZÁM, BETŰ)
    // ========================================================================
    ertekelJelszoErosseg: function(jelszo) {
        const s = String(jelszo || '');
        const minLen = s.length >= 8;
        const hasLower = /[a-záéíóöőúüű]/.test(s);
        const hasUpper = /[A-ZÁÉÍÓÖŐÚÜŰ]/.test(s);
        const hasCase = hasLower && hasUpper;
        const hasDigit = /\d/.test(s);
        const hasSpecial = /[^A-Za-z0-9ÁÉÍÓÖŐÚÜŰáéíóöőúüű\s]/.test(s);

        let score = 0;
        if (minLen) score++;
        if (hasCase) score++;
        if (hasDigit) score++;
        if (hasSpecial) score++;

        const isValid = minLen && hasSpecial && hasDigit && (hasLower || hasUpper);
        let label = 'Még nincs megadva';
        let color = '#A1A1AA';

        if (s.length > 0) {
            if (score <= 1) {
                label = 'Gyenge (nem elég biztonságos)';
                color = '#990000';
            } else if (score === 2) {
                label = 'Közepes (hiányzó biztonsági feltétel)';
                color = '#D97706';
            } else if (score === 3) {
                label = isValid ? 'Erős (megfelelő jelszó)' : 'Majdnem kész (hiányzó kötelező elem)';
                color = isValid ? '#2563EB' : '#D97706';
            } else {
                label = 'Nagyon erős (Maximális biztonság)';
                color = '#15803D';
            }
        }

        const hianyzoFeltetelek = [];
        if (!minLen) hianyzoFeltetelek.push('legalább 8 karakter');
        if (!hasSpecial) hianyzoFeltetelek.push('legalább 1 speciális karakter (pl. !@#$%&*._-)');
        if (!hasDigit) hianyzoFeltetelek.push('legalább 1 számjegy (0-9)');
        if (!hasLower && !hasUpper) hianyzoFeltetelek.push('legalább 1 betű');

        return {
            minLen,
            hasLower,
            hasUpper,
            hasCase,
            hasDigit,
            hasSpecial,
            score,
            isValid,
            label,
            color,
            hianyzoFeltetelek
        };
    },

    // ========================================================================
    // EDZŐI CSAPAT-SABLON (ÁLLANDÓ EGYESÜLETI VERSENYZŐI KERET)
    // Rögzített (nem módosítható): name, birthDate, birthYear, gender
    // Fejlődő (módosítható): belt (övfokozat), weight (testsúly kg), defaultKata, defaultKumite
    // ========================================================================
    KLUB_SABLON_STORAGE_KEY: 'tatamiKlubSablonok_v1',

    normalizalKlubKulcs: function(klubNev) {
        return String(klubNev || '').trim().toLowerCase();
    },

    lekerOsszesKlubCsapatSablon: function() {
        const raw = this.safeJsonParse(this.KLUB_SABLON_STORAGE_KEY, {});
        return (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
    },

    lekerKlubCsapatSablon: function(klubNev) {
        const kulcs = this.normalizalKlubKulcs(klubNev);
        if (!kulcs) return [];
        const osszes = this.lekerOsszesKlubCsapatSablon();
        const lista = osszes[kulcs];
        return Array.isArray(lista) ? lista : [];
    },

    mentKlubCsapatSablon: function(klubNev, ujLista, szinkronizalSzerverre = true) {
        const kulcs = this.normalizalKlubKulcs(klubNev);
        if (!kulcs) return [];
        const osszes = this.lekerOsszesKlubCsapatSablon();
        const regiLista = Array.isArray(osszes[kulcs]) ? osszes[kulcs] : [];
        const regiMap = new Map();
        for (const r of regiLista) {
            if (r && r.memberId) regiMap.set(String(r.memberId), r);
        }

        const tisztitott = [];
        for (const item of (Array.isArray(ujLista) ? ujLista : [])) {
            if (!item) continue;
            const mId = String(item.memberId || ('mbr_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7)));
            const meglevo = regiMap.get(mId);

            // Ha a versenyző már szerepelt a sablonban, a NEVE, SZÜLETÉSI IDEJE és NEME RÖGZÍTETT (nem írható felül!)
            const nev = meglevo ? meglevo.name : String(item.name || '').trim();
            if (!nev) continue;

            const szulNorm = this.normalizalSzulDatum(meglevo ? (meglevo.birthDate || meglevo.birthYear) : (item.birthDate || item.birthYear || 2010));
            const birthYear = meglevo ? (parseInt(meglevo.birthYear, 10) || szulNorm.birthYear || 2010) : (szulNorm.birthYear || 2010);
            const birthDate = meglevo ? (meglevo.birthDate || (szulNorm.hasFullDate ? szulNorm.birthDate : '')) : (szulNorm.hasFullDate ? szulNorm.birthDate : '');
            const gender = meglevo ? (meglevo.gender || item.gender || 'Férfi') : (item.gender || 'Férfi');

            // Fejlődő adatok (bármikor szabadon módosíthatók: övfokozat, súly, versenyszám preferencia)
            const belt = String(item.belt || (meglevo ? meglevo.belt : '10. kyu') || '10. kyu').trim();
            const weight = Math.max(10, parseInt(item.weight !== undefined ? item.weight : (meglevo ? meglevo.weight : 50), 10) || 50);
            const defaultKata = item.defaultKata !== undefined ? Boolean(item.defaultKata) : (meglevo ? Boolean(meglevo.defaultKata) : true);
            const defaultKumite = item.defaultKumite !== undefined ? Boolean(item.defaultKumite) : (meglevo ? Boolean(meglevo.defaultKumite) : true);
            const defaultAdult = item.defaultAdult !== undefined ? Boolean(item.defaultAdult) : (meglevo ? Boolean(meglevo.defaultAdult) : false);
            const selected = item.selected !== undefined ? Boolean(item.selected) : true;

            tisztitott.push({
                memberId: mId,
                name: nev,
                club: String(klubNev || item.club || '').trim(),
                birthYear,
                birthDate,
                gender,
                belt,
                weight,
                defaultKata,
                defaultKumite,
                defaultAdult,
                selected,
                lockedIdentity: true
            });
        }

        osszes[kulcs] = tisztitott;
        const jsonStr = JSON.stringify(osszes);
        localStorage.setItem(this.KLUB_SABLON_STORAGE_KEY, jsonStr);
        if (szinkronizalSzerverre && typeof this.kuldesLiveMegosztottAllapot === 'function') {
            const delta = {};
            delta[kulcs] = tisztitott;
            this.kuldesLiveMegosztottAllapot(this.KLUB_SABLON_STORAGE_KEY, delta, true);
        }
        return tisztitott;
    },

    hozzadVagyFrissitKlubSablonTag: function(klubNev, tagAdat) {
        const kulcs = this.normalizalKlubKulcs(klubNev);
        if (!kulcs || !tagAdat || !tagAdat.name) return [];
        const lista = this.lekerKlubCsapatSablon(klubNev);
        const tisztaNev = String(tagAdat.name).trim().toLowerCase();
        const szulNorm = this.normalizalSzulDatum(tagAdat.birthDate || tagAdat.birthYear || 2010);

        const idx = lista.findIndex(m =>
            (tagAdat.memberId && String(m.memberId) === String(tagAdat.memberId)) ||
            (String(m.name || '').trim().toLowerCase() === tisztaNev &&
             (Number(m.birthYear) === Number(szulNorm.birthYear) || !m.birthYear))
        );

        if (idx >= 0) {
            // Meglévő sablon-tagnál csak a fejlődő adatok (öv, súly, versenyszámok) frissülnek, a név és születési idő nem!
            if (tagAdat.belt) lista[idx].belt = String(tagAdat.belt).trim();
            if (tagAdat.weight) lista[idx].weight = parseInt(tagAdat.weight, 10) || lista[idx].weight;
            if (tagAdat.defaultKata !== undefined) lista[idx].defaultKata = Boolean(tagAdat.defaultKata);
            if (tagAdat.defaultKumite !== undefined) lista[idx].defaultKumite = Boolean(tagAdat.defaultKumite);
            if (tagAdat.defaultAdult !== undefined) lista[idx].defaultAdult = Boolean(tagAdat.defaultAdult);
            if (tagAdat.selected !== undefined) lista[idx].selected = Boolean(tagAdat.selected);
            if (!lista[idx].birthDate && szulNorm.hasFullDate) lista[idx].birthDate = szulNorm.birthDate;
        } else {
            lista.push({
                memberId: 'mbr_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
                name: String(tagAdat.name).trim(),
                club: String(klubNev).trim(),
                birthYear: szulNorm.birthYear || 2010,
                birthDate: szulNorm.hasFullDate ? szulNorm.birthDate : '',
                gender: tagAdat.gender || 'Férfi',
                belt: String(tagAdat.belt || '10. kyu').trim(),
                weight: parseInt(tagAdat.weight, 10) || 50,
                defaultKata: tagAdat.defaultKata !== undefined ? Boolean(tagAdat.defaultKata) : true,
                defaultKumite: tagAdat.defaultKumite !== undefined ? Boolean(tagAdat.defaultKumite) : true,
                defaultAdult: tagAdat.defaultAdult !== undefined ? Boolean(tagAdat.defaultAdult) : false,
                selected: true,
                lockedIdentity: true
            });
        }

        return this.mentKlubCsapatSablon(klubNev, lista);
    },

    torolKlubSablonTag: function(klubNev, memberId) {
        const lista = this.lekerKlubCsapatSablon(klubNev).filter(m => String(m.memberId) !== String(memberId));
        return this.mentKlubCsapatSablon(klubNev, lista);
    },

    // ========================================================================
    // WEBAUTHN / PASSKEY (FACE ID, UJJLENYOMAT, WINDOWS HELLO) KÉTLÉPCSŐS VÉDELEM
    // ========================================================================
    b64UrlToBuffer: function(b64Url) {
        const str = String(b64Url || '').replace(/-/g, '+').replace(/_/g, '/');
        const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
        const bin = atob(str + pad);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) {
            bytes[i] = bin.charCodeAt(i);
        }
        return bytes.buffer;
    },

    bufferToB64Url: function(buf) {
        const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.length; i++) {
            bin += String.fromCharCode(bytes[i]);
        }
        return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    },

    isWebAuthnSupported: function() {
        return Boolean(
            window.isSecureContext &&
            window.PublicKeyCredential &&
            navigator.credentials &&
            typeof navigator.credentials.create === 'function' &&
            typeof navigator.credentials.get === 'function'
        );
    },

    javasoltEszkozNev: function() {
        const ua = (navigator.userAgent || '').toLowerCase();
        if (/iphone|ipad|ipod/.test(ua)) return 'iPhone / iPad (Face ID / Touch ID)';
        if (/android/.test(ua)) return 'Android (Ujjlenyomat / Arcfelismerés)';
        if (/macintosh|mac os x/.test(ua)) return 'Mac (Touch ID)';
        if (/windows/.test(ua)) return 'Windows Hello (PIN / Biometria)';
        return 'Biometrikus eszköz (Passkey)';
    },

    preparaWebAuthnCreationOptions: function(pk) {
        const out = Object.assign({}, pk);
        out.challenge = this.b64UrlToBuffer(pk.challenge);
        if (pk.user && pk.user.id) {
            out.user = Object.assign({}, pk.user, { id: this.b64UrlToBuffer(pk.user.id) });
        }
        if (Array.isArray(pk.excludeCredentials)) {
            out.excludeCredentials = pk.excludeCredentials.map(c => Object.assign({}, c, {
                id: this.b64UrlToBuffer(c.id)
            }));
        }
        return out;
    },

    preparaWebAuthnRequestOptions: function(pk) {
        const out = Object.assign({}, pk);
        out.challenge = this.b64UrlToBuffer(pk.challenge);
        if (Array.isArray(pk.allowCredentials)) {
            out.allowCredentials = pk.allowCredentials.map(c => Object.assign({}, c, {
                id: this.b64UrlToBuffer(c.id)
            }));
        }
        return out;
    },

    formatWebAuthnError: function(err) {
        const name = (err && err.name) ? String(err.name) : '';
        if (name === 'NotAllowedError') {
            return 'A biometrikus azonosítás megszakítva vagy túllépte az időkorlátot.';
        }
        if (name === 'InvalidStateError') {
            return 'Ez a biometrikus eszköz már párosítva van ehhez a fiókhoz!';
        }
        if (name === 'SecurityError') {
            return 'Biztonsági hiba: a Face ID / ujjlenyomat csak HTTPS címen (pl. tatamimaster.hu) működik.';
        }
        return (err && err.message) ? err.message : 'Ismeretlen biometrikus hiba.';
    },

    _webAuthnApiFetch: async function(path, method = 'GET', bodyObj = null) {
        const opts = {
            method,
            headers: this.epitsAuthHeaders(bodyObj ? { 'Content-Type': 'application/json' } : {})
        };
        if (bodyObj !== null) {
            opts.body = JSON.stringify(bodyObj);
        }
        const res = await fetch(this.API_URL + '/' + path, opts);
        let data = {};
        try { data = await res.json(); } catch (e) {}
        return { ok: res.ok, status: res.status, data };
    },

    nyitKetlepcsosBiztonsagModal: async function() {
        const user = this.lekerBejelentkezes();
        if (!user || !this.lekerAuthToken()) {
            this.toast('A biometrikus védelem beállításához jelentkezz be!', 'figyelem');
            return;
        }
        const role = String(user.role || '').toUpperCase();
        if (role !== 'ADMIN' && role !== 'COACH') {
            this.toast('Bírói (tatami) fiókoknál a közös gépes váltás miatt a 2FA nem engedélyezett.', 'figyelem');
            return;
        }

        let modal = document.getElementById('tmWebAuthnModal');
        if (modal) modal.remove();

        modal = document.createElement('div');
        modal.id = 'tmWebAuthnModal';
        modal.style.cssText = 'position:fixed;inset:0;background:rgba(24,24,27,0.84);z-index:10020;display:flex;align-items:flex-start;justify-content:center;padding:20px;overflow-y:auto;';
        modal.innerHTML = `
            <div style="background:#FAF8F5;width:100%;max-width:680px;border-radius:14px;padding:24px;box-shadow:0 24px 60px rgba(0,0,0,0.45);border:2px solid #18181B;color:#18181B;margin-top:20px;">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;padding-bottom:14px;border-bottom:1px solid #E4E0D7;margin-bottom:16px;">
                    <div style="display:flex;align-items:center;gap:10px;">
                        ${this.icon('fingerprint', 24)}
                        <div>
                            <strong style="font-size:1.12rem;display:block;">Kétlépcsős Azonosítás &amp; Face ID / Ujjlenyomat</strong>
                            <span style="font-size:0.82rem;color:#52525B;">${this.escapeHtml(user.displayName || user.username)} (${role === 'ADMIN' ? 'Adminisztrátor' : 'Klubedző'})</span>
                        </div>
                    </div>
                    <button type="button" class="btn btn-outline" onclick="document.getElementById('tmWebAuthnModal').remove()">
                        ${this.icon('x', 15)} Bezárás
                    </button>
                </div>
                <div id="tmWebAuthnModalBody" style="font-size:0.9rem;color:#52525B;">Állapot betöltése...</div>
            </div>
        `;
        document.body.appendChild(modal);
        await this._frissitWebAuthnModalTartalom();
    },

    _frissitWebAuthnModalTartalom: async function(ujHelyreallitoKodok = null) {
        const bodyEl = document.getElementById('tmWebAuthnModalBody');
        if (!bodyEl) return;

        const res = await this._webAuthnApiFetch('WebAuthn/status', 'GET');
        if (!res.ok) {
            bodyEl.innerHTML = `<div style="color:#990000;font-weight:700;">${this.escapeHtml(res.data.error || 'Nem sikerült betölteni a biztonsági beállításokat.')}</div>`;
            return;
        }

        const st = res.data;
        const user = this.lekerBejelentkezes();
        if (user) {
            user.twoFactorEnabled = Boolean(st.twoFactorEnabled);
            user.passkeyCount = Array.isArray(st.credentials) ? st.credentials.length : 0;
            this.mentBejelentkezes(user);
        }

        const webauthnSupported = this.isWebAuthnSupported();
        const creds = Array.isArray(st.credentials) ? st.credentials : [];
        const esc = (s) => this.escapeHtml(s || '');

        const hasAny2faMethod = creds.length > 0 || Boolean(st.totpEnabled);
        const statusBadge = hasAny2faMethod
            ? `<span style="background:#15803D;color:#FFFFFF;padding:4px 10px;border-radius:6px;font-size:0.78rem;font-weight:800;">AKTÍV (${creds.length > 0 && st.totpEnabled ? 'Face ID / Passkey + 6 jegyű kód' : (st.totpEnabled ? 'Gépi / 6 jegyű hitelesítő kód' : 'Face ID / Ujjlenyomat / Windows Hello')} + jelszavas belépés is engedélyezve)</span>`
            : `<span style="background:#FAF5F5;color:#990000;border:1px solid #990000;padding:4px 10px;border-radius:6px;font-size:0.78rem;font-weight:800;">MÉG NINCS BEÁLLÍTVA</span>`;

        const recoveryBox = Array.isArray(ujHelyreallitoKodok) && ujHelyreallitoKodok.length > 0
            ? `<div style="background:#FFFFFF;border:2px solid #990000;border-radius:10px;padding:14px 16px;margin-bottom:16px;">
                <div style="font-weight:800;color:#990000;margin-bottom:6px;display:flex;align-items:center;gap:6px;">
                    ${this.icon('key', 16)} Vészhelyzeti Helyreállító Kódok (Mentsd el biztonságos helyre!)
                </div>
                <p style="font-size:0.82rem;color:#3F3F46;margin:0 0 10px 0;">
                    Ha lemerül vagy elveszik a telefonod, ezekkel az <strong>egyszer használatos</strong> kódokkal tudsz belépni. Bezárás után többé nem jelennek meg!
                </p>
                <div id="tmRecoveryCodesGrid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;font-family:monospace;font-size:0.95rem;font-weight:800;margin-bottom:10px;">
                    ${ujHelyreallitoKodok.map(c => `<div style="background:#FAF8F5;border:1px solid #CFC9BC;padding:6px 8px;border-radius:6px;text-align:center;">${esc(c)}</div>`).join('')}
                </div>
                <button type="button" class="btn btn-outline" style="padding:6px 12px;font-size:0.8rem;" onclick="navigator.clipboard && navigator.clipboard.writeText('${ujHelyreallitoKodok.join('\\n')}'); TatamiMaster.toast('Helyreállító kódok vágólapra másolva!');">
                    ${this.icon('clipboard', 14)} Kódok másolása vágólapra
                </button>
               </div>`
            : '';

        const deviceListHtml = creds.length === 0
            ? `<div style="color:#71717A;font-size:0.84rem;padding:10px 0;">Még nincs párosított Face ID / ujjlenyomat / Windows Hello eszköz.</div>`
            : creds.map(c => `
                <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 12px;background:#FAF8F5;border:1px solid #E4E0D7;border-radius:8px;margin-bottom:8px;">
                    <div>
                        <div style="font-weight:800;color:#18181B;font-size:0.9rem;">${this.icon('smartphone', 15)} ${esc(c.deviceName)}</div>
                        <div style="font-size:0.76rem;color:#52525B;">Párosítva: ${esc(c.createdAt)} &bull; Utoljára használva: ${esc(c.lastUsedAt)}</div>
                    </div>
                    <button type="button" class="btn btn-danger" style="padding:6px 10px;font-size:0.78rem;" onclick="TatamiMaster.torolBiometrikusEszkoz(${Number(c.id)})">
                        ${this.icon('trash', 13)} Törlés
                    </button>
                </div>
            `).join('');

        const pairUnsupportedNote = !webauthnSupported
            ? `<div style="background:#FEF3C7;border:1px solid #F59E0B;color:#92400E;padding:10px 12px;border-radius:8px;font-size:0.82rem;margin-bottom:12px;">
                A jelenlegi böngésző vagy kapcsolat nem támogatja a WebAuthn biometriát. Használd az élő <strong>https://tatamimaster.hu</strong> címet modern iPhone Safari / Android Chrome / Windows böngészőből!
               </div>`
            : '';

        bodyEl.innerHTML = `
            <div style="background:#FFFFFF;border:1px solid #E4E0D7;border-radius:10px;padding:14px 16px;margin-bottom:14px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
                <div>
                    <div style="font-size:0.8rem;font-weight:700;color:#52525B;margin-bottom:4px;">Jelenlegi védelmi állapot:</div>
                    <div>${statusBadge}</div>
                </div>
                ${hasAny2faMethod ? `
                    <button type="button" class="btn ${st.twoFactorEnabled ? 'btn-outline' : 'btn-outline-green'}" style="padding:7px 12px;font-size:0.82rem;" onclick="TatamiMaster.kapcsolKetlepcsosVedelmet(${!st.twoFactorEnabled})">
                        ${st.twoFactorEnabled ? '2. lépés szüneteltetése' : 'Kétlépcsős belépés bekapcsolása'}
                    </button>
                ` : ''}
            </div>

            ${recoveryBox}

            <!-- GÉPI ÉS HITELESÍTŐ ALKALMAZÁS (6 JEGYŰ KÓD) BLOKK -->
            <div style="background:#FFFFFF;border:1.5px solid ${st.totpEnabled ? '#15803D' : '#18181B'};border-radius:10px;padding:16px;margin-bottom:14px;">
                <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:8px;">
                    <div style="font-weight:800;color:#18181B;display:flex;align-items:center;gap:6px;">
                        ${this.icon('key', 16)} Gépi &amp; Hitelesítő Alkalmazás 2FA (6 jegyű kód)
                    </div>
                    ${st.totpEnabled
                        ? `<span style="background:#DCFCE7;color:#166534;padding:3px 9px;border-radius:5px;font-size:0.74rem;font-weight:800;">BEKAPCSOLVA</span>`
                        : `<span style="background:#F3F0EA;color:#52525B;padding:3px 9px;border-radius:5px;font-size:0.74rem;font-weight:700;">Minden gépen működik</span>`}
                </div>
                <p style="font-size:0.82rem;color:#52525B;margin:0 0 10px 0;">
                    Ujjlenyomat-olvasó nélküli asztali gépen is működik: bármilyen telefonos vagy gépi hitelesítővel (<strong>iPhone Jelszavak, Google Authenticator, Microsoft Authenticator</strong>).
                </p>
                ${st.totpEnabled ? `
                    <button type="button" class="btn btn-danger" style="padding:7px 12px;font-size:0.8rem;" onclick="TatamiMaster.kikapcsolTotpVedelmet()">
                        ${this.icon('trash', 13)} 6 jegyű hitelesítő kód kikapcsolása
                    </button>
                ` : `
                    <div id="tmTotpSetupStartBox">
                        <label for="tmTotpInitPwd" style="display:block;font-size:0.78rem;font-weight:700;color:#27272A;margin-bottom:4px;">Jelenlegi jelszavad a QR-kód létrehozásához *</label>
                        <div style="display:flex;gap:8px;flex-wrap:wrap;">
                            <input type="password" id="tmTotpInitPwd" class="input-field" style="flex:1;min-width:180px;" placeholder="Add meg a jelszavad">
                            <button type="button" class="btn btn-outline-green" style="padding:8px 14px;font-weight:800;" onclick="TatamiMaster.inditTotpBeallitas()">
                                QR-kód / Kulcs létrehozása
                            </button>
                        </div>
                        <div id="tmTotpSetupError" style="display:none;color:#990000;font-weight:700;font-size:0.82rem;margin-top:8px;"></div>
                    </div>
                    <div id="tmTotpQrStepBox" style="display:none;margin-top:12px;padding-top:12px;border-top:1px solid #E4E0D7;"></div>
                `}
            </div>

            <div style="background:#FFFFFF;border:1px solid #E4E0D7;border-radius:10px;padding:14px 16px;margin-bottom:14px;">
                <div style="font-weight:800;color:#18181B;margin-bottom:10px;">Párosított biometrikus eszközök (${creds.length})</div>
                ${deviceListHtml}
                ${hasAny2faMethod ? `
                    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-top:10px;padding-top:10px;border-top:1px solid #E4E0D7;">
                        <span style="font-size:0.8rem;color:#52525B;">Megmaradt helyreállító kódok: <strong>${Number(st.remainingRecoveryCodes || 0)} db</strong></span>
                        <button type="button" class="btn btn-outline" style="padding:6px 12px;font-size:0.78rem;" onclick="TatamiMaster.ujrageneralHelyreallitoKodok()">
                            ${this.icon('refresh', 13)} Új vészhelyzeti kódok generálása
                        </button>
                    </div>
                ` : ''}
            </div>

            <div style="background:#FFFFFF;border:1.5px solid #18181B;border-radius:10px;padding:16px;">
                <div style="font-weight:800;color:#18181B;margin-bottom:6px;display:flex;align-items:center;gap:6px;">
                    ${this.icon('plus', 16)} Új Face ID / Ujjlenyomat / Windows Hello (Passkey) párosítása
                </div>
                <p style="font-size:0.8rem;color:#52525B;margin:0 0 10px 0;">
                    Asztali gépen használhatod a <strong>Windows Hello (PIN / Arc / Ujjlenyomat)</strong> funkciót, vagy a böngésző felugró <em>„Másik eszköz / QR-kód”</em> opciójával az iPhone Face ID-dat is!
                </p>
                ${pairUnsupportedNote}
                <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:10px;margin-bottom:10px;">
                    <div>
                        <label for="tmWebAuthnDeviceName" style="display:block;font-size:0.78rem;font-weight:700;color:#27272A;margin-bottom:4px;">Eszköz megnevezése</label>
                        <input type="text" id="tmWebAuthnDeviceName" class="input-field" style="width:100%;" value="${esc(this.javasoltEszkozNev())}" maxlength="120">
                    </div>
                    <div>
                        <label for="tmWebAuthnCurrentPwd" style="display:block;font-size:0.78rem;font-weight:700;color:#27272A;margin-bottom:4px;">Jelenlegi jelszavad (megerősítéshez) *</label>
                        <input type="password" id="tmWebAuthnCurrentPwd" class="input-field" style="width:100%;" placeholder="Add meg a jelszavad">
                    </div>
                </div>
                <div id="tmWebAuthnModalError" style="display:none;color:#990000;font-weight:700;font-size:0.84rem;margin-bottom:10px;"></div>
                <button type="button" class="btn btn-outline-green" style="width:100%;padding:10px 14px;font-weight:800;" ${webauthnSupported ? '' : 'disabled'} onclick="TatamiMaster.parositUjBiometrikusEszkoz()">
                    ${this.icon('fingerprint', 16)} Face ID / Ujjlenyomat párosítása most
                </button>
            </div>
        `;
    },

    parositUjBiometrikusEszkoz: async function() {
        const pwdEl = document.getElementById('tmWebAuthnCurrentPwd');
        const nameEl = document.getElementById('tmWebAuthnDeviceName');
        const errEl = document.getElementById('tmWebAuthnModalError');
        if (errEl) { errEl.style.display = 'none'; errEl.textContent = ''; }

        const currentPassword = pwdEl ? pwdEl.value : '';
        const deviceName = (nameEl ? nameEl.value : '').trim() || this.javasoltEszkozNev();
        if (!currentPassword) {
            if (errEl) {
                errEl.textContent = 'Add meg a jelenlegi jelszavadat az eszköz párosításához!';
                errEl.style.display = 'block';
            }
            return;
        }

        const optRes = await this._webAuthnApiFetch('WebAuthn/register/options', 'POST', { currentPassword });
        if (!optRes.ok) {
            if (errEl) {
                errEl.textContent = optRes.data.error || 'Nem sikerült elindítani a párosítást.';
                errEl.style.display = 'block';
            }
            return;
        }

        try {
            const publicKey = this.preparaWebAuthnCreationOptions(optRes.data.publicKey);
            const cred = await navigator.credentials.create({ publicKey });
            if (!cred || !cred.response) {
                throw new Error('Nem érkezett válasz a biometrikus érzékelőtől.');
            }

            const transports = typeof cred.response.getTransports === 'function'
                ? cred.response.getTransports()
                : ['internal'];

            const verifyRes = await this._webAuthnApiFetch('WebAuthn/register/verify', 'POST', {
                challengeId: optRes.data.challengeId,
                deviceName,
                clientDataJson: this.bufferToB64Url(cred.response.clientDataJSON),
                attestationObject: this.bufferToB64Url(cred.response.attestationObject),
                transports
            });

            if (!verifyRes.ok) {
                if (errEl) {
                    errEl.textContent = verifyRes.data.error || 'A biometrikus kulcs mentése sikertelen.';
                    errEl.style.display = 'block';
                }
                return;
            }

            this.toast(`Biometrikus eszköz (${deviceName}) sikeresen párosítva!`);
            await this._frissitWebAuthnModalTartalom(verifyRes.data.recoveryCodes || null);
            if (typeof frissitAdmin2faBanner === 'function') frissitAdmin2faBanner();
        } catch (err) {
            if (errEl) {
                errEl.textContent = this.formatWebAuthnError(err);
                errEl.style.display = 'block';
            }
        }
    },

    _bekerJelszoModalbanVagyPrompt: function(uzenet) {
        const pwdEl = document.getElementById('tmWebAuthnCurrentPwd');
        if (pwdEl && pwdEl.value) return pwdEl.value;
        return window.prompt(uzenet);
    },

    torolBiometrikusEszkoz: async function(credId) {
        const currentPassword = this._bekerJelszoModalbanVagyPrompt('Add meg a jelenlegi jelszavadat az eszköz törléséhez:');
        if (!currentPassword) return;
        const res = await this._webAuthnApiFetch(`WebAuthn/credentials/${credId}/delete`, 'POST', { currentPassword });
        if (!res.ok) {
            this.toast(res.data.error || 'Nem sikerült törölni az eszközt.', 'hiba');
            return;
        }
        this.toast('Biometrikus eszköz eltávolítva.');
        await this._frissitWebAuthnModalTartalom();
        if (typeof frissitAdmin2faBanner === 'function') frissitAdmin2faBanner();
    },

    kapcsolKetlepcsosVedelmet: async function(enabled) {
        const currentPassword = this._bekerJelszoModalbanVagyPrompt(
            enabled ? 'Add meg a jelszavadat a kétlépcsős védelem bekapcsolásához:' : 'Add meg a jelszavadat a kétlépcsős védelem szüneteltetéséhez:'
        );
        if (!currentPassword) return;
        const res = await this._webAuthnApiFetch('WebAuthn/toggle-2fa', 'POST', { enabled, currentPassword });
        if (!res.ok) {
            this.toast(res.data.error || 'Nem sikerült módosítani a 2FA állapotot.', 'hiba');
            return;
        }
        this.toast(res.data.twoFactorEnabled ? 'Kétlépcsős védelem AKTIVÁLVA!' : 'Kétlépcsős lépés kikapcsolva (Passkey továbbra is aktív).');
        await this._frissitWebAuthnModalTartalom();
        if (typeof frissitAdmin2faBanner === 'function') frissitAdmin2faBanner();
    },

    ujrageneralHelyreallitoKodok: async function() {
        const currentPassword = this._bekerJelszoModalbanVagyPrompt('Add meg a jelszavadat új vészhelyzeti kódok generálásához (a régiek érvénytelenné válnak):');
        if (!currentPassword) return;
        const res = await this._webAuthnApiFetch('WebAuthn/recovery-codes/regenerate', 'POST', { currentPassword });
        if (!res.ok) {
            this.toast(res.data.error || 'Nem sikerült új kódokat generálni.', 'hiba');
            return;
        }
        this.toast('Új vészhelyzeti helyreállító kódok elkészültek!');
        await this._frissitWebAuthnModalTartalom(res.data.recoveryCodes || []);
    },

    inditTotpBeallitas: async function() {
        const pwdEl = document.getElementById('tmTotpInitPwd');
        const altPwdEl = document.getElementById('tmWebAuthnCurrentPwd');
        const errEl = document.getElementById('tmTotpSetupError');
        const qrBox = document.getElementById('tmTotpQrStepBox');
        if (errEl) { errEl.style.display = 'none'; errEl.textContent = ''; }

        const currentPassword = (pwdEl && pwdEl.value) || (altPwdEl && altPwdEl.value) || '';
        if (!currentPassword) {
            if (errEl) {
                errEl.textContent = 'Add meg a jelenlegi jelszavadat!';
                errEl.style.display = 'block';
            }
            return;
        }

        const res = await this._webAuthnApiFetch('WebAuthn/totp/setup', 'POST', { currentPassword });
        if (!res.ok || !res.data.otpauthUri) {
            if (errEl) {
                errEl.textContent = (res.data && res.data.error) || 'Nem sikerült elindítani a QR-kódos 2FA beállítást.';
                errEl.style.display = 'block';
            }
            return;
        }

        const startBox = document.getElementById('tmTotpSetupStartBox');
        if (startBox) startBox.style.display = 'none';
        if (!qrBox) return;

        const qrSvg = this.generalQrSvg(res.data.otpauthUri, 190);
        const secretClean = this.escapeHtml(res.data.secret || '');
        qrBox.style.display = 'block';
        qrBox.innerHTML = `
            <div style="display:flex;gap:16px;align-items:center;flex-wrap:wrap;margin-bottom:12px;">
                <div style="background:#FFFFFF;border:1px solid #CFC9BC;border-radius:8px;padding:8px;flex-shrink:0;">
                    ${qrSvg}
                </div>
                <div style="flex:1;min-width:210px;">
                    <div style="font-weight:800;color:#18181B;margin-bottom:6px;">1. Olvasd be a QR-kódot a telefonoddal</div>
                    <div style="font-size:0.82rem;color:#3F3F46;line-height:1.45;margin-bottom:8px;">
                        iPhone-on elég a sima <strong>Kamera</strong> vagy a <strong>Jelszavak</strong> app; Androidon a <strong>Google Authenticator</strong> / <strong>Microsoft Authenticator</strong>.
                    </div>
                    <div style="font-size:0.76rem;color:#52525B;margin-bottom:4px;">Vagy írd be kézzel a titkos kulcsot:</div>
                    <div style="font-family:monospace;font-size:0.86rem;font-weight:800;background:#FAF8F5;border:1px solid #CFC9BC;padding:6px 8px;border-radius:6px;word-break:break-all;">${secretClean}</div>
                </div>
            </div>
            <div>
                <label for="tmTotpConfirmCodeInput" style="display:block;font-size:0.8rem;font-weight:800;color:#18181B;margin-bottom:4px;">2. Írd be az appban megjelenő 6 jegyű kódot a bekapcsoláshoz:</label>
                <div style="display:flex;gap:8px;flex-wrap:wrap;">
                    <input type="text" id="tmTotpConfirmCodeInput" inputmode="numeric" autocomplete="one-time-code" maxlength="10" class="input-field" style="flex:1;min-width:160px;font-family:monospace;font-size:1.1rem;font-weight:800;letter-spacing:3px;text-align:center;" placeholder="123456">
                    <button type="button" class="btn btn-outline-green" style="padding:9px 16px;font-weight:800;" onclick="TatamiMaster.megerositTotpBeallitas()">
                        Aktiválás
                    </button>
                </div>
                <div id="tmTotpConfirmError" style="display:none;color:#990000;font-weight:700;font-size:0.82rem;margin-top:8px;"></div>
            </div>
        `;
        const codeInp = document.getElementById('tmTotpConfirmCodeInput');
        if (codeInp) codeInp.focus();
    },

    megerositTotpBeallitas: async function() {
        const inp = document.getElementById('tmTotpConfirmCodeInput');
        const errEl = document.getElementById('tmTotpConfirmError');
        if (errEl) { errEl.style.display = 'none'; errEl.textContent = ''; }
        const code = (inp ? inp.value : '').trim();
        if (!code) {
            if (errEl) {
                errEl.textContent = 'Írd be a 6 jegyű kódot!';
                errEl.style.display = 'block';
            }
            return;
        }
        const res = await this._webAuthnApiFetch('WebAuthn/totp/verify-setup', 'POST', { code });
        if (!res.ok) {
            if (errEl) {
                errEl.textContent = (res.data && res.data.error) || 'Hibás kód!';
                errEl.style.display = 'block';
            }
            return;
        }
        this.toast('Gépi / Hitelesítő alkalmazás 2FA sikeresen aktiválva!');
        await this._frissitWebAuthnModalTartalom(res.data.recoveryCodes || null);
        if (typeof frissitAdmin2faBanner === 'function') frissitAdmin2faBanner();
    },

    kikapcsolTotpVedelmet: async function() {
        const currentPassword = this._bekerJelszoModalbanVagyPrompt('Add meg a jelenlegi jelszavadat a 6 jegyű hitelesítő kód kikapcsolásához:');
        if (!currentPassword) return;
        const res = await this._webAuthnApiFetch('WebAuthn/totp/disable', 'POST', { currentPassword });
        if (!res.ok) {
            this.toast((res.data && res.data.error) || 'Nem sikerült kikapcsolni a hitelesítő kódot.', 'hiba');
            return;
        }
        this.toast('6 jegyű hitelesítő alkalmazás kikapcsolva.');
        await this._frissitWebAuthnModalTartalom();
        if (typeof frissitAdmin2faBanner === 'function') frissitAdmin2faBanner();
    }
};

window.TatamiMaster = TatamiMaster;
TatamiMaster.initVersenyKontextus();
TatamiMaster.injectDesignSystem();
TatamiMaster.ellenorizJogosultsag();
(function() {
    const p = (window.location.pathname || '').toLowerCase();
    const isStaticLegalPage = p.endsWith('/jogi.html') || Boolean(document.body && document.body.dataset && document.body.dataset.staticPage === '1');
    if (!isStaticLegalPage) {
        TatamiMaster.initLiveSync();
    }
})();
window.alert = function(msg) { TatamiMaster.toast(msg); };
