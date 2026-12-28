let audVersenyek = [];
let audVersenyzok = [];
let audKategoriak = [];
let audNevezesek = [];
let audTatamik = [];
let audMeccsek = [];

let utolsoSzolitasAllapotMap = {}; // Kulcs: "compId_matchId" -> "MOST" | "FELKESZUL"
let audFrissitesIdozito = null;

window.onload = function() {
    ellenorizEdzoiMod();
    audienceAdatokBetoltese();

    // Valós idejű frissítés: ha a bírói pultnál változik az óra / pontszám / hosszabbítás, azonnal újrarajzoljuk a kártyákat!
    TatamiMaster.on('liveTatamiFrissult', function() {
        rajzolTatamiKartyak();
        frissitMikorKuzdokPanel();
    });

    // Ha bármelyik gépen új nevezés, sorsolás, továbbjutás vagy meccslezárás történik, késleltetés nélkül frissítünk!
    TatamiMaster.on('liveAdatValtozott', function() {
        if (audFrissitesIdozito) clearTimeout(audFrissitesIdozito);
        audFrissitesIdozito = setTimeout(() => {
            audienceAdatokBetoltese();
        }, 220);
    });

    // Biztonsági háttérfrissítés 5 másodpercenként csak akkor, ha megszakadt az élő SSE kapcsolat és látható a fül
    setInterval(() => {
        if (!TatamiMaster._liveConnected && document.visibilityState !== 'hidden') {
            audienceAdatokBetoltese();
        }
    }, 5000);

    // Azonnali frissítés, amikor a néző / edző visszatér a fülre vagy feloldja a telefonját
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            audienceAdatokBetoltese();
        }
    });
};

function lekerKovetettVersenyzoIdk() {
    const vId = TatamiMaster.lekerAktualisVersenyId();
    const tomb = TatamiMaster.safeJsonParse('tatamiKovetettVersenyzok_' + vId, []);
    return Array.isArray(tomb) ? tomb.map(x => parseInt(x)).filter(Boolean) : [];
}

function mentKovetettVersenyzoIdk(idTomb) {
    const vId = TatamiMaster.lekerAktualisVersenyId();
    const egyedi = [...new Set(idTomb.map(x => parseInt(x)).filter(Boolean))];
    localStorage.setItem('tatamiKovetettVersenyzok_' + vId, JSON.stringify(egyedi));
}

function toggleVersenyzoKovetes(compId) {
    const id = parseInt(compId);
    if (!id) return;
    let lista = lekerKovetettVersenyzoIdk();
    const vObj = audVersenyzok.find(v => v.id === id);
    const nev = vObj ? vObj.name : ('#' + id);

    if (lista.includes(id)) {
        lista = lista.filter(x => x !== id);
        mentKovetettVersenyzoIdk(lista);
        TatamiMaster.toast(`${nev} eltávolítva a követett versenyzők közül.`, "figyelem");
    } else {
        lista.push(id);
        mentKovetettVersenyzoIdk(lista);
        TatamiMaster.toast(`${nev} kitűzve a követett versenyzők közé!`);
    }
    frissitMikorKuzdokPanel();
}

let aktivMikorKuzdokKlub = '';
let coachKatManualOverride = false;
let audKlubNevekCache = [];
let coachPublicityConsentAccepted = false;

function beallitCoachNyilvanossagNyilatkozat(checked) {
    coachPublicityConsentAccepted = Boolean(checked);
    document.querySelectorAll('.coach-publicity-consent-cb').forEach(cb => {
        cb.checked = coachPublicityConsentAccepted;
    });
    if (coachPublicityConsentAccepted) {
        document.querySelectorAll('.coach-publicity-consent-box').forEach(box => {
            box.classList.remove('error');
        });
    }
    frissitCoachNyilvanossagGombok();
}

function frissitCoachNyilvanossagGombok() {
    const lezarva = TatamiMaster.isNevezesLezarva();
    const engedelyezett = !lezarva && coachPublicityConsentAccepted;
    const tip = lezarva
        ? 'A nevezés lezárult.'
        : (coachPublicityConsentAccepted
            ? ''
            : 'A nevezéshez pipáld be a fenti versenyzői (16 év alattiaknál szülői/törvényes képviselői) nyilvánossági nyilatkozatot!');
    ['btnCoachSablonNevez', 'btnCoachUjVersenyzoNevez', 'btnCoachTeamKataNevez', 'btnCoachMeglevoNevez'].forEach(id => {
        const btn = document.getElementById(id);
        if (!btn) return;
        btn.disabled = !engedelyezett;
        btn.title = tip;
    });
}

function ellenorizCoachNyilvanossagNyilatkozat() {
    if (coachPublicityConsentAccepted) return true;
    document.querySelectorAll('.coach-publicity-consent-box').forEach(box => {
        box.classList.add('error');
    });
    TatamiMaster.toast('A nevezéshez kötelező bepipálni a versenyzői (16 év alatti kiskorúak esetén a törvényes képviselői/szülői) nyilvánossági hozzájárulási nyilatkozatot!', 'figyelem');
    return false;
}

function toggleEdzoiNevezesPanelBody() {
    const body = document.getElementById('edzoiNevezesPanelBody');
    const btn = document.getElementById('btnToggleEdzoiPanel');
    if (!body) return;
    const hidden = body.style.display === 'none';
    body.style.display = hidden ? 'block' : 'none';
    if (btn) btn.textContent = hidden ? 'Elrejtés' : 'Lenyitás';
}

function torolMikorKuzdokKereso() {
    const inp = document.getElementById('mikorKuzdokKereso');
    if (inp) inp.value = '';
    aktivMikorKuzdokKlub = '';
    frissitMikorKuzdokPanel();
}

function toggleMikorKuzdokGyorsKlub(klubNev) {
    aktivMikorKuzdokKlub = (aktivMikorKuzdokKlub === klubNev) ? '' : klubNev;
    const inp = document.getElementById('mikorKuzdokKereso');
    if (inp) inp.value = '';
    frissitMikorKuzdokPanel();
}

function ugorjVersenyzoIdobecslore(compId) {
    const id = parseInt(compId);
    if (!id) return;
    const lista = lekerKovetettVersenyzoIdk();
    if (!lista.includes(id)) {
        lista.push(id);
        mentKovetettVersenyzoIdk(lista);
    }
    const v = audVersenyzok.find(x => x.id === id);
    const inp = document.getElementById('mikorKuzdokKereso');
    if (inp && v) inp.value = v.name;
    frissitMikorKuzdokPanel();
    const card = document.getElementById('mikorKuzdokCard');
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function frissitEdzoiNevezesZarolasUI() {
    const aktId = TatamiMaster.lekerAktualisVersenyId();
    const lezarva = TatamiMaster.isNevezesLezarva(aktId);
    const beallitas = TatamiMaster.lekerVersenyBeallitas(aktId);
    const hataridoStr = beallitas && beallitas.registrationDeadline ? TatamiMaster.formazNevezesiHatarido(beallitas.registrationDeadline) : '';
    const hataridoLejart = TatamiMaster.isNevezesiHataridoLejart(aktId);

    const banner = document.getElementById('edzoiNevezesZarvaBanner');
    const urlapok = document.getElementById('edzoiNevezesUrlapok');
    const statusBadge = document.getElementById('edzoiNevezesStatusBadge');

    if (banner) {
        banner.style.display = lezarva ? 'flex' : 'none';
    }
    if (statusBadge) {
        const hataridoPill = hataridoStr
            ? `<span style="background:#FAF8F5;border:1px solid ${hataridoLejart ? '#990000' : '#CFC9BC'};color:${hataridoLejart ? '#990000' : '#18181B'};padding:5px 10px;border-radius:6px;font-size:0.78rem;font-weight:700;margin-right:6px;">Határidő: ${TatamiMaster.escapeHtml(hataridoStr)}${hataridoLejart ? ' (LEJÁRT)' : ''}</span>`
            : '';
        statusBadge.innerHTML = hataridoPill + (lezarva
            ? `<span style="background:#990000;color:#FAF8F5;padding:5px 12px;border-radius:6px;font-size:0.82rem;font-weight:700;display:inline-flex;align-items:center;gap:6px;">${TatamiMaster.icon('lock', 14)} NEVEZÉS LEZÁRVA</span>`
            : `<span style="background:#18181B;color:#FAF8F5;padding:5px 12px;border-radius:6px;font-size:0.82rem;font-weight:700;display:inline-flex;align-items:center;gap:6px;">${TatamiMaster.icon('unlock', 14)} NEVEZÉS NYITVA</span>`);
    }
    if (urlapok) {
        urlapok.style.opacity = '1';
        urlapok.style.pointerEvents = 'auto';
        ['coachCsapatSablonBox', 'coachEgyeniNevezesBox', 'coachTeamKataBox', 'coachUtolagosNevezesBox'].forEach(boxId => {
            const box = document.getElementById(boxId);
            if (!box) return;
            box.style.opacity = lezarva ? '0.45' : '1';
            box.style.pointerEvents = lezarva ? 'none' : 'auto';
            box.querySelectorAll('input, select, button').forEach(el => {
                el.disabled = lezarva;
            });
        });
        const benevBox = document.getElementById('coachBenevezettekBox');
        if (benevBox) {
            benevBox.style.opacity = '1';
            benevBox.style.pointerEvents = 'auto';
            benevBox.querySelectorAll('button').forEach(btn => {
                btn.disabled = lezarva;
            });
        }
        frissitCoachNyilvanossagGombok();
    }
}

function ellenorizEdzoiMod() {
    const user = TatamiMaster.lekerBejelentkezes();
    const edzoPanel = document.getElementById('edzoiNevezesPanel');
    const badge = document.getElementById('loggedCoachBadge');
    const headerSub = document.getElementById('audienceHeaderSub');
    const loginBtn = document.getElementById('audienceLoginBtn');
    const regBtn = document.getElementById('audienceRegisterBtn');
    const logoutBtn = document.getElementById('audienceLogoutBtn');
    const adminBtn = document.getElementById('audienceAdminBtn');
    const securityBtn = document.getElementById('audienceSecurityBtn');

    if (user && user.role) {
        const r = user.role.toUpperCase();
        if (loginBtn) loginBtn.style.display = 'none';
        if (regBtn) regBtn.style.display = 'none';
        if (logoutBtn) logoutBtn.style.display = 'inline-flex';
        if (adminBtn) adminBtn.style.display = r === 'ADMIN' ? 'inline-flex' : 'none';
        if (securityBtn) securityBtn.style.display = (r === 'ADMIN' || r === 'COACH' || r === 'EDZO') ? 'inline-flex' : 'none';

        if (r === 'COACH' || r === 'EDZO' || r === 'ADMIN') {
            if (edzoPanel) edzoPanel.style.display = 'block';
            if (badge) {
                badge.style.display = 'inline-flex';
                badge.style.alignItems = 'center';
                badge.style.gap = '6px';
                const nev = TatamiMaster.escapeHtml(user.displayName || user.username);
                const klubInfo = user.club ? ` - ${TatamiMaster.escapeHtml(user.club)}` : '';
                const ovInfo = user.degree ? ` (${TatamiMaster.escapeHtml(user.degree)})` : '';
                const szerepCimke = r === 'ADMIN' ? 'ADMIN' : 'EDZŐ';
                badge.innerHTML = `${TatamiMaster.icon('user', 14)} <span>${nev}${ovInfo}${klubInfo} [${szerepCimke}]</span>`;
            }
            if (headerSub) headerSub.innerText = 'EDZŐI NEVEZÉS & ÉLŐ KÖVETÉS';

            const isCoachOnly = (r === 'COACH' || r === 'EDZO');
            const klubInput = document.getElementById('coachUjKlub');
            if (klubInput && user.club) {
                if (isCoachOnly) {
                    klubInput.value = user.club;
                    klubInput.readOnly = true;
                } else if (!klubInput.value) {
                    klubInput.value = user.club;
                }
            }
            const sablonKlubInput = document.getElementById('coachSablonKlubNev');
            if (sablonKlubInput && user.club) {
                if (isCoachOnly) {
                    sablonKlubInput.value = user.club;
                    sablonKlubInput.readOnly = true;
                } else if (!sablonKlubInput.value) {
                    sablonKlubInput.value = user.club;
                }
            }
            const teamInput = document.getElementById('teamKataCsapatNev');
            if (teamInput && user.club && !teamInput.value) {
                teamInput.value = user.club + ' - A csapat';
            }
            frissitEdzoiNevezesZarolasUI();
        } else {
            if (edzoPanel) edzoPanel.style.display = 'none';
        }
    } else {
        if (edzoPanel) edzoPanel.style.display = 'none';
        if (badge) badge.style.display = 'none';
        if (adminBtn) adminBtn.style.display = 'none';
        if (logoutBtn) logoutBtn.style.display = 'none';
        if (loginBtn) loginBtn.style.display = 'inline-flex';
        if (regBtn) regBtn.style.display = 'inline-flex';
        if (headerSub) headerSub.innerText = 'ÉLŐ KÖVETÉS & ÁGRAJZOK';
    }
}

let _audAktivBetoltes = null;
let _audKovetkezoKell = false;
let _audKovetkezoBetoltes = null;

function audienceAdatokBetoltese() {
    if (_audAktivBetoltes) {
        _audKovetkezoKell = true;
        return _audKovetkezoBetoltes;
    }

    let resolveKovetkezo;
    _audKovetkezoBetoltes = new Promise((resolve) => {
        resolveKovetkezo = resolve;
    });

    const futtas = async () => {
        try {
            do {
                _audKovetkezoKell = false;
                await _audienceAdatokBetolteseBelso();
            } while (_audKovetkezoKell);
        } finally {
            _audAktivBetoltes = null;
            _audKovetkezoKell = false;
            const resFn = resolveKovetkezo;
            _audKovetkezoBetoltes = null;
            resFn();
        }
    };

    _audAktivBetoltes = futtas();
    return _audAktivBetoltes;
}

async function _audienceAdatokBetolteseBelso() {
    try {
        const vers = await TatamiMaster.apiGet('Tournaments');
        audVersenyek = Array.isArray(vers) ? vers : [];

        frissitEdzoiNevezesZarolasUI();

        const [v, k, n, t, m] = await Promise.all([
            TatamiMaster.apiGet('Competitors'),
            TatamiMaster.apiGet('Categories'),
            TatamiMaster.apiGet('Registrations'),
            TatamiMaster.apiGet('Tatamis'),
            TatamiMaster.apiGet('Matches')
        ]);

        audVersenyzok = Array.isArray(v) ? v : [];
        audKategoriak = Array.isArray(k) ? k : [];
        audNevezesek  = Array.isArray(n) ? n : [];
        audTatamik    = Array.isArray(t) ? t : [];
        audMeccsek    = Array.isArray(m) ? m.sort((a, b) => a.matchOrder - b.matchOrder) : [];

        frissitAudienceVersenyBar();
        frissitKategoriaCheckboxok();

        frissitSelectMezo('audienceKategoriaSelect', audKategoriak.map(kat => ({
            val: kat.id, text: kat.name + ' (' + kat.matchType + ')'
        })));

        frissitSelectMezo('coachMasikKategoriaSelect', audKategoriak.map(kat => ({
            val: kat.id, text: kat.name + ' (' + kat.matchType + ')'
        })), '-- Válassz kategóriát! --');

        const kataKategoriak = audKategoriak.filter(kat => kat.matchType && kat.matchType.toUpperCase() === 'KATA');
        frissitSelectMezo('teamKataKategoriaSelect', kataKategoriak.map(kat => ({
            val: kat.id, text: kat.name
        })), '-- Válassz Kata / Team Kata kategóriát! --');

        const versOpciok = audVersenyzok.map(vers => ({
            val: vers.id, text: vers.name + ' (' + vers.club + ')'
        }));
        frissitSelectMezo('coachMeglevoVersenyzoSelect', versOpciok, '-- Válassz versenyzőt! --');
        frissitSelectMezo('teamTag1Select', versOpciok, '-- 1. Csapattag --');
        frissitSelectMezo('teamTag2Select', versOpciok, '-- 2. Csapattag --');
        frissitSelectMezo('teamTag3Select', versOpciok, '-- 3. Csapattag (opcionális) --');

        const klubNevek = Array.from(new Set(audVersenyzok.map(v => (v.club || '').trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b, 'hu'));
        audKlubNevekCache = klubNevek;
        const datalist = document.getElementById('mikorKuzdokDatalist');
        if (datalist) {
            datalist.innerHTML = [
                ...klubNevek.map(k => `<option value="${TatamiMaster.escapeHtml(k)}">Egyesület</option>`),
                ...audVersenyzok.map(v => `<option value="${TatamiMaster.escapeHtml(v.name)}">${TatamiMaster.escapeHtml(v.club || '')}</option>`)
            ].join('');
        }
        const belepve = TatamiMaster.lekerBejelentkezes();
        const gyorsSav = document.getElementById('mikorKuzdokGyorsKlubSav');
        if (gyorsSav) {
            if (belepve && belepve.club && klubNevek.includes(belepve.club)) {
                if (!gyorsSav.dataset.autoInitDone) {
                    aktivMikorKuzdokKlub = belepve.club;
                    gyorsSav.dataset.autoInitDone = '1';
                }
                const active = (aktivMikorKuzdokKlub === belepve.club);
                const safeKlubAttr = TatamiMaster.escapeHtml(belepve.club).replace(/'/g, '&#39;');
                gyorsSav.innerHTML = `<button type="button" class="btn ${active ? 'btn-outline-green' : 'btn-outline'}" style="padding:4px 10px;font-size:0.78rem;font-weight:800;" onclick="toggleMikorKuzdokGyorsKlub('${safeKlubAttr}')">${TatamiMaster.icon('users', 13)} ${TatamiMaster.escapeHtml(belepve.club)}</button>`;
            } else {
                gyorsSav.innerHTML = '';
            }
        }

        rajzolTatamiKartyak();
        frissitMikorKuzdokPanel();
        audienceAgrajzFrissites();
        rajzolAudienceVersenyzokTabla();
        renderCoachCsapatSablon();
        renderCoachBenevezettek();
    } catch (e) {
        console.error("Hiba az élő adatok lekérésekor:", e);
    }
}

function frissitAudienceVersenyBar() {
    const sel = document.getElementById('audienceVersenySelect');
    const nevEl = document.getElementById('audienceAktivVersenyNev');
    const statuszEl = document.getElementById('audienceAktivVersenyStatusz');
    const statPillEl = document.getElementById('audienceAktivVersenyStatPill');
    const metaEl = document.getElementById('audienceAktivVersenyMeta');
    const plakatBox = document.getElementById('audienceVersenyPlakatBox');

    const aktId = TatamiMaster.lekerAktualisVersenyId();
    const aktVerseny = audVersenyek.find(v => v.id === aktId) || audVersenyek[0];
    const autoVerseny = TatamiMaster.keresLegaktualisabbVerseny(audVersenyek);
    const autoId = autoVerseny ? autoVerseny.id : aktId;

    if (sel && document.activeElement !== sel) {
        if (audVersenyek.length === 0) {
            sel.innerHTML = `<option value="1">Nincs meghirdetett verseny</option>`;
        } else {
            sel.innerHTML = audVersenyek.map(v => {
                const datum = v.date ? new Date(v.date).toLocaleDateString('hu-HU') : '';
                const autoJel = (v.id === autoId) ? ' [AKTUÁLIS]' : '';
                return `<option value="${v.id}" ${v.id === aktId ? 'selected' : ''}>#${v.id} – ${TatamiMaster.escapeHtml(v.name)} (${datum})${autoJel}</option>`;
            }).join('');
        }
    }

    if (statPillEl) {
        statPillEl.innerHTML = `${TatamiMaster.icon('users', 13)} ${audVersenyzok.length} versenyző &bull; ${audKategoriak.length} kategória &bull; ${audMeccsek.length} mérkőzés`;
    }

    if (aktVerseny) {
        const tisztaNev = aktVerseny.name || ('Verseny #' + aktVerseny.id);
        const datumSzoveg = aktVerseny.date ? new Date(aktVerseny.date).toLocaleDateString('hu-HU') : '-';
        const szervezoSzoveg = TatamiMaster.escapeHtml(aktVerseny.organizer || 'Shobu HSE');
        const statuszSzoveg = aktVerseny.status || 'ÉLŐ / NYITVA';
        const isLezart = statuszSzoveg.toUpperCase().includes('LEZÁR') || TatamiMaster.isNevezesLezarva(aktVerseny.id);

        if (nevEl) nevEl.innerText = tisztaNev;
        if (statuszEl) {
            statuszEl.innerText = TatamiMaster.isNevezesLezarva(aktVerseny.id) ? 'NEVEZÉS LEZÁRVA' : statuszSzoveg;
            statuszEl.style.background = '#990000';
        }

        const mellekletek = TatamiMaster.lekerVersenyMellekletek();
        const extra = mellekletek[aktVerseny.name] || {};
        const safePlakat = TatamiMaster.sanitizeMediaUrl(extra.plakat);
        const safeKiiras = TatamiMaster.sanitizeMediaUrl(extra.kiiras, true);
        const safeNameAttr = TatamiMaster.escapeHtml((aktVerseny.name || '').replace(/['"\\]/g, ''));

        if (plakatBox) {
            if (safePlakat) {
                plakatBox.style.display = 'block';
                plakatBox.innerHTML = `<img src="${safePlakat}" alt="Plakát" onclick="mutatAudiencePlakatNagyban('${safeNameAttr}')" style="width:54px;height:74px;object-fit:cover;border-radius:6px;border:1px solid #CFC9BC;cursor:pointer;" title="Kattints a versenyplakát nagyításához">`;
            } else {
                plakatBox.style.display = 'none';
                plakatBox.innerHTML = '';
            }
        }

        if (metaEl) {
            const kiirasGomb = safeKiiras
                ? `<a href="${safeKiiras}" download="${TatamiMaster.escapeHtml(extra.kiirasNev || 'Versenykiiras.pdf')}" class="btn btn-outline" style="padding:3px 9px;font-size:0.76rem;">${TatamiMaster.icon('file', 13)} Versenykiírás letöltése</a>`
                : '';
            const plakatGomb = safePlakat
                ? `<button type="button" class="btn btn-outline" style="padding:3px 9px;font-size:0.76rem;" onclick="mutatAudiencePlakatNagyban('${safeNameAttr}')">${TatamiMaster.icon('image', 13)} Plakát megtekintése</button>`
                : '';

            const beallitas = TatamiMaster.lekerVersenyBeallitas(aktVerseny.id);
            const korSzabalySzoveg = (beallitas.ageRule === 'EUROPEAN')
                ? 'Európai szabály (születési év)'
                : 'Japán szabály (versenynapi pontos életkor)';
            const hataridoHtml = beallitas.registrationDeadline
                ? `<span>&bull; Nevezési határidő: <strong>${TatamiMaster.escapeHtml(TatamiMaster.formazNevezesiHatarido(beallitas.registrationDeadline))}</strong></span>`
                : '';

            metaEl.innerHTML = `
                <span>${TatamiMaster.icon('calendar', 14)} Dátum: <strong>${datumSzoveg}</strong></span>
                <span>&bull; ${TatamiMaster.icon('user', 14)} Szervező: <strong>${szervezoSzoveg}</strong></span>
                <span>&bull; Korhatár: <strong>${korSzabalySzoveg}</strong></span>
                ${hataridoHtml}
                ${kiirasGomb}
                ${plakatGomb}
            `;
        }
    }
}

async function audienceValtsVersenyt(versenyId) {
    const numId = parseInt(versenyId);
    if (!numId) return;
    const celVerseny = audVersenyek.find(v => v.id === numId);
    const nev = celVerseny ? celVerseny.name : ('Verseny #' + numId);

    TatamiMaster.mentAktualisVerseny(numId, nev, true);

    const katSelect = document.getElementById('audienceKategoriaSelect');
    if (katSelect) katSelect.value = '';

    TatamiMaster.toast(`Átváltva a(z) „${nev}” verseny élő követésére és nevezési felületére!`);
    await audienceAdatokBetoltese();
}

function mutatAudiencePlakatNagyban(versenyNev) {
    const extra = TatamiMaster.lekerVersenyMellekletek()[versenyNev];
    const safePlakat = extra ? TatamiMaster.sanitizeMediaUrl(extra.plakat) : '';
    if (!safePlakat) return;

    const modal = document.createElement('div');
    modal.style.cssText = 'position:fixed;inset:0;background:rgba(24,24,27,0.86);z-index:10000;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:20px;';
    modal.innerHTML = `
        <img src="${safePlakat}" style="max-width:90%;max-height:82vh;border-radius:10px;box-shadow:0 10px 40px rgba(0,0,0,0.8);">
        <button class="btn btn-outline" style="margin-top:15px;padding:10px 24px;" onclick="this.parentElement.remove()">${TatamiMaster.icon('x', 16)} Bezárás</button>
    `;
    document.body.appendChild(modal);
}

function lekerCoachUrlapSzulErtek() {
    const datumVal = (document.getElementById('coachUjSzulDatum')?.value || '').trim();
    const evVal = (document.getElementById('coachUjSzulEv')?.value || '').trim();
    return datumVal || evVal || '';
}

function szinkronizalCoachSzulDatum() {
    const evInput = document.getElementById('coachUjSzulEv');
    const korInfo = document.getElementById('coachUjKorInfo');
    const nyers = lekerCoachUrlapSzulErtek();
    const norm = TatamiMaster.normalizalSzulDatum(nyers);

    if (evInput && norm.birthYear) {
        evInput.value = String(norm.birthYear);
    }
    if (korInfo) {
        if (norm.birthYear) {
            const kor = TatamiMaster.szamolVersenyzoKor(nyers);
            const ref = TatamiMaster.lekerAktivVersenyDatumEsKorSzabaly();
            const szabNev = ref.ageRule === 'EUROPEAN' ? 'Európai szabály' : 'Japán szabály';
            korInfo.innerText = (kor !== null) ? `Versenynapon (${ref.tournamentDateIso}): ${kor} éves (${szabNev})` : '';
        } else {
            korInfo.innerText = '';
        }
    }
    frissitCoachKategoriaAjanlas();
}

function frissitKategoriaCheckboxok(meglevoBepipalt = null) {
    frissitCoachKategoriaAjanlas(meglevoBepipalt);
}

function frissitCoachKategoriaAjanlas(meglevoBepipalt = null) {
    const cont = document.getElementById('coachUjKategoriaCheckboxes');
    if (!cont) return;

    const lezarva = TatamiMaster.isNevezesLezarva();
    const sulyVal = document.getElementById('coachUjSuly')?.value || '';
    const szulVal = lekerCoachUrlapSzulErtek();
    const nemVal = document.getElementById('coachUjNem')?.value || '';
    const vanBemenet = Boolean(sulyVal || szulVal || nemVal);

    const ajanlas = vanBemenet
        ? TatamiMaster.ajanljKategoriakatVersenyzonek(audKategoriak, szulVal, sulyVal, nemVal)
        : { ajanlottIds: [], felnottExtraIds: [], isNoi: null };
    const ajanlottLista = ajanlas.ajanlottIds || [];
    const ajanlottSet = new Set(ajanlottLista);
    const felnottExtraSet = new Set(ajanlas.felnottExtraIds || []);
    const ajanlottSorrendMap = new Map(ajanlottLista.map((id, idx) => [id, idx]));

    let bepipaltIdk;
    if (Array.isArray(meglevoBepipalt)) {
        bepipaltIdk = meglevoBepipalt;
    } else if (!coachKatManualOverride && vanBemenet) {
        bepipaltIdk = ajanlottLista.filter(id => !felnottExtraSet.has(id));
    } else {
        bepipaltIdk = Array.from(cont.querySelectorAll('input[type="checkbox"]:checked')).map(cb => parseInt(cb.value, 10));
    }

    // Ha a nemet egyértelműen Férfira vagy Nőire állították át, az ellentétes nemű kategóriák pipáját automatikusan levesszük
    if (!Array.isArray(meglevoBepipalt) && ajanlas.isNoi !== null && ajanlas.isNoi !== undefined) {
        bepipaltIdk = bepipaltIdk.filter(katId => {
            const katObj = audKategoriak.find(x => x.id === katId);
            if (!katObj || TatamiMaster.isVegyesKategoria(katObj)) return true;
            if (ajanlas.isNoi && TatamiMaster.isFerfiKategoria(katObj)) return false;
            if (!ajanlas.isNoi && TatamiMaster.isNoiKategoria(katObj)) return false;
            return true;
        });
    }

    const rendezett = [...audKategoriak].sort((a, b) => {
        const aAj = ajanlottSet.has(a.id) ? 0 : 1;
        const bAj = ajanlottSet.has(b.id) ? 0 : 1;
        if (aAj !== bAj) return aAj - bAj;
        if (aAj === 0) {
            return (ajanlottSorrendMap.get(a.id) ?? 9999) - (ajanlottSorrendMap.get(b.id) ?? 9999);
        }
        return a.id - b.id;
    });

    cont.innerHTML = rendezett.map(kat => {
        const isKata = (kat.matchType && kat.matchType.toUpperCase() === 'KATA');
        const isVegyes = TatamiMaster.isVegyesKategoria(kat);
        const jelzo = isKata ? `${TatamiMaster.icon('award', 13)} KATA` : `${TatamiMaster.icon('target', 13)} KUMITE`;
        const checked = bepipaltIdk.includes(kat.id) ? 'checked' : '';
        const isAj = ajanlottSet.has(kat.id);
        const isFelnottExtra = isAj && felnottExtraSet.has(kat.id);
        const ajCimke = isFelnottExtra ? 'AJÁNLOTT • FELNŐTT (18-34)' : 'AJÁNLOTT';
        const ajBadge = isAj
            ? ` <span style="background:#990000;color:#FAF8F5;padding:1px 6px;border-radius:4px;font-size:0.68rem;font-weight:800;">${ajCimke}</span>`
            : '';
        const vegyesBadge = isVegyes
            ? ` <span style="background:#18181B;color:#FAF8F5;padding:1px 6px;border-radius:4px;font-size:0.66rem;font-weight:700;">VEGYES</span>`
            : '';
        const extraStyle = isAj ? 'border-color:#990000;background:#FAF5F5;' : '';
        return `
            <label class="kat-check-item" style="${extraStyle}">
                <input type="checkbox" class="coach-kat-cb" value="${kat.id}" ${checked} ${lezarva ? 'disabled' : ''} onchange="coachKatManualOverride = true">
                <span><strong>${TatamiMaster.escapeHtml(kat.name)}</strong> <small style="color:#52525B;display:inline-flex;align-items:center;gap:3px;">[${jelzo}]</small>${vegyesBadge}${ajBadge}</span>
            </label>
        `;
    }).join('');
}

function alkalmazCoachAjanlottKategoriak() {
    const sulyVal = document.getElementById('coachUjSuly')?.value || '';
    const szulVal = lekerCoachUrlapSzulErtek();
    const nemVal = document.getElementById('coachUjNem')?.value || '';
    const ajanlas = TatamiMaster.ajanljKategoriakatVersenyzonek(audKategoriak, szulVal, sulyVal, nemVal);
    if (!ajanlas.ajanlottIds || ajanlas.ajanlottIds.length === 0) {
        TatamiMaster.toast("Add meg a születési dátumot és/vagy testsúlyt az ajánláshoz!", "figyelem");
        return [];
    }
    coachKatManualOverride = false;
    frissitCoachKategoriaAjanlas(ajanlas.ajanlottIds);
    TatamiMaster.toast(`${ajanlas.ajanlottIds.length} ajánlott kategória automatikusan kijelölve!`);
    return ajanlas.ajanlottIds;
}

function frissitSelectMezo(selectId, elemek, alapSzoveg) {
    const sel = document.getElementById(selectId);
    if (!sel || document.activeElement === sel) return;

    const aktualis = sel.value;
    let html = alapSzoveg ? ('<option value="">' + alapSzoveg + '</option>') : '';
    for (let e of elemek) {
        html += '<option value="' + e.val + '">' + TatamiMaster.escapeHtml(e.text) + '</option>';
    }
    sel.innerHTML = html;
    if (aktualis) sel.value = aktualis;
}

// =========================================================
// „MIKOR KÜZDÖK?” — ÉLŐ SZÓLÍTÁS- ÉS VÁRAKOZÁSI IDŐ BECSLŐ
// =========================================================
function szamolMeccsVarhatoIdoAdatok(celMeccs) {
    const tat = audTatamik.find(t => t.id === celMeccs.tatamiId);
    const tatNev = tat ? tat.name : ('Tatami #' + (celMeccs.tatamiId || '?'));
    const kat = audKategoriak.find(k => k.id === celMeccs.categoryId);
    const isKata = (kat && kat.matchType && kat.matchType.toUpperCase() === 'KATA');

    if (celMeccs.isFinished) {
        return {
            statuszKod: 'KESZ',
            tatamiNev: tatNev,
            elotteDb: 0,
            becsultPerc: 0,
            varhatoIdopont: null,
            isKata: isKata,
            kategoria: kat
        };
    }

    // Az adott tatami összes még hátralévő (le nem zárt, nem erőnyerő) mérkőzése sorszám szerint
    const tatamiSor = audMeccsek.filter(m => {
        if (m.tatamiId !== celMeccs.tatamiId || m.isFinished) return false;
        const mKat = audKategoriak.find(k => k.id === m.categoryId);
        const mIsKata = (mKat && mKat.matchType && mKat.matchType.toUpperCase() === 'KATA');
        if (mIsKata) return m.competitor1Id !== null;
        // Későbbi ágrajz fordulós meccs is foglalja a helyet a sorszámban, ha már ki van sorsolva a tatamira
        return !(m.competitor1Id !== null && m.competitor2Id === null && m.winnerId !== null);
    }).sort((a, b) => a.matchOrder - b.matchOrder);

    const pozicio = tatamiSor.findIndex(m => m.id === celMeccs.id);

    // Ha még nincs ismert ellenfél egy későbbi fordulóban, de a sorszám alapján becsülhető:
    const elotteMeccsek = pozicio >= 0
        ? tatamiSor.slice(0, pozicio)
        : tatamiSor.filter(m => m.matchOrder < celMeccs.matchOrder);

    const elotteDb = elotteMeccsek.length;
    const liveTatami = TatamiMaster.lekerLiveTatamiAllapot(celMeccs.tatamiId);
    const szunetMp = (liveTatami && typeof liveTatami.pauseUntilMs === 'number' && liveTatami.pauseUntilMs > Date.now())
        ? Math.max(0, Math.round((liveTatami.pauseUntilMs - Date.now()) / 1000))
        : 0;

    if (elotteDb === 0 && szunetMp === 0 && (isKata ? celMeccs.competitor1Id !== null : (celMeccs.competitor1Id !== null && celMeccs.competitor2Id !== null))) {
        return {
            statuszKod: 'MOST',
            tatamiNev: tatNev,
            elotteDb: 0,
            becsultPerc: 0,
            varhatoIdopont: 'MOST',
            liveTatami: liveTatami,
            isKata: isKata,
            kategoria: kat
        };
    }

    // Becsült másodpercek összegzése az előtte lévő meccsek valódi korcsoport-idejéből (+ tatami szünetből)!
    let osszMp = szunetMp;
    elotteMeccsek.forEach((m, idx) => {
        const mKat = audKategoriak.find(k => k.id === m.categoryId);
        if (idx === 0 && liveTatami && String(liveTatami.matchId) === String(m.id) && typeof liveTatami.remainingSeconds === 'number') {
            osszMp += Math.max(25, liveTatami.remainingSeconds + 30);
        } else {
            osszMp += TatamiMaster.becsulMeccsIdotartamMp(mKat);
        }
    });

    const becsultPerc = Math.max(1, Math.round(osszMp / 60));
    const varhatoDate = new Date(Date.now() + osszMp * 1000);
    const varhatoIdopont = varhatoDate.toLocaleTimeString('hu-HU', { hour: '2-digit', minute: '2-digit' });

    const ellenfelIsmeretlen = !isKata && (!celMeccs.competitor1Id || !celMeccs.competitor2Id);

    return {
        statuszKod: ellenfelIsmeretlen ? 'FORDULORA_VAR' : (elotteDb === 1 ? 'FELKESZUL' : 'VARAKOZIK'),
        tatamiNev: tatNev,
        elotteDb: elotteDb,
        becsultPerc: becsultPerc,
        varhatoIdopont: varhatoIdopont,
        isKata: isKata,
        kategoria: kat
    };
}

function ellenorizKovetettSzolitasRiasztas(kovetettIdk) {
    if (!Array.isArray(kovetettIdk) || kovetettIdk.length === 0) return;

    for (const compId of kovetettIdk) {
        const vObj = audVersenyzok.find(v => v.id === compId);
        if (!vObj) continue;

        const erintettMeccsek = audMeccsek.filter(m => !m.isFinished && (m.competitor1Id === compId || m.competitor2Id === compId));
        for (const m of erintettMeccsek) {
            const info = szamolMeccsVarhatoIdoAdatok(m);
            const kulcs = `${compId}_${m.id}`;
            const elozo = utolsoSzolitasAllapotMap[kulcs];

            if ((info.statuszKod === 'MOST' || info.statuszKod === 'FELKESZUL') && elozo !== info.statuszKod) {
                utolsoSzolitasAllapotMap[kulcs] = info.statuszKod;
                if (elozo !== undefined) {
                    const uzenet = info.statuszKod === 'MOST'
                        ? `SZÓLÍTÁS: ${vObj.name} MOST LÉP TATAMIRA (${info.tatamiNev}, #${m.matchOrder}. meccs)!`
                        : `FELKÉSZÜL: ${vObj.name} a KÖVETKEZŐ mérkőzésen küzd (${info.tatamiNev}, #${m.matchOrder}. meccs)!`;
                    TatamiMaster.toast(uzenet, 'figyelem');
                }
            } else {
                utolsoSzolitasAllapotMap[kulcs] = info.statuszKod;
            }
        }
    }
}

function frissitMikorKuzdokPanel() {
    const keresoInp = document.getElementById('mikorKuzdokKereso');
    const kovetettSav = document.getElementById('mikorKuzdokKovetettSav');
    const cont = document.getElementById('mikorKuzdokEredmenyContainer');
    if (!cont) return;

    const kovetettIdk = lekerKovetettVersenyzoIdk();
    ellenorizKovetettSzolitasRiasztas(kovetettIdk);

    // Kitűzött (követett) versenyzők sávja
    if (kovetettSav) {
        if (kovetettIdk.length > 0) {
            const chipek = kovetettIdk.map(id => {
                const v = audVersenyzok.find(x => x.id === id);
                if (!v) return '';
                return `<span style="background:#18181B;color:#FAF8F5;padding:4px 10px;border-radius:999px;font-size:0.8rem;font-weight:700;display:inline-flex;align-items:center;gap:6px;">
                    ${TatamiMaster.icon('pin', 13)}
                    <span>${TatamiMaster.escapeHtml(v.name)}</span>
                    <button type="button" onclick="toggleVersenyzoKovetes(${v.id})" style="background:none;border:none;color:#FAF8F5;cursor:pointer;padding:0;display:inline-flex;" title="Követés kikapcsolása">${TatamiMaster.icon('x', 13)}</button>
                </span>`;
            }).filter(Boolean).join(' ');

            kovetettSav.style.display = chipek ? 'flex' : 'none';
            kovetettSav.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;background:#FAF8F5;border:1px solid #E4E0D7;padding:8px 12px;border-radius:8px;margin-bottom:12px;';
            kovetettSav.innerHTML = `<strong style="font-size:0.8rem;color:#52525B;">Követett versenyzők ezen a telefonon:</strong> ${chipek}`;
        } else {
            kovetettSav.style.display = 'none';
            kovetettSav.innerHTML = '';
        }
    }

    const kereso = (keresoInp ? keresoInp.value : '').toLowerCase().trim();

    // Egységesített klubfelismerés: ha a keresés klubnévre egyezik, vagy nincs keresés de van gyors klubszűrő
    let matchedKlub = '';
    if (kereso.length > 0) {
        const exact = audKlubNevekCache.find(k => k.toLowerCase() === kereso);
        if (exact) {
            matchedKlub = exact;
        } else if (kereso.length >= 3) {
            const prefixMatches = audKlubNevekCache.filter(k => k.toLowerCase().startsWith(kereso));
            if (prefixMatches.length === 1) matchedKlub = prefixMatches[0];
        }
    } else if (aktivMikorKuzdokKlub) {
        matchedKlub = aktivMikorKuzdokKlub;
    }
    frissitKlubMenetrendPanel(matchedKlub);

    // Gyors klub-pill aktív állapotának szinkronja
    const belepve = TatamiMaster.lekerBejelentkezes();
    const gyorsSav = document.getElementById('mikorKuzdokGyorsKlubSav');
    if (gyorsSav && belepve && belepve.club && audKlubNevekCache.includes(belepve.club)) {
        const active = (aktivMikorKuzdokKlub === belepve.club && !kereso);
        const safeKlubAttr = TatamiMaster.escapeHtml(belepve.club).replace(/'/g, '&#39;');
        gyorsSav.innerHTML = `<button type="button" class="btn ${active ? 'btn-outline-green' : 'btn-outline'}" style="padding:4px 10px;font-size:0.78rem;font-weight:800;" onclick="toggleMikorKuzdokGyorsKlub('${safeKlubAttr}')">${TatamiMaster.icon('users', 13)} ${TatamiMaster.escapeHtml(belepve.club)}</button>`;
    }

    // Megjelenítendő versenyzők: követettek + keresési találatok (ha nem kizárólag klubnévre egyezett)
    let celVersenyzok = [];
    if (kereso.length > 0 && !matchedKlub) {
        celVersenyzok = audVersenyzok.filter(v =>
            (v.name && v.name.toLowerCase().includes(kereso)) ||
            (v.club && v.club.toLowerCase().includes(kereso))
        ).slice(0, 12);
    } else if (kovetettIdk.length > 0) {
        celVersenyzok = audVersenyzok.filter(v => kovetettIdk.includes(v.id));
    }

    if (celVersenyzok.length === 0) {
        if (matchedKlub) {
            cont.innerHTML = '';
        } else if (kereso.length > 0) {
            cont.innerHTML = `<div style="background:#FAF8F5;border:1px solid #E4E0D7;border-radius:8px;padding:12px;color:#52525B;font-size:0.88rem;">Nincs találat: „<strong>${TatamiMaster.escapeHtml(kereso)}</strong>”.</div>`;
        } else {
            cont.innerHTML = '';
        }
        return;
    }

    const kataTarolo = TatamiMaster.lekerKataEredmenyek();
    const kumiteAdatok = TatamiMaster.lekerKumiteReszletek();

    let html = `<div style="display:grid;grid-template-columns:repeat(auto-fit, minmax(min(100%, 280px), 1fr));gap:14px;">`;

    for (const v of celVersenyzok) {
        const kovetve = kovetettIdk.includes(v.id);
        const meccsek = audMeccsek.filter(m => m.competitor1Id === v.id || m.competitor2Id === v.id)
            .sort((a, b) => (a.isFinished === b.isFinished ? a.matchOrder - b.matchOrder : (a.isFinished ? 1 : -1)));

        html += `<div style="background:#FAF8F5;border:1.5px solid ${kovetve ? '#18181B' : '#E4E0D7'};border-radius:10px;padding:14px 16px;display:flex;flex-direction:column;gap:10px;">`;
        html += `<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;border-bottom:1px solid #E4E0D7;padding-bottom:8px;">
            <div>
                <strong style="font-size:1.05rem;color:#18181B;display:block;">${TatamiMaster.escapeHtml(v.name)}</strong>
                <span style="font-size:0.8rem;color:#52525B;font-weight:700;">${TatamiMaster.escapeHtml(v.club || '-')} &bull; ${TatamiMaster.escapeHtml(v.belt || '-')} ${v.weight ? '&bull; ' + v.weight + ' kg' : ''}</span>
            </div>
            <button type="button" class="${kovetve ? 'btn btn-danger' : 'btn btn-outline-blue'}" style="padding:5px 10px;font-size:0.78rem;" onclick="toggleVersenyzoKovetes(${v.id})">
                ${TatamiMaster.icon('pin', 13)} ${kovetve ? 'Kitűzve' : 'Követés'}
            </button>
        </div>`;

        if (meccsek.length === 0) {
            const nevKatok = audNevezesek.filter(n => n.competitorId === v.id).map(n => {
                const k = audKategoriak.find(x => x.id === n.categoryId);
                return k ? k.name : null;
            }).filter(Boolean);
            html += `<div style="font-size:0.86rem;color:#52525B;">
                ${nevKatok.length > 0
                    ? `Benevezve: <strong>${TatamiMaster.escapeHtml(nevKatok.join(', '))}</strong> — <em>A kategória sorsolása még nem készült el.</em>`
                    : `<em>Még nincs kisorsolt mérkőzése ezen a versenyen.</em>`}
            </div>`;
        } else {
            for (const m of meccsek) {
                const info = szamolMeccsVarhatoIdoAdatok(m);
                const katNev = info.kategoria ? info.kategoria.name : 'Kategória';
                const isAka = (m.competitor1Id === v.id);
                const ellenfelId = isAka ? m.competitor2Id : m.competitor1Id;
                const ellenfelObj = audVersenyzok.find(x => x.id === ellenfelId);
                const idoSzabaly = (!info.isKata && info.kategoria) ? TatamiMaster.lekerKumiteIdoSzabaly(info.kategoria) : null;

                let statuszBadge = '';
                let idoSor = '';
                let keretSzin = '#E4E0D7';

                if (info.statuszKod === 'MOST') {
                    keretSzin = '#990000';
                    statuszBadge = `<span style="background:#990000;color:#FAF8F5;padding:3px 9px;border-radius:5px;font-size:0.76rem;font-weight:800;">MOST A TATAMIN!</span>`;
                    const live = info.liveTatami;
                    idoSor = `<div style="color:#990000;font-weight:800;font-size:0.88rem;">Jelenleg zajlik a mérkőzés${live && live.timer ? ` (Óra: ${TatamiMaster.escapeHtml(live.timer)} • ${TatamiMaster.escapeHtml(live.roundLabel || 'ALAPIDŐ')})` : ''}!</div>`;
                } else if (info.statuszKod === 'FELKESZUL') {
                    keretSzin = '#18181B';
                    statuszBadge = `<span style="background:#18181B;color:#FAF8F5;padding:3px 9px;border-radius:5px;font-size:0.76rem;font-weight:800;">FELKÉSZÜL! (KÖVETKEZŐ)</span>`;
                    idoSor = `<div style="color:#18181B;font-weight:800;font-size:0.86rem;">1 mérkőzés van előtted &bull; Kb. ${info.becsultPerc} perc múlva (~${info.varhatoIdopont}) — Kérjük, állj a tatamihoz!</div>`;
                } else if (info.statuszKod === 'VARAKOZIK') {
                    statuszBadge = `<span style="background:#F3F0EA;border:1px solid #CFC9BC;color:#18181B;padding:3px 8px;border-radius:5px;font-size:0.75rem;font-weight:800;">VÁRAKOZIK</span>`;
                    idoSor = `<div style="color:#3F3F46;font-size:0.85rem;">Előtted lévő meccsek a tatamin: <strong>${info.elotteDb} db</strong> &bull; Várható kezdés: <strong>~${info.becsultPerc} perc múlva</strong> (kb. ${info.varhatoIdopont})</div>`;
                } else if (info.statuszKod === 'FORDULORA_VAR') {
                    statuszBadge = `<span style="background:#F3F0EA;border:1px solid #CFC9BC;color:#52525B;padding:3px 8px;border-radius:5px;font-size:0.75rem;font-weight:700;">ELLENFÉLRE VÁR</span>`;
                    idoSor = `<div style="color:#52525B;font-size:0.84rem;">Következő forduló (~${info.becsultPerc} perc múlva, kb. ${info.varhatoIdopont})</div>`;
                } else {
                    const gyozott = (m.winnerId === v.id);
                    if (info.isKata) {
                        const kEr = kataTarolo[m.id];
                        statuszBadge = `<span style="background:#E4E0D7;color:#18181B;padding:3px 8px;border-radius:5px;font-size:0.75rem;font-weight:800;">ÉRTÉKELVE${kEr && kEr.kesz ? ': ' + kEr.osszeg.toFixed(1) + ' p' : ''}</span>`;
                    } else {
                        const resz = kumiteAdatok[m.id];
                        const wt = (resz && resz.winType && TatamiMaster.WIN_TYPES[resz.winType]) ? ` [${TatamiMaster.WIN_TYPES[resz.winType].rovid}]` : '';
                        statuszBadge = gyozott
                            ? `<span style="background:#18181B;color:#FAF8F5;padding:3px 8px;border-radius:5px;font-size:0.75rem;font-weight:800;">GYŐZELEM${wt}</span>`
                            : `<span style="background:#E4E0D7;color:#52525B;padding:3px 8px;border-radius:5px;font-size:0.75rem;font-weight:700;">LEZÁRULT</span>`;
                    }
                }

                const ovEsEllenfelHtml = info.isKata
                    ? `<span style="font-size:0.84rem;color:#3F3F46;font-weight:700;">Egyéni / Csapat Kata bemutató${TatamiMaster.isKataDontoMeccs(m.id) ? ' [TOP 6 DÖNTŐ]' : ''}</span>`
                    : `<div style="font-size:0.85rem;color:#18181B;margin-top:2px;">
                        Felkötendő öv: <span class="fighter-tag ${isAka ? 'aka-tag' : 'shiro-tag'}">${isAka ? 'AKA (Piros)' : 'SHIRO (Fehér)'}</span>
                        &bull; Ellenfél: <strong>${ellenfelObj ? TatamiMaster.escapeHtml(ellenfelObj.name + ' (' + ellenfelObj.club + ')') : 'Még küzd az előző körben'}</strong>
                       </div>`;

                html += `<div style="background:#FFFFFF;border:1.5px solid ${keretSzin};border-radius:8px;padding:10px 12px;display:flex;flex-direction:column;gap:4px;">
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
                        <span style="font-weight:800;font-size:0.86rem;color:#18181B;">
                            ${TatamiMaster.escapeHtml(info.tatamiNev)} &bull; #${m.matchOrder}. meccs &bull; ${TatamiMaster.escapeHtml(katNev)}
                        </span>
                        ${statuszBadge}
                    </div>
                    ${idoSzabaly ? `<div style="font-size:0.76rem;color:#52525B;font-weight:700;">Küzdőidő szabály: ${TatamiMaster.escapeHtml(idoSzabaly.teljesCimke)}</div>` : ''}
                    ${ovEsEllenfelHtml}
                    ${idoSor}
                </div>`;
            }
        }

        html += `</div>`;
    }

    html += `</div>`;
    cont.innerHTML = html;
}

// =========================================================
// 4.10 KLUBSZŰRŐ („SAJÁT EGYESÜLETEM MECCSEI”) IDŐRENDBEN + ÜTKÖZÉSJELZŐ
// =========================================================
function frissitKlubMenetrendPanel(klubNevParam = '') {
    const cont = document.getElementById('klubMenetrendContainer');
    if (!cont) return;

    const valasztottKlub = String(klubNevParam || '').trim();
    if (!valasztottKlub) {
        cont.innerHTML = '';
        return;
    }

    const esc = (s) => TatamiMaster.escapeHtml(s);
    const klubVersenyzoMap = new Map();
    for (const v of audVersenyzok) {
        if ((v.club || '').trim().toLowerCase() === valasztottKlub.toLowerCase()) {
            klubVersenyzoMap.set(v.id, v);
        }
    }

    if (klubVersenyzoMap.size === 0) {
        cont.innerHTML = `<div style="background:#FAF8F5;border:1px solid #CFC9BC;border-radius:8px;padding:12px 14px;color:#52525B;font-size:0.86rem;">Ehhez az egyesülethez még nincs regisztrált versenyző.</div>`;
        return;
    }

    const tetelek = [];
    for (const m of audMeccsek) {
        if (m.isFinished && m.competitor1Id !== null && m.competitor2Id === null) {
            const kat = audKategoriak.find(k => k.id === m.categoryId);
            const isKata = (kat && kat.matchType && kat.matchType.toUpperCase() === 'KATA');
            if (!isKata) continue;
        }
        const v1 = klubVersenyzoMap.get(m.competitor1Id);
        const v2 = klubVersenyzoMap.get(m.competitor2Id);
        if (!v1 && !v2) continue;

        const info = szamolMeccsVarhatoIdoAdatok(m);
        if (v1) {
            tetelek.push({ meccs: m, sajat: v1, isAka: true, ellenfelId: m.competitor2Id, info });
        }
        if (v2) {
            tetelek.push({ meccs: m, sajat: v2, isAka: false, ellenfelId: m.competitor1Id, info });
        }
    }

    const prior = { MOST: 0, FELKESZUL: 1, VARAKOZIK: 2, FORDULORA_VAR: 3, KESZ: 4 };
    tetelek.sort((a, b) => {
        const pa = prior[a.info.statuszKod] ?? 9;
        const pb = prior[b.info.statuszKod] ?? 9;
        if (pa !== pb) return pa - pb;
        if (a.info.becsultPerc !== b.info.becsultPerc) return a.info.becsultPerc - b.info.becsultPerc;
        return (a.meccs.matchOrder - b.meccs.matchOrder) || (a.meccs.id - b.meccs.id);
    });

    // Párhuzamos tatami-ütközések keresése (azonos klub két nyitott meccse különböző tatamin 3 percen belül)
    const nyitottak = tetelek.filter(t => t.info.statuszKod !== 'KESZ');
    const utkozesMap = new Map();
    for (let i = 0; i < nyitottak.length; i++) {
        for (let j = i + 1; j < nyitottak.length; j++) {
            const a = nyitottak[i];
            const b = nyitottak[j];
            if (a.meccs.tatamiId !== b.meccs.tatamiId && Math.abs((a.info.becsultPerc || 0) - (b.info.becsultPerc || 0)) <= 3) {
                utkozesMap.set(`${a.meccs.id}_${a.sajat.id}`, `${b.sajat.name} (${b.info.tatamiNev})`);
                utkozesMap.set(`${b.meccs.id}_${b.sajat.id}`, `${a.sajat.name} (${a.info.tatamiNev})`);
            }
        }
    }

    let html = `<div style="background:#FAF8F5;border:1.5px solid #18181B;border-radius:10px;padding:14px 16px;">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px;">
            <div>
                <strong style="font-size:1rem;color:#18181B;">${esc(valasztottKlub)} — Egyesületi Mérkőzés-menetrend (${klubVersenyzoMap.size} versenyző, ${tetelek.length} fellépés)</strong>
                <div style="font-size:0.78rem;color:#52525B;">Időrendi sorrendben az összes tatamiról &bull; Párhuzamos tatami-ütközés figyeléssel</div>
            </div>
            <button type="button" class="btn btn-outline" style="padding:4px 10px;font-size:0.76rem;" onclick="torolMikorKuzdokKereso();">
                Bezárás
            </button>
        </div>`;

    if (tetelek.length === 0) {
        html += `<div style="color:#52525B;font-size:0.86rem;">Az egyesület versenyzőinek még nincs kisorsolt mérkőzése.</div></div>`;
        cont.innerHTML = html;
        return;
    }

    html += `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:8px;">`;
    for (const t of tetelek) {
        const ellenfel = t.ellenfelId ? audVersenyzok.find(x => x.id === t.ellenfelId) : null;
        const katNev = t.info.kategoria ? t.info.kategoria.name : 'Kategória';
        const utkozesSzoveg = utkozesMap.get(`${t.meccs.id}_${t.sajat.id}`) || '';
        const isMost = t.info.statuszKod === 'MOST';
        const isFelkeszul = t.info.statuszKod === 'FELKESZUL';
        const isKesz = t.info.statuszKod === 'KESZ';

        const idoCimke = isKesz
            ? (t.meccs.winnerId === t.sajat.id ? 'GYŐZELEM' : 'LEZÁRULT')
            : (isMost ? 'MOST A TATAMIN!' : `~${t.info.varhatoIdopont} (${t.info.becsultPerc} p)`);

        const ovTag = t.info.isKata
            ? `<span style="background:#E4E0D7;color:#18181B;padding:1px 6px;border-radius:4px;font-size:0.7rem;font-weight:800;">KATA</span>`
            : `<span class="fighter-tag ${t.isAka ? 'aka-tag' : 'shiro-tag'}">${t.isAka ? 'AKA' : 'SHIRO'}</span>`;

        html += `<div style="background:#FFFFFF;border:1.5px solid ${isMost || isFelkeszul ? '#990000' : '#E4E0D7'};border-radius:8px;padding:9px 11px;opacity:${isKesz ? '0.72' : '1'};">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                <strong style="font-size:0.88rem;color:#18181B;">${ovTag} ${esc(t.sajat.name)}</strong>
                <span style="background:${isMost ? '#990000' : '#18181B'};color:#FAF8F5;padding:2px 8px;border-radius:5px;font-size:0.73rem;font-weight:800;">${esc(idoCimke)}</span>
            </div>
            <div style="font-size:0.78rem;color:#3F3F46;margin-top:3px;font-weight:700;">
                ${esc(t.info.tatamiNev)} &bull; #${t.meccs.matchOrder}. meccs &bull; ${esc(katNev)}
            </div>
            ${!t.info.isKata ? `<div style="font-size:0.76rem;color:#52525B;margin-top:2px;">Ellenfél: <strong>${ellenfel ? esc(ellenfel.name + ' (' + ellenfel.club + ')') : 'Előző kör győztese'}</strong></div>` : ''}
            ${utkozesSzoveg ? `<div style="margin-top:4px;background:#FAF5F5;border:1px solid #990000;color:#990000;padding:2px 7px;border-radius:5px;font-size:0.72rem;font-weight:800;">ÜTKÖZÉS: Ezzel egy időben küzd ${esc(utkozesSzoveg)}!</div>` : ''}
        </div>`;
    }
    html += `</div></div>`;
    cont.innerHTML = html;
}

// =========================================================
// 1. ÚJ EGYÉNI VERSENYZŐ FELVÉTELE (AKÁR TÖBB KATEGÓRIÁBA EGYSZERRE!)
// =========================================================
async function coachUjVersenyzoEsNevezes() {
    if (TatamiMaster.isNevezesLezarva()) {
        TatamiMaster.toast("A nevezés lezárult! Új versenyző vagy csapat benevezése már nem lehetséges.", "hiba");
        return;
    }

    if (!ellenorizCoachNyilvanossagNyilatkozat()) return;

    const nev = document.getElementById('coachUjNev').value.trim();
    const klub = document.getElementById('coachUjKlub').value.trim();
    const ov = document.getElementById('coachUjOv').value.trim();
    const sulyRaw = document.getElementById('coachUjSuly').value.trim();
    const suly = parseInt(sulyRaw, 10);
    const szulDatumRaw = (document.getElementById('coachUjSzulDatum')?.value || '').trim();
    const nem = (document.getElementById('coachUjNem')?.value || '').trim();

    const kijeloltKatIdk = Array.from(document.querySelectorAll('.coach-kat-cb:checked')).map(cb => parseInt(cb.value));

    if (!nev || !klub || !ov || !sulyRaw || isNaN(suly) || suly <= 0 || !szulDatumRaw || !nem) {
        const hianyzok = [];
        if (!nev) hianyzok.push('Teljes név');
        if (!klub) hianyzok.push('Klub / Egyesület');
        if (!ov) hianyzok.push('Övfokozat');
        if (!sulyRaw || isNaN(suly) || suly <= 0) hianyzok.push('Súly (kg)');
        if (!szulDatumRaw) hianyzok.push('Születési dátum');
        if (!nem) hianyzok.push('Nem');
        TatamiMaster.toast(`Hiányzó mezők: ${hianyzok.join(', ')}.`, "figyelem");
        return;
    }

    const szulNorm = TatamiMaster.normalizalSzulDatum(szulDatumRaw);
    if (!szulNorm.hasFullDate || !szulNorm.birthYear) {
        TatamiMaster.toast("Adj meg érvényes születési dátumot (Év-Hónap-Nap)!", "figyelem");
        return;
    }
    const szulEv = szulNorm.birthYear;
    const szulDatum = szulNorm.birthDate;

    if (kijeloltKatIdk.length === 0) {
        TatamiMaster.toast("Jelölj be legalább 1 kategóriát (Kata / Kumite)!", "figyelem");
        return;
    }

    const compRes = await TatamiMaster.apiSend('Competitors', 'POST', {
        name: nev,
        club: klub,
        belt: ov,
        weight: suly,
        birthYear: szulEv,
        birthDate: szulDatum,
        gender: nem,
        publicityConsentAccepted: coachPublicityConsentAccepted
    });

    if (compRes.ok) {
        const mentettVersenyzo = await compRes.json();

        for (let katId of kijeloltKatIdk) {
            await TatamiMaster.apiSend('Registrations', 'POST', {
                competitorId: mentettVersenyzo.id,
                categoryId: katId,
                publicityConsentAccepted: coachPublicityConsentAccepted
            });
        }

        const vanKata = kijeloltKatIdk.some(id => {
            const k = audKategoriak.find(x => x.id === id);
            return k && (k.matchType || '').toUpperCase() === 'KATA';
        });
        const vanKumite = kijeloltKatIdk.some(id => {
            const k = audKategoriak.find(x => x.id === id);
            return k && (k.matchType || '').toUpperCase() === 'KUMITE';
        });
        TatamiMaster.hozzadVagyFrissitKlubSablonTag(klub, {
            name: nev,
            birthDate: szulDatum,
            birthYear: szulEv,
            gender: nem || 'Férfi',
            belt: ov,
            weight: suly,
            defaultKata: vanKata,
            defaultKumite: vanKumite
        });
        const sablonKlubInp = document.getElementById('coachSablonKlubNev');
        if (sablonKlubInp && !sablonKlubInp.value) sablonKlubInp.value = klub;

        TatamiMaster.toast(`${nev} regisztrálva (${kijeloltKatIdk.length} kat.) és mentve a Csapat-sablonba!`);
        document.getElementById('coachUjNev').value = '';
        document.getElementById('coachUjOv').value = '';
        document.getElementById('coachUjSuly').value = '';
        const nemEl = document.getElementById('coachUjNem');
        if (nemEl) nemEl.value = '';
        const szulDatumEl = document.getElementById('coachUjSzulDatum');
        if (szulDatumEl) szulDatumEl.value = '';
        const szulEvEl = document.getElementById('coachUjSzulEv');
        if (szulEvEl) szulEvEl.value = '';
        const korInfoEl = document.getElementById('coachUjKorInfo');
        if (korInfoEl) korInfoEl.innerText = '';
        coachKatManualOverride = false;
        frissitCoachKategoriaAjanlas([]);
        await audienceAdatokBetoltese();
        document.getElementById('coachUjNev')?.focus();
    }
}

// =========================================================
// 2. CSAPAT KATA (TEAM KATA) NEVEZÉSE MEGLÉVŐ VERSENYZŐKBŐL
// =========================================================
async function coachTeamKataNevezes() {
    if (TatamiMaster.isNevezesLezarva()) {
        TatamiMaster.toast("A nevezés lezárult! Új csapat benevezése már nem lehetséges.", "hiba");
        return;
    }

    if (!ellenorizCoachNyilvanossagNyilatkozat()) return;

    const csapatNev = document.getElementById('teamKataCsapatNev').value.trim();
    const tag1Id = parseInt(document.getElementById('teamTag1Select').value);
    const tag2Id = parseInt(document.getElementById('teamTag2Select').value);
    const tag3Id = parseInt(document.getElementById('teamTag3Select').value);
    const katId = parseInt(document.getElementById('teamKataKategoriaSelect').value);

    if (!csapatNev || !tag1Id || !tag2Id || !katId) {
        TatamiMaster.toast("Adj meg csapatnevet, min. 2 csapattagot és kategóriát!", "figyelem");
        return;
    }

    const tagIdk = [tag1Id, tag2Id, tag3Id].filter(Boolean);
    const egyediTagIdk = [...new Set(tagIdk)];
    if (egyediTagIdk.length !== tagIdk.length) {
        TatamiMaster.toast("Ugyanazt a versenyzőt nem választhatod ki kétszer!", "hiba");
        return;
    }

    const tagObjektumok = egyediTagIdk.map(id => audVersenyzok.find(v => v.id === id)).filter(Boolean);
    const tagNevek = tagObjektumok.map(v => v.name.split(' ')[0] || v.name).join(', ');
    const klubNev = tagObjektumok[0]?.club || "Shobu HSE";
    const teljesCsapatMegnevezes = `${csapatNev} (${tagNevek})`;

    const compRes = await TatamiMaster.apiSend('Competitors', 'POST', {
        name: teljesCsapatMegnevezes,
        club: klubNev,
        belt: "TEAM KATA",
        weight: 0,
        birthYear: tagObjektumok[0]?.birthYear || 2008,
        publicityConsentAccepted: coachPublicityConsentAccepted
    });

    if (compRes.ok) {
        const mentettCsapat = await compRes.json();
        await TatamiMaster.apiSend('Registrations', 'POST', {
            competitorId: mentettCsapat.id,
            categoryId: katId,
            publicityConsentAccepted: coachPublicityConsentAccepted
        });

        TatamiMaster.toast(`"${teljesCsapatMegnevezes}" benevezve!`);
        audienceAdatokBetoltese();
    }
}

// =========================================================
// 3. MEGLÉVŐ VERSENYZŐ UTÓLAGOS NEVEZÉSE TOVÁBBI KATEGÓRIÁBA
// =========================================================
async function coachMeglevoNevezes() {
    if (TatamiMaster.isNevezesLezarva()) {
        TatamiMaster.toast("A nevezés lezárult! Új nevezés már nem adható le.", "hiba");
        return;
    }

    if (!ellenorizCoachNyilvanossagNyilatkozat()) return;

    const versId = parseInt(document.getElementById('coachMeglevoVersenyzoSelect').value);
    const katId = parseInt(document.getElementById('coachMasikKategoriaSelect').value);

    if (!versId || !katId) {
        TatamiMaster.toast("Válaszd ki a versenyzőt és a kategóriát is!", "figyelem");
        return;
    }

    const marBenneVan = audNevezesek.some(n => n.competitorId === versId && n.categoryId === katId);
    if (marBenneVan) {
        TatamiMaster.toast("Ez a versenyző már szerepel ebben a kategóriában!", "figyelem");
        return;
    }

    const res = await TatamiMaster.apiSend('Registrations', 'POST', {
        competitorId: versId,
        categoryId: katId,
        publicityConsentAccepted: coachPublicityConsentAccepted
    });

    if (res.ok) {
        TatamiMaster.toast("Sikeresen benevezve a további kategóriába!");
        audienceAdatokBetoltese();
    }
}

// =========================================================
// ÉLŐ TATAMI KÁRTYÁK VALÓS IDEJŰ ÓRÁVAL ÉS PONTSZÁMMAL
// =========================================================
function nevKereso(id) {
    let v = audVersenyzok.find(x => x.id === id);
    return v ? (TatamiMaster.escapeHtml(v.name) + ' <small style="color:#52525B;">(' + TatamiMaster.escapeHtml(v.club) + ')</small>') : 'Várakozik...';
}

function formazRovidBuntetes(b) {
    const p = parseInt(b) || 0;
    if (p === 0) return '0';
    if (p === 1) return '1 Chui';
    if (p === 2) return '2 Chui';
    if (p === 3) return '1 GENTEN';
    return 'SIKAKU';
}

function rajzolTatamiKartyak() {
    const gridEl = document.getElementById('audienceTatamiGrid');
    if (!gridEl) return;

    let html = '';
    const aktVersenyId = TatamiMaster.lekerAktualisVersenyId();

    for (let t of audTatamik) {
        let varakozoMeccsek = audMeccsek.filter(m => {
            if (m.tatamiId !== t.id || m.isFinished) return false;
            let kat = audKategoriak.find(k => k.id === m.categoryId);
            let isKata = (kat && kat.matchType && kat.matchType.toUpperCase() === 'KATA');
            return isKata ? (m.competitor1Id !== null) : (m.competitor1Id !== null && m.competitor2Id !== null);
        });

        let aktualis = varakozoMeccsek[0];
        let felkeszul = varakozoMeccsek[1];

        // Valós idejű bírói pult állapot az adott tatamihoz
        const liveAdat = TatamiMaster.safeJsonParse('tatamiAdatok_' + t.id, null);
        const liveErvenyes = liveAdat && (!liveAdat.versenyId || parseInt(liveAdat.versenyId) === aktVersenyId);

        html += '<div class="tatami-live-card">';
        html += '<div style="background: #18181B; color: #FAF8F5; padding: 12px 18px; font-size: 1.08rem; font-weight: 700; display: flex; justify-content: space-between; align-items: center; gap: 8px;">';
        html += '<span style="display:inline-flex;align-items:center;gap:8px;">' + TatamiMaster.icon('shield', 16) + '<span>' + TatamiMaster.escapeHtml(t.name) + '</span></span>';
        if (liveErvenyes && liveAdat.roundLabel) {
            const isOvertime = liveAdat.roundCode && liveAdat.roundCode !== 'ALAP' && liveAdat.roundCode !== 'KATA';
            html += `<span style="background:${isOvertime ? '#990000' : '#27272A'};color:#FAF8F5;border:1px solid rgba(255,255,255,0.25);padding:2px 9px;border-radius:999px;font-size:0.74rem;font-weight:800;">${TatamiMaster.escapeHtml(liveAdat.roundLabel)}</span>`;
        }
        html += '</div>';
        html += '<div style="padding: 18px;">';

        if (liveErvenyes && liveAdat.statusBanner && liveAdat.statusText) {
            const isOrvosi = (liveAdat.statusBanner === 'ORVOSI_APOLAS');
            html += `<div style="margin-bottom:14px;padding:10px 14px;border-radius:8px;background:${isOrvosi ? '#990000' : '#18181B'};color:#FAF8F5;font-weight:800;font-size:0.9rem;text-align:center;letter-spacing:0.6px;border:1.5px solid #FAF8F5;">
                ${TatamiMaster.escapeHtml(liveAdat.statusText)}
            </div>`;
        }

        if (aktualis) {
            let kat = audKategoriak.find(k => k.id === aktualis.categoryId);
            let isKata = (kat && kat.matchType && kat.matchType.toUpperCase() === 'KATA');
            let isDonto = (isKata && TatamiMaster.isKataDontoMeccs(aktualis.id));

            html += '<div style="margin-bottom: 15px;">';
            html += '<span class="live-badge">' + TatamiMaster.icon('play', 11) + ' ' + (isKata ? 'MOST KATÁZIK' : 'MOST KÜZD') + ' (#' + aktualis.matchOrder + ')</span> ';
            html += '<small style="color:#52525B; font-weight:700; margin-left:4px;">' + (kat ? TatamiMaster.escapeHtml(kat.name) : '') + (isDonto ? ' [TOP 6 DÖNTŐ]' : '') + '</small>';

            if (isKata) {
                html += '<div style="margin-top: 10px; font-size: 1.05rem;"><strong style="color:#18181B; display:inline-flex; align-items:center; gap:6px;">' + TatamiMaster.icon('award', 16) + ' ' + nevKereso(aktualis.competitor1Id) + '</strong></div>';
                if (liveErvenyes && liveAdat.mode === 'KATA') {
                    const sc = liveAdat.kataScores || ['-', '-', '-', '-', '-'];
                    html += `<div style="margin-top:10px;background:#FAF8F5;border:1px solid #E4E0D7;border-radius:8px;padding:8px 12px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                        <span style="font-size:0.8rem;color:#52525B;font-weight:700;">Élő bírói pontok: ${sc.map((p, idx) => `B${idx + 1}:${TatamiMaster.escapeHtml(String(p || '-'))}`).join(' | ')}</span>
                        <strong style="font-size:1.18rem;color:#18181B;">Össz: ${TatamiMaster.escapeHtml(liveAdat.kataTotal || '0.0')}</strong>
                    </div>`;
                }
            } else {
                html += '<div style="margin-top: 10px; font-size: 1rem; line-height: 1.6;"><strong style="color:#18181B;"><span class="fighter-tag aka-tag">AKA</span>' + nevKereso(aktualis.competitor1Id) + '</strong><br><span style="color:#71717A;font-size:0.82rem;font-weight:700;">VS.</span><br><strong style="color:#27272A;"><span class="fighter-tag shiro-tag">SHIRO</span>' + nevKereso(aktualis.competitor2Id) + '</strong></div>';

                // Élő Kumite Eredményjelző (Óra + Pontok + Büntetések + Korcsoport szabály)
                const idoSzab = TatamiMaster.lekerKumiteIdoSzabaly(kat);
                if (liveErvenyes && liveAdat.mode === 'KUMITE' && (!liveAdat.matchId || liveAdat.matchId === aktualis.id)) {
                    html += `<div style="margin-top:12px;background:#18181B;color:#FAF8F5;border-radius:9px;padding:10px 14px;display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:10px;text-align:center;">
                        <div style="text-align:left;">
                            <div style="font-size:0.72rem;color:#FCA5A5;font-weight:800;">AKA</div>
                            <div style="font-size:1.55rem;font-weight:900;line-height:1;">${TatamiMaster.escapeHtml(String(liveAdat.akaScore ?? 0))}</div>
                            <div style="font-size:0.72rem;color:#A1A1AA;">Bünt.: ${formazRovidBuntetes(liveAdat.akaPenalties)}</div>
                        </div>
                        <div style="background:#27272A;border:1.5px solid #52525B;border-radius:8px;padding:6px 12px;">
                            <div style="font-size:1.45rem;font-weight:900;font-variant-numeric:tabular-nums;letter-spacing:1px;">${TatamiMaster.escapeHtml(liveAdat.timer || '02:00')}</div>
                            <div style="font-size:0.68rem;color:#E4E0D7;font-weight:700;">${TatamiMaster.escapeHtml(liveAdat.roundLabel || 'ALAPIDŐ')}</div>
                        </div>
                        <div style="text-align:right;">
                            <div style="font-size:0.72rem;color:#E4E0D7;font-weight:800;">SHIRO</div>
                            <div style="font-size:1.55rem;font-weight:900;line-height:1;">${TatamiMaster.escapeHtml(String(liveAdat.shiroScore ?? 0))}</div>
                            <div style="font-size:0.72rem;color:#A1A1AA;">Bünt.: ${formazRovidBuntetes(liveAdat.shiroPenalties)}</div>
                        </div>
                    </div>`;
                } else if (idoSzab) {
                    html += `<div style="margin-top:8px;font-size:0.78rem;color:#52525B;font-weight:700;">Időszabály: ${TatamiMaster.escapeHtml(idoSzab.teljesCimke)}</div>`;
                }
            }
            html += '</div>';
        } else {
            html += '<p style="color: #71717A; margin-bottom: 15px; font-size: 0.92rem;">Jelenleg nincs aktív mérkőzés a tatamin.</p>';
        }

        if (felkeszul) {
            let felkKat = audKategoriak.find(k => k.id === felkeszul.categoryId);
            let isFelkKata = (felkKat && felkKat.matchType && felkKat.matchType.toUpperCase() === 'KATA');

            html += '<div style="border-top: 1px solid #E4E0D7; padding-top: 12px;">';
            html += '<span class="prep-badge">' + TatamiMaster.icon('clock', 12) + ' FELKÉSZÜL (#' + felkeszul.matchOrder + ')</span> ';
            html += '<small style="color:#52525B; margin-left:4px;">' + (felkKat ? TatamiMaster.escapeHtml(felkKat.name) : '') + '</small>';

            if (isFelkKata) {
                html += '<div style="margin-top: 8px; font-size: 0.92rem; color:#27272A;">' + TatamiMaster.icon('award', 14) + ' ' + nevKereso(felkeszul.competitor1Id) + '</div>';
            } else {
                html += '<div style="margin-top: 8px; font-size: 0.92rem; color:#27272A;"><span class="fighter-tag aka-tag">AKA</span>' + nevKereso(felkeszul.competitor1Id) + ' <span style="color:#71717A;">vs.</span> <span class="fighter-tag shiro-tag">SHIRO</span>' + nevKereso(felkeszul.competitor2Id) + '</div>';
            }
            html += '</div>';
        }

        if (varakozoMeccsek.length > 2) {
            html += `<div style="border-top:1px dashed #E4E0D7;margin-top:10px;padding-top:8px;font-size:0.78rem;color:#52525B;font-weight:700;">További várakozó mérkőzések ezen a tatamin: ${varakozoMeccsek.length - 2} db</div>`;
        }

        html += '</div></div>';
    }

    if (audTatamik.length === 0) {
        html = '<div class="pro-card" style="grid-column: 1 / -1; color: #52525B; text-align: center; padding: 20px;">Ehhez a versenyhez még nincs létrehozott tatami. Az adminisztrátor a Tatamik &amp; Sorsolás menüben adhat hozzá tatamit.</div>';
    }

    gridEl.innerHTML = html;
}

function audienceAgrajzFrissites() {
    const select = document.getElementById('audienceKategoriaSelect');
    const container = document.getElementById('audienceBracketContainer');
    if (!select || !container) return;

    if (audKategoriak.length === 0) {
        container.innerHTML = '<p style="margin-top:15px; color:#52525B;">Ehhez a versenyhez még nincs meghirdetett kategória.</p>';
        return;
    }

    const katId = parseInt(select.value) || (audKategoriak[0] ? audKategoriak[0].id : 0);
    if (!katId) return;
    if (document.activeElement !== select) select.value = katId;

    const kivalasztottKat = audKategoriak.find(k => k.id === katId);
    const isKata = (kivalasztottKat && kivalasztottKat.matchType && kivalasztottKat.matchType.toUpperCase() === 'KATA');
    let katMeccsek = audMeccsek.filter(m => m.categoryId === katId).sort((a, b) => a.id - b.id);

    if (katMeccsek.length === 0) {
        container.innerHTML = '<p style="margin-top:15px; color:#52525B;">A kategória sorsolása még nem történt meg.</p>';
        return;
    }

    if (isKata) {
        container.innerHTML = TatamiMaster.epitsKataRanglistaHtml(katMeccsek, audVersenyzok);
        return;
    }

    const kumiteAdatok = TatamiMaster.lekerKumiteReszletek();
    const idoSzab = TatamiMaster.lekerKumiteIdoSzabaly(kivalasztottKat);

    let jelmagyarazatHtml = '<div style="background:#FAF8F5;border:1px solid #E4E0D7;padding:7px 12px;border-radius:8px;margin-top:12px;font-size:0.78rem;display:flex;gap:10px;flex-wrap:wrap;align-items:center;">';
    if (idoSzab) {
        jelmagyarazatHtml += `<span style="background:#18181B;color:#FAF8F5;padding:2px 8px;border-radius:5px;font-weight:800;">${TatamiMaster.icon('clock', 12)} ${TatamiMaster.escapeHtml(idoSzab.teljesCimke)}</span>`;
    }
    jelmagyarazatHtml += '<span style="color:#52525B;font-weight:700;">IPP/AWA/SIK/KIK = 3p &bull; WAZ = 2p &bull; HAN = 1p</span>';
    jelmagyarazatHtml += '</div>';

    let fordulok = [];
    let osszes = katMeccsek.length;
    let isAgrajz = TatamiMaster.isKumiteAgrajz(katMeccsek);
    let brazilInfo = !isAgrajz ? TatamiMaster.elemziBrazilKumiteStruktura(katMeccsek) : null;
    let isHatFosHibrid = !isAgrajz && !brazilInfo && TatamiMaster.isKumiteHatFosHibrid(katMeccsek);

    if (isAgrajz) {
        let korMeret = (osszes + 1) / 2;
        let idx = 0;
        while (korMeret >= 1) {
            fordulok.push(katMeccsek.slice(idx, idx + korMeret));
            idx += korMeret;
            korMeret /= 2;
        }
    } else if (brazilInfo) {
        fordulok.push([...brazilInfo.csoportA, ...brazilInfo.csoportB]);
        fordulok.push([brazilInfo.rajatszas]);
        fordulok.push(brazilInfo.donto);
    } else if (isHatFosHibrid) {
        fordulok.push(katMeccsek.slice(0, 3));
        fordulok.push(katMeccsek.slice(3, 6));
    } else {
        fordulok.push(katMeccsek);
    }

    const hibridDontoPlaceholder = (dontoIdx, oldal) => {
        if (dontoIdx === 0) return oldal === 1 ? '1. selejtező győztese' : '2. selejtező győztese';
        if (dontoIdx === 1) return oldal === 1 ? '1. selejtező győztese' : '3. selejtező győztese';
        return oldal === 1 ? '2. selejtező győztese' : '3. selejtező győztese';
    };

    const brazilDontoPlaceholder = (dontoIdx, oldal) => {
        if (dontoIdx === 0) return oldal === 1 ? 'A1 (A csoport 1.)' : 'B1 (B csoport 1.)';
        if (dontoIdx === 1) return oldal === 1 ? 'A1 (A csoport 1.)' : 'A2–B2 győztese';
        return oldal === 1 ? 'B1 (B csoport 1.)' : 'A2–B2 győztese';
    };

    if (brazilInfo) {
        jelmagyarazatHtml = jelmagyarazatHtml.replace('</div>', `<span style="background:#FAF5F5;border:1px solid #990000;color:#990000;padding:2px 8px;border-radius:5px;font-weight:800;">${brazilInfo.cimke} &bull; A1/B1 → Döntő, A2 vs B2 → Rájátszás</span></div>`);
    } else if (isHatFosHibrid) {
        jelmagyarazatHtml = jelmagyarazatHtml.replace('</div>', `<span style="background:#FAF5F5;border:1px solid #990000;color:#990000;padding:2px 8px;border-radius:5px;font-weight:800;">6 fős Hibrid</span></div>`);
    }

    let html = jelmagyarazatHtml + '<div class="bracket-wrapper ' + ((isAgrajz || isHatFosHibrid || brazilInfo) ? 'is-elimination' : '') + '">';
    for (let r = 0; r < fordulok.length; r++) {
        let korCim = isAgrajz
            ? (r === fordulok.length - 1 ? `${TatamiMaster.icon('trophy', 15)} Döntő` : (r === fordulok.length - 2 ? "Elődöntők" : (r + 1) + ". Forduló"))
            : (brazilInfo
                ? (r === 0 ? `1. Csoportkör (A csoport: 3 fő, B csoport: ${brazilInfo.tipus === 'BRAZIL_5' ? '2 fő' : '3 fő'})` : (r === 1 ? '2. Rájátszás (A2 vs B2)' : `${TatamiMaster.icon('trophy', 15)} 3. Döntő Körmérkőzés (1–3. helyért)`))
                : (isHatFosHibrid
                    ? (r === 0 ? "1. Forduló: 3 Páros Kieséses Selejtező (Győztesek továbbjutnak)" : `${TatamiMaster.icon('trophy', 15)} Döntő Körmérkőzés (A 3 győztes között az 1–3. helyért)`)
                    : "Körmérkőzések"));

        html += '<div class="bracket-round"><h4>' + korCim + '</h4><div class="bracket-round-matches">';
        for (let mIdx = 0; mIdx < fordulok[r].length; mIdx++) {
            let m = fordulok[r][mIdx];
            let isBye = (m.isFinished && !m.competitor2Id);
            let akaWinner = (m.isFinished && m.winnerId === m.competitor1Id) ? "winner" : "";
            let shiroWinner = (m.isFinished && m.winnerId === m.competitor2Id) ? "winner" : "";
            let akaSzoveg = m.competitor1Id
                ? nevKereso(m.competitor1Id)
                : (brazilInfo
                    ? `<em style="color:#52525B;">${r === 1 ? 'A2 (A csoport 2.)' : brazilDontoPlaceholder(mIdx, 1)}</em>`
                    : (isHatFosHibrid && r === 1 ? `<em style="color:#52525B;">${hibridDontoPlaceholder(mIdx, 1)}</em>` : nevKereso(null)));
            let shiroSzoveg = isBye
                ? ""
                : (m.competitor2Id
                    ? nevKereso(m.competitor2Id)
                    : (brazilInfo
                        ? `<em style="color:#52525B;">${r === 1 ? 'B2 (B csoport 2.)' : brazilDontoPlaceholder(mIdx, 2)}</em>`
                        : (isHatFosHibrid && r === 1 ? `<em style="color:#52525B;">${hibridDontoPlaceholder(mIdx, 2)}</em>` : nevKereso(null))));

            let reszlet = kumiteAdatok[m.id];
            let modKod = isBye ? '' : (reszlet && reszlet.winType ? reszlet.winType : 'HANTEI');
            let modRovid = (modKod && TatamiMaster.WIN_TYPES[modKod]) ? TatamiMaster.WIN_TYPES[modKod].rovid : modKod;
            let modCimke = (modKod && TatamiMaster.WIN_TYPES[modKod]) ? TatamiMaster.WIN_TYPES[modKod].cimke : '';

            let akaJelzes = akaWinner ? (modRovid ? `<strong>[${modRovid}]</strong> ${TatamiMaster.icon('trophy', 14)}` : TatamiMaster.icon('trophy', 14)) : '';
            let shiroJelzes = shiroWinner ? (modRovid ? `<strong>[${modRovid}]</strong> ${TatamiMaster.icon('trophy', 14)}` : TatamiMaster.icon('trophy', 14)) : '';

            let extraCimke = '';
            if (brazilInfo) {
                if (r === 0) extraCimke = mIdx < 3 ? ' (A csop.)' : ' (B csop.)';
                else if (r === 1) extraCimke = ' (A2–B2 rájátszás)';
                else extraCimke = ` (${mIdx + 1}. döntő meccs)`;
            }

            html += '<div class="bracket-slot"><div class="bracket-match ' + (m.isFinished ? 'finished' : '') + '" title="' + (m.isFinished ? modCimke : '') + '">';
            html += '<div style="background:#F3F0EA; border-bottom:1px solid #E4E0D7; padding: 5px 12px; font-size:0.78rem; font-weight:700; color:#3F3F46; display:flex; justify-content:space-between;"><span>Mérkőzés #' + m.matchOrder + extraCimke + '</span><span>' + (m.isFinished ? modCimke : '') + '</span></div>';
            html += '<div class="bracket-fighter aka ' + akaWinner + '"><span><span class="fighter-tag aka-tag">AKA</span>' + akaSzoveg + '</span><span>' + akaJelzes + '</span></div>';
            html += '<div class="bracket-fighter shiro ' + shiroWinner + '"><span>' + (shiroSzoveg ? '<span class="fighter-tag shiro-tag">SHIRO</span>' + shiroSzoveg : '<em style="color:#71717A;">Erőnyerő</em>') + '</span><span>' + shiroJelzes + '</span></div>';
            html += '</div></div>';
        }
        html += '</div></div>';
    }
    html += '</div>';

    if (brazilInfo) {
        const renderKisTab = (cim, meccsekLista) => {
            const tab = TatamiMaster.szamolCsoportTabella(meccsekLista, kumiteAdatok);
            return `<div style="flex:1;min-width:260px;background:#FAF8F5;border:1px solid #CFC9BC;border-radius:10px;padding:12px 14px;">
                <h4 style="margin:0 0 8px 0;font-size:0.94rem;color:#18181B;">${cim}</h4>
                <table class="data-table" style="margin-bottom:0;font-size:0.84rem;">
                    <tr><th>Hely</th><th>Versenyző</th><th>Gy</th><th>Pont</th></tr>
                    ${tab.map((t, i) => {
                        const v = audVersenyzok.find(x => x.id === t.id);
                        return `<tr><td><strong>${i + 1}.</strong></td><td>${v ? TatamiMaster.escapeHtml(v.name + ' (' + v.club + ')') : '#' + t.id}</td><td><strong>${t.gy}</strong></td><td><strong>${t.sulyPont} p</strong></td></tr>`;
                    }).join('')}
                </table>
            </div>`;
        };
        html += `<div style="display:flex;gap:14px;flex-wrap:wrap;margin-top:20px;">
            ${renderKisTab('A csoport tabella (A1 → Döntő, A2 → Rájátszás)', brazilInfo.csoportA)}
            ${renderKisTab('B csoport tabella (B1 → Döntő, B2 → Rájátszás)', brazilInfo.csoportB)}
            ${renderKisTab('3 fős Döntő Körmérkőzés (1–3. helyért)', brazilInfo.donto)}
        </div>`;
    } else if (!isAgrajz) {
        let stat = {};
        const tabellaMeccsek = isHatFosHibrid ? katMeccsek.slice(3, 6) : katMeccsek;
        for (let m of tabellaMeccsek) {
            if (m.competitor1Id && !stat[m.competitor1Id]) stat[m.competitor1Id] = { id: m.competitor1Id, gyozelem: 0, pont: 0, modok: [] };
            if (m.competitor2Id && !stat[m.competitor2Id]) stat[m.competitor2Id] = { id: m.competitor2Id, gyozelem: 0, pont: 0, modok: [] };

            if (m.isFinished && m.winnerId && stat[m.winnerId]) {
                let reszlet = kumiteAdatok[m.id];
                let modKod = reszlet && reszlet.winType ? reszlet.winType : 'HANTEI';
                let wt = TatamiMaster.WIN_TYPES[modKod] || TatamiMaster.WIN_TYPES['HANTEI'];
                stat[m.winnerId].gyozelem++;
                stat[m.winnerId].pont += wt.pont;
                stat[m.winnerId].modok.push(wt.rovid + ' (' + wt.cimke + ')');
            }
        }

        let tabella = Object.values(stat).sort((a, b) => (b.gyozelem - a.gyozelem) || (b.pont - a.pont));
        html += '<h3 style="margin-top: 25px; margin-bottom: 10px; display:flex; align-items:center; gap:8px; color:#18181B;">' + TatamiMaster.icon('chart', 18) + '<span>Körmérkőzés Élő Tabella</span></h3>';
        html += '<table class="data-table"><tr><th>Helyezés</th><th>Versenyző</th><th>Győzelmek</th><th>Súlyozott Pontszám</th><th>Győzelmek részletezése</th></tr>';
        for (let i = 0; i < tabella.length; i++) {
            let v = audVersenyzok.find(x => x.id === tabella[i].id);
            let erem = (i < 3) ? `${TatamiMaster.icon('medal', 15)} ${i + 1}.` : (i + 1) + '.';
            html += '<tr>';
            html += '<td><strong>' + erem + '</strong></td>';
            html += '<td><strong>' + (v ? TatamiMaster.escapeHtml(v.name + ' (' + v.club + ')') : '#' + tabella[i].id) + '</strong></td>';
            html += '<td><strong>' + tabella[i].gyozelem + ' db</strong></td>';
            html += '<td style="color:#18181B; font-weight:800; font-size:1.08rem;">' + tabella[i].pont + ' pont</td>';
            html += '<td>' + (tabella[i].modok.length > 0 ? tabella[i].modok.join(', ') : '-') + '</td>';
            html += '</tr>';
        }
        html += '</table>';
    }

    container.innerHTML = html;
}

function rajzolAudienceVersenyzokTabla() {
    const cont = document.getElementById('audienceVersenyzokContainer');
    const dbEl = document.getElementById('audienceVersenyzokDb');
    if (dbEl) dbEl.innerText = audVersenyzok.length;
    if (!cont) return;

    const kovetettIdk = lekerKovetettVersenyzoIdk();
    const kereso = (document.getElementById('audienceVersenyzoKereso')?.value || '').toLowerCase().trim();
    const szurt = audVersenyzok.filter(v =>
        !kereso ||
        (v.name && v.name.toLowerCase().includes(kereso)) ||
        (v.club && v.club.toLowerCase().includes(kereso)) ||
        (v.belt && v.belt.toLowerCase().includes(kereso))
    );

    if (szurt.length === 0) {
        cont.innerHTML = `<p style="color:#71717A;margin:10px 0;">${audVersenyzok.length === 0 ? 'Erre a versenyre még nincs regisztrált versenyző.' : 'Nincs a keresésnek megfelelő versenyző ezen a versenyen.'}</p>`;
        return;
    }

    const user = TatamiMaster.lekerBejelentkezes();
    const userRole = (user && user.role) ? String(user.role).toUpperCase() : '';
    const userClub = (user && user.club) ? String(user.club).trim().toLowerCase() : '';
    const lezarva = TatamiMaster.isNevezesLezarva();

    let html = `<div style="overflow-x:auto;"><table class="data-table">
        <thead>
            <tr>
                <th>Versenyző / Csapat</th>
                <th>Klub</th>
                <th>Öv</th>
                <th>Súly</th>
                <th>Szül. dátum (Kor)</th>
                <th>Kategóriák</th>
                <th>Művelet</th>
            </tr>
        </thead>
        <tbody>`;

    for (let v of szurt) {
        const kovetve = kovetettIdk.includes(v.id);
        const isOwnOrAdmin = userRole === 'ADMIN' || ((userRole === 'COACH' || userRole === 'EDZO') && userClub && String(v.club || '').trim().toLowerCase() === userClub && !lezarva);
        const katPills = audNevezesek
            .filter(n => n.competitorId === v.id)
            .map(n => {
                const kat = audKategoriak.find(k => k.id === n.categoryId);
                if (!kat) return '';
                const torolRegGomb = isOwnOrAdmin
                    ? ` <button type="button" title="Nevezés törlése ebből a kategóriából" style="border:none;background:transparent;color:#990000;font-weight:900;cursor:pointer;padding:0 2px;margin-left:2px;" onclick="torolNevezesEdzo(${n.id}, '${TatamiMaster.escapeHtml(v.name || '').replace(/'/g, '&#39;')}', '${TatamiMaster.escapeHtml(kat.name || '').replace(/'/g, '&#39;')}')">&times;</button>`
                    : '';
                return `<span style="background:#F3F0EA;border:1px solid #CFC9BC;color:#18181B;padding:2px 8px;border-radius:10px;font-size:0.78rem;font-weight:700;display:inline-flex;align-items:center;margin:2px;">${TatamiMaster.escapeHtml(kat.name)}${torolRegGomb}</span>`;
            }).join(' ') || '<em style="color:#71717A;">Még nincs kategóriába sorolva</em>';

        const torolVersGomb = isOwnOrAdmin
            ? ` <button type="button" class="btn btn-danger" style="padding:4px 8px;font-size:0.76rem;" title="Versenyző és nevezései törlése" onclick="torolVersenyzoEdzo(${v.id}, '${TatamiMaster.escapeHtml(v.name || '').replace(/'/g, '&#39;')}')">${TatamiMaster.icon('trash', 13)}</button>`
            : '';

        html += `<tr>
            <td><strong>${TatamiMaster.escapeHtml(v.name || '-')}</strong></td>
            <td>${TatamiMaster.escapeHtml(v.club || '-')}</td>
            <td><span style="background:#F3F0EA;border:1px solid #CFC9BC;padding:2px 7px;border-radius:6px;font-weight:700;font-size:0.8rem;">${TatamiMaster.escapeHtml(v.belt || '-')}</span></td>
            <td>${v.weight ? v.weight + ' kg' : '-'}</td>
            <td>${TatamiMaster.escapeHtml(TatamiMaster.formazSzulDatumEsKor(v))}</td>
            <td>${katPills}</td>
            <td style="white-space:nowrap;">
                <button type="button" class="${kovetve ? 'btn btn-outline-green' : 'btn btn-outline-blue'}" style="padding:4px 9px;font-size:0.78rem;" onclick="ugorjVersenyzoIdobecslore(${v.id})">
                    ${TatamiMaster.icon('clock', 13)} ${kovetve ? 'Követve (Megnéz)' : 'Mikor küzd?'}
                </button>${torolVersGomb}
            </td>
        </tr>`;
    }

    html += `</tbody></table></div>`;
    cont.innerHTML = html;
}

// =========================================================
// 0. EDZŐI CSAPAT-SABLON (ÁLLANDÓ EGYESÜLETI VERSENYZŐI KERET)
// Rögzített (zárolt): Név, Születési dátum/év, Nem
// Fejlődő (módosítható): Övfokozat (belt), Súly (weight kg), Kata/Kumite indulás
// =========================================================
const SABLON_OV_OPCIOK = [
    '10. kyu', '9. kyu', '8. kyu', '7. kyu', '6. kyu',
    '5. kyu', '4. kyu', '3. kyu', '2. kyu', '1. kyu',
    '1. dan', '2. dan', '3. dan', '4. dan', '5. dan'
];

function valtsCoachNevezesFul(ful) {
    const sablonBox = document.getElementById('coachCsapatSablonBox');
    const egyeniBox = document.getElementById('coachEgyeniNevezesBox');
    const teamBox = document.getElementById('coachTeamKataBox');
    const utolagosBox = document.getElementById('coachUtolagosNevezesBox');
    const benevBox = document.getElementById('coachBenevezettekBox');

    if (sablonBox) sablonBox.style.display = (ful === 'sablon' || ful === 'all') ? 'block' : 'none';
    if (egyeniBox) egyeniBox.style.display = (ful === 'egyeni' || ful === 'all') ? 'block' : 'none';
    if (teamBox) teamBox.style.display = (ful === 'csapat' || ful === 'all') ? 'block' : 'none';
    if (utolagosBox) utolagosBox.style.display = (ful === 'csapat' || ful === 'all') ? 'flex' : 'none';
    if (benevBox) benevBox.style.display = (ful === 'benevezettek' || ful === 'all') ? 'block' : 'none';

    ['sablon', 'egyeni', 'csapat', 'benevezettek', 'all'].forEach(k => {
        const btn = document.getElementById('coachFulBtn_' + k);
        if (!btn) return;
        const aktiv = (k === ful);
        btn.className = aktiv ? 'btn btn-outline-green' : 'btn btn-outline';
        btn.style.fontWeight = aktiv ? '800' : '700';
    });

    if (ful === 'benevezettek' || ful === 'all') {
        renderCoachBenevezettek();
    }
}

function renderCoachBenevezettek() {
    const cont = document.getElementById('coachBenevezettekContainer');
    const cntEl = document.getElementById('coachBenevezettekCount');
    const user = TatamiMaster.lekerBejelentkezes();
    const role = (user && user.role) ? String(user.role).toUpperCase() : '';
    const ownClub = (user && user.club) ? String(user.club).trim().toLowerCase() : '';
    const isAdmin = role === 'ADMIN';
    const lezarva = TatamiMaster.isNevezesLezarva();

    const sajatVersenyzok = (audVersenyzok || []).filter(v => {
        if (isAdmin) return true;
        if (!ownClub) return false;
        return String(v.club || '').trim().toLowerCase() === ownClub;
    });

    if (cntEl) cntEl.innerText = String(sajatVersenyzok.length);
    if (!cont) return;

    const kereso = (document.getElementById('coachBenevezettekKereso')?.value || '').trim().toLowerCase();
    const szurt = sajatVersenyzok.filter(v => {
        if (!kereso) return true;
        const nevezettKatNevek = (audNevezesek || [])
            .filter(n => n.competitorId === v.id)
            .map(n => (audKategoriak.find(k => k.id === n.categoryId)?.name || '').toLowerCase())
            .join(' ');
        return String(v.name || '').toLowerCase().includes(kereso) ||
            String(v.club || '').toLowerCase().includes(kereso) ||
            nevezettKatNevek.includes(kereso);
    });

    if (szurt.length === 0) {
        cont.innerHTML = `<p style="color:#71717A;margin:6px 0;">${sajatVersenyzok.length === 0 ? 'Ezen a versenyen még nincs benevezett versenyződ.' : 'Nincs a keresésnek megfelelő benevezett versenyző.'}</p>`;
        return;
    }

    const esc = (s) => TatamiMaster.escapeHtml(s || '');
    const torlesEngedelyezett = isAdmin || !lezarva;

    let html = `<div style="overflow-x:auto;"><table class="data-table" style="margin-bottom:0;">
        <thead>
            <tr>
                <th>Versenyző</th>
                ${isAdmin ? '<th>Klub</th>' : ''}
                <th>Öv</th>
                <th>Súly</th>
                <th>Szül. dátum (Kor)</th>
                <th>Benevezett kategóriák</th>
                <th>Műveletek</th>
            </tr>
        </thead>
        <tbody>`;

    for (const v of szurt) {
        const regList = (audNevezesek || []).filter(n => n.competitorId === v.id);
        const hasMatch = (audMeccsek || []).some(m => m.competitor1Id === v.id || m.competitor2Id === v.id);
        const canDeleteThis = isAdmin || (torlesEngedelyezett && !hasMatch);

        const katHtml = regList.length === 0
            ? '<em style="color:#71717A;">Nincs kategóriába sorolva</em>'
            : regList.map(n => {
                const kat = audKategoriak.find(k => k.id === n.categoryId);
                if (!kat) return '';
                const xBtn = canDeleteThis
                    ? `<button type="button" title="Eltávolítás ebből a kategóriából" style="border:none;background:transparent;color:#990000;font-weight:900;cursor:pointer;padding:0 2px;margin-left:4px;" onclick="torolNevezesEdzo(${n.id}, '${esc(v.name).replace(/'/g, '&#39;')}', '${esc(kat.name).replace(/'/g, '&#39;')}')">&times;</button>`
                    : '';
                return `<span style="background:#F3F0EA;border:1px solid #CFC9BC;color:#18181B;padding:3px 8px;border-radius:10px;font-size:0.78rem;font-weight:700;display:inline-flex;align-items:center;margin:2px;">${esc(kat.name)}${xBtn}</span>`;
            }).join(' ');

        const actionHtml = canDeleteThis
            ? `<button type="button" class="btn btn-danger" style="padding:5px 10px;font-size:0.78rem;" onclick="torolVersenyzoEdzo(${v.id}, '${esc(v.name).replace(/'/g, '&#39;')}')">${TatamiMaster.icon('trash', 13)} Törlés</button>`
            : `<span style="font-size:0.75rem;color:#71717A;font-weight:700;">${hasMatch ? 'Kisorsolva' : 'Lezárva'}</span>`;

        html += `<tr>
            <td><strong>${esc(v.name)}</strong></td>
            ${isAdmin ? `<td>${esc(v.club)}</td>` : ''}
            <td>${esc(v.belt || '-')}</td>
            <td>${v.weight ? v.weight + ' kg' : '-'}</td>
            <td>${esc(TatamiMaster.formazSzulDatumEsKor(v))}</td>
            <td>${katHtml}</td>
            <td style="white-space:nowrap;">${actionHtml}</td>
        </tr>`;
    }
    html += `</tbody></table></div>`;
    cont.innerHTML = html;
}

async function torolNevezesEdzo(regId, versNev, katNev) {
    if (!confirm(`Biztosan törlöd ${versNev} nevezését a(z) "${katNev}" kategóriából?`)) return;
    const res = await TatamiMaster.apiSend('Registrations/' + regId, 'DELETE');
    if (res && res.ok) {
        TatamiMaster.toast(`${versNev} nevezése törölve (${katNev}).`);
        await audienceAdatokBetoltese();
    }
}

async function torolVersenyzoEdzo(compId, versNev) {
    if (!confirm(`Biztosan véglegesen törlöd "${versNev}" versenyzőt és az összes kategória-nevezését erről a versenyről?`)) return;
    const res = await TatamiMaster.apiSend('Competitors/' + compId, 'DELETE');
    if (res && res.ok) {
        TatamiMaster.toast(`${versNev} és nevezései törölve.`);
        await audienceAdatokBetoltese();
    } else if (res && res.json) {
        try {
            const err = await res.json();
            if (err && err.error) TatamiMaster.toast(err.error, 'hiba');
        } catch (e) {}
    }
}

function lekerCoachSablonKlub() {
    const sablonInp = document.getElementById('coachSablonKlubNev');
    if (sablonInp && sablonInp.value.trim()) return sablonInp.value.trim();

    const user = TatamiMaster.lekerBejelentkezes();
    if (user && user.club && user.club.trim()) {
        if (sablonInp) sablonInp.value = user.club.trim();
        return user.club.trim();
    }

    const ujKlubInp = document.getElementById('coachUjKlub');
    if (ujKlubInp && ujKlubInp.value.trim()) {
        if (sablonInp) sablonInp.value = ujKlubInp.value.trim();
        return ujKlubInp.value.trim();
    }

    if (sablonInp) sablonInp.value = 'Shobu HSE';
    return 'Shobu HSE';
}

function renderCoachCsapatSablon() {
    const cont = document.getElementById('coachCsapatSablonContainer');
    if (!cont) return;

    const klub = lekerCoachSablonKlub();
    const sablonLista = TatamiMaster.lekerKlubCsapatSablon(klub);
    const esc = (s) => TatamiMaster.escapeHtml(s || '');

    if (sablonLista.length === 0) {
        cont.innerHTML = `
            <div style="background:#FAF8F5;border:1px dashed #CFC9BC;border-radius:8px;padding:14px 16px;color:#52525B;font-size:0.86rem;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
                <span>A(z) <strong>${esc(klub)}</strong> egyesületnek még nincs mentett Csapat-sablonja. Vegyél fel fent új karatékákat a sablonba, vagy emeld be a már versenyre regisztrált klubtagokat!</span>
                <button type="button" class="btn btn-outline-blue" style="padding:6px 12px;font-size:0.78rem;" onclick="importalKlubVersenyzokSablonba()">
                    Meglévő Klubtagok Beemelése
                </button>
            </div>
        `;
        return;
    }

    let html = `<div style="overflow-x:auto;">
        <table class="data-table" style="margin-bottom:12px;font-size:0.84rem;">
            <thead>
                <tr>
                    <th style="width:36px;text-align:center;">
                        <input type="checkbox" title="Összes kijelölése / törlése" checked onchange="toggleOsszesSablonKijeloles(this.checked)" style="width:16px;height:16px;accent-color:#18181B;">
                    </th>
                    <th>Versenyző neve <span style="font-size:0.7rem;color:#71717A;font-weight:700;">(RÖGZÍTETT)</span></th>
                    <th>Születési idő &amp; Kor <span style="font-size:0.7rem;color:#71717A;font-weight:700;">(RÖGZÍTETT)</span></th>
                    <th>Nem <span style="font-size:0.7rem;color:#71717A;font-weight:700;">(RÖGZÍTETT)</span></th>
                    <th>Övfokozat <span style="font-size:0.7rem;color:#15803D;font-weight:800;">(FEJLŐDŐ - MÓDOSÍTHATÓ)</span></th>
                    <th>Súly (kg) <span style="font-size:0.7rem;color:#15803D;font-weight:800;">(FEJLŐDŐ - MÓDOSÍTHATÓ)</span></th>
                    <th>Indulás &amp; Ajánlott Kategória ezen a versenyen</th>
                    <th>Sablon</th>
                </tr>
            </thead>
            <tbody>`;

    for (const m of sablonLista) {
        const mId = esc(m.memberId);
        const szulKijelzes = m.birthDate ? m.birthDate : String(m.birthYear || 2010);
        const kor = TatamiMaster.szamolVersenyzoKor(m);

        // Ellenőrizzük, hogy ezen a versenyen már be van-e nevezve
        const meglevoVersenyzo = audVersenyzok.find(v =>
            (v.name || '').trim().toLowerCase() === (m.name || '').trim().toLowerCase() &&
            (v.club || '').trim().toLowerCase() === klub.toLowerCase()
        );
        const meglevoKatNevek = meglevoVersenyzo
            ? audNevezesek.filter(n => n.competitorId === meglevoVersenyzo.id)
                .map(n => audKategoriak.find(k => k.id === n.categoryId)?.name)
                .filter(Boolean)
            : [];

        // Automatikus kategória-ajánlás a rögzített születési idő és a FRISSÍTETT súly alapján
        const ajanlas = TatamiMaster.ajanljKategoriakatVersenyzonek(
            audKategoriak,
            m.birthDate || m.birthYear,
            m.weight,
            m.gender
        );
        const sajatKataId = (ajanlas.elsodlegesKataIds && ajanlas.elsodlegesKataIds.length > 0)
            ? ajanlas.elsodlegesKataIds[0]
            : (ajanlas.kataIds[0] || null);
        const sajatKumiteId = (ajanlas.elsodlegesKumiteIds && ajanlas.elsodlegesKumiteIds.length > 0)
            ? ajanlas.elsodlegesKumiteIds[0]
            : (ajanlas.kumiteIds[0] || null);
        const felnottKataId = (ajanlas.felnottKataIds && ajanlas.felnottKataIds.length > 0 && ajanlas.felnottKataIds[0] !== sajatKataId)
            ? ajanlas.felnottKataIds[0]
            : null;
        const felnottKumiteId = (ajanlas.felnottKumiteIds && ajanlas.felnottKumiteIds.length > 0 && ajanlas.felnottKumiteIds[0] !== sajatKumiteId)
            ? ajanlas.felnottKumiteIds[0]
            : null;
        const vanFelnottOpciok = Boolean(ajanlas.isSenior && (felnottKataId || felnottKumiteId));

        const ajanlottKatNevek = [];
        if (m.defaultKata && sajatKataId) {
            const kObj = audKategoriak.find(k => k.id === sajatKataId);
            if (kObj) ajanlottKatNevek.push(kObj.name);
        }
        if (m.defaultKumite && sajatKumiteId) {
            const kObj = audKategoriak.find(k => k.id === sajatKumiteId);
            if (kObj) ajanlottKatNevek.push(kObj.name);
        }
        if (vanFelnottOpciok && m.defaultAdult) {
            if (m.defaultKata && felnottKataId) {
                const fkObj = audKategoriak.find(k => k.id === felnottKataId);
                if (fkObj) ajanlottKatNevek.push(fkObj.name);
            }
            if (m.defaultKumite && felnottKumiteId) {
                const fkumObj = audKategoriak.find(k => k.id === felnottKumiteId);
                if (fkumObj) ajanlottKatNevek.push(fkumObj.name);
            }
        }

        const felnottOpcioNevek = [];
        if (vanFelnottOpciok && !m.defaultAdult) {
            if (m.defaultKata && felnottKataId) {
                const fkObj = audKategoriak.find(k => k.id === felnottKataId);
                if (fkObj) felnottOpcioNevek.push(fkObj.name);
            }
            if (m.defaultKumite && felnottKumiteId) {
                const fkumObj = audKategoriak.find(k => k.id === felnottKumiteId);
                if (fkumObj) felnottOpcioNevek.push(fkumObj.name);
            }
        }

        const ovOpciokHtml = SABLON_OV_OPCIOK.map(ov =>
            `<option value="${esc(ov)}" ${String(m.belt).toLowerCase() === ov.toLowerCase() ? 'selected' : ''}>${esc(ov)}</option>`
        ).join('') + (!SABLON_OV_OPCIOK.some(o => o.toLowerCase() === String(m.belt || '').toLowerCase())
            ? `<option value="${esc(m.belt)}" selected>${esc(m.belt)}</option>`
            : '');

        const felnottTippHtml = felnottOpcioNevek.length > 0
            ? `<div style="margin-top:2px;font-size:0.71rem;color:#52525B;">Választható Felnőtt (18-34) is: <strong>${esc(felnottOpcioNevek.join(' + '))}</strong></div>`
            : '';

        const statuszSor = meglevoKatNevek.length > 0
            ? `<div style="margin-top:4px;font-size:0.74rem;color:#15803D;font-weight:800;">MÁR BENEVEZVE: ${esc(meglevoKatNevek.join(', '))}</div>${felnottTippHtml}`
            : (ajanlottKatNevek.length > 0
                ? `<div style="margin-top:4px;font-size:0.74rem;color:#27272A;">Besorolás: <strong>${esc(ajanlottKatNevek.join(' + '))}</strong></div>${felnottTippHtml}`
                : `<div style="margin-top:4px;font-size:0.74rem;color:#990000;">Nincs pontos kor/súly találat a meghirdetett kategóriák között</div>`);

        html += `<tr style="${m.selected !== false ? '' : 'opacity:0.65;'}">
            <td style="text-align:center;">
                <input type="checkbox" ${m.selected !== false ? 'checked' : ''} onchange="valtoztatSablonTagMezo('${mId}', 'selected', this.checked)" style="width:16px;height:16px;accent-color:#18181B;">
            </td>
            <td>
                <div style="display:flex;align-items:center;gap:5px;font-weight:800;color:#18181B;">
                    ${TatamiMaster.icon('lock', 12)}
                    <span>${esc(m.name)}</span>
                </div>
            </td>
            <td>
                <div style="display:inline-flex;align-items:center;gap:4px;background:#F3F0EA;border:1px solid #CFC9BC;padding:2px 8px;border-radius:6px;font-size:0.78rem;color:#3F3F46;font-weight:700;" title="A születési dátum rögzített adat, nem módosítható">
                    ${TatamiMaster.icon('lock', 11)}
                    <span>${esc(szulKijelzes)} (${kor} év)</span>
                </div>
            </td>
            <td>
                <span style="background:#F3F0EA;border:1px solid #CFC9BC;padding:2px 7px;border-radius:6px;font-size:0.76rem;color:#3F3F46;font-weight:700;">
                    ${esc(m.gender || 'Férfi')}
                </span>
            </td>
            <td>
                <select class="input-field" style="padding:4px 8px;font-size:0.82rem;font-weight:700;min-width:105px;border-color:#18181B;" onchange="valtoztatSablonTagMezo('${mId}', 'belt', this.value)">
                    ${ovOpciokHtml}
                </select>
            </td>
            <td>
                <div style="display:inline-flex;align-items:center;gap:4px;">
                    <input type="number" class="input-field" style="padding:4px 8px;font-size:0.84rem;font-weight:800;width:76px;border-color:#18181B;" value="${m.weight || 50}" min="12" max="180" onchange="valtoztatSablonTagMezo('${mId}', 'weight', this.value)">
                    <span style="font-size:0.78rem;font-weight:700;color:#52525B;">kg</span>
                </div>
            </td>
            <td>
                <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
                    <label style="display:inline-flex;align-items:center;gap:4px;font-size:0.78rem;font-weight:700;cursor:pointer;">
                        <input type="checkbox" ${m.defaultKata ? 'checked' : ''} onchange="valtoztatSablonTagMezo('${mId}', 'defaultKata', this.checked)" style="accent-color:#18181B;"> Kata
                    </label>
                    <label style="display:inline-flex;align-items:center;gap:4px;font-size:0.78rem;font-weight:700;cursor:pointer;">
                        <input type="checkbox" ${m.defaultKumite ? 'checked' : ''} onchange="valtoztatSablonTagMezo('${mId}', 'defaultKumite', this.checked)" style="accent-color:#18181B;"> Kumite
                    </label>
                    ${vanFelnottOpciok ? `<label style="display:inline-flex;align-items:center;gap:4px;font-size:0.76rem;font-weight:800;color:#990000;cursor:pointer;" title="Senior versenyző nevezése a Felnőtt (18-34 évesek) kategóriába is">
                        <input type="checkbox" ${m.defaultAdult ? 'checked' : ''} onchange="valtoztatSablonTagMezo('${mId}', 'defaultAdult', this.checked)" style="accent-color:#990000;"> + Felnőtt (18-34)
                    </label>` : ''}
                </div>
                ${statuszSor}
            </td>
            <td style="white-space:nowrap;">
                <button type="button" class="btn btn-outline" style="padding:4px 8px;font-size:0.75rem;" onclick="torolTagCsapatSablonbol('${mId}')" title="Karatéka eltávolítása a sablonból">
                    ${TatamiMaster.icon('trash', 13)}
                </button>
            </td>
        </tr>`;
    }

    const kijeloltDb = sablonLista.filter(m => m.selected !== false).length;
    html += `</tbody></table></div>
        <div id="coachPublicityConsentBox_sablon" class="tm-legal-consent-box coach-publicity-consent-box">
            <label class="tm-legal-consent-label" for="coachPublicityConsent_sablon">
                <input type="checkbox" id="coachPublicityConsent_sablon" class="coach-publicity-consent-cb" ${coachPublicityConsentAccepted ? 'checked' : ''} required onchange="beallitCoachNyilvanossagNyilatkozat(this.checked)">
                <span>Kijelentem, hogy az általam nevezett versenyzők (16 év alatti kiskorúak esetén a törvényes képviselőik/szüleik) előzetesen hozzájárultak ahhoz, hogy nevük, egyesületük, kategóriájuk és versenyeredményeik nyilvánosan megjelenjenek a tatamimaster.hu élő közvetítési és ágrajz felületén. <span class="req">*</span></span>
            </label>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
            <span style="font-size:0.82rem;color:#52525B;font-weight:700;">
                Sablonban szereplő karatékák: <strong>${sablonLista.length} fő</strong> (Nevezésre kijelölve: <strong>${kijeloltDb} fő</strong>)
            </span>
            <div style="display:flex;gap:10px;flex-wrap:wrap;">
                <button type="button" class="btn btn-outline-blue" style="padding:9px 16px;font-size:0.84rem;font-weight:700;" onclick="mentCsapatSablonModositasok()">
                    ${TatamiMaster.icon('save', 15)} Fejlődő adatok (Öv és Súly) Mentése
                </button>
                <button type="button" id="btnCoachSablonNevez" class="btn btn-outline-green" style="padding:10px 20px;font-size:0.9rem;font-weight:800;" onclick="nevezKijeloltekCsapatSablonbol()" ${coachPublicityConsentAccepted ? '' : 'disabled'}>
                    ${TatamiMaster.icon('check', 16)} Kijelölt Versenyzők (${kijeloltDb} fő) Benevezése a Sablonból (1 Kattintással)
                </button>
            </div>
        </div>`;

    cont.innerHTML = html;
    frissitCoachNyilvanossagGombok();
}

function hozzadTagCsapatSablonhoz() {
    const klub = lekerCoachSablonKlub();
    const nevEl = document.getElementById('sablonUjNev');
    const szulEl = document.getElementById('sablonUjSzulDatum');
    const nemEl = document.getElementById('sablonUjNem');
    const ovEl = document.getElementById('sablonUjOv');
    const sulyEl = document.getElementById('sablonUjSuly');
    const kataEl = document.getElementById('sablonUjKataCb');
    const kumiteEl = document.getElementById('sablonUjKumiteCb');

    const nev = (nevEl?.value || '').trim();
    const szul = (szulEl?.value || '').trim();
    const nem = nemEl?.value || 'Férfi';
    const ov = ovEl?.value || '10. kyu';
    const suly = parseInt(sulyEl?.value || '0', 10);

    if (!nev || !szul || !suly) {
        alert("Kérlek add meg a versenyző nevét, pontos születési dátumát (Év-Hónap-Nap) és aktuális súlyát (kg) a Csapat-sablonba való felvételhez!");
        return;
    }

    const szulNorm = TatamiMaster.normalizalSzulDatum(szul);
    TatamiMaster.hozzadVagyFrissitKlubSablonTag(klub, {
        name: nev,
        birthDate: szulNorm.hasFullDate ? szulNorm.birthDate : '',
        birthYear: szulNorm.birthYear || 2010,
        gender: nem,
        belt: ov,
        weight: suly,
        defaultKata: kataEl ? kataEl.checked : true,
        defaultKumite: kumiteEl ? kumiteEl.checked : true,
        selected: true
    });

    if (nevEl) nevEl.value = '';
    if (szulEl) szulEl.value = '';
    if (sulyEl) sulyEl.value = '';

    renderCoachCsapatSablon();
    TatamiMaster.toast(`${nev} felvéve a(z) ${klub} állandó Csapat-sablonjába! (Név és születési dátum rögzítve)`);
}

function importalKlubVersenyzokSablonba() {
    const klub = lekerCoachSablonKlub();
    const klubTagok = audVersenyzok.filter(v =>
        (v.club || '').trim().toLowerCase() === klub.toLowerCase() &&
        String(v.belt || '').toUpperCase() !== 'TEAM KATA'
    );

    if (klubTagok.length === 0) {
        alert(`Jelenleg nincs a(z) „${klub}” egyesülethez tartozó versenyző ezen a versenyen. Vegyél fel új versenyzőket a fenti űrlapon!`);
        return;
    }

    for (const v of klubTagok) {
        const regKatok = audNevezesek.filter(n => n.competitorId === v.id)
            .map(n => audKategoriak.find(k => k.id === n.categoryId))
            .filter(Boolean);
        const hasKata = regKatok.length === 0 || regKatok.some(k => (k.matchType || '').toUpperCase() === 'KATA');
        const hasKumite = regKatok.length === 0 || regKatok.some(k => (k.matchType || '').toUpperCase() === 'KUMITE');

        TatamiMaster.hozzadVagyFrissitKlubSablonTag(klub, {
            name: v.name,
            birthDate: v.birthDate || '',
            birthYear: v.birthYear || 2010,
            gender: v.gender || 'Férfi',
            belt: v.belt || '10. kyu',
            weight: v.weight || 50,
            defaultKata: hasKata,
            defaultKumite: hasKumite,
            selected: true
        });
    }

    renderCoachCsapatSablon();
    TatamiMaster.toast(`${klubTagok.length} fő beemelve a(z) ${klub} Csapat-sablonjába!`);
}

function valtoztatSablonTagMezo(memberId, mezo, ertek) {
    // Kizárólag a fejlődő mezők (belt, weight, defaultKata, defaultKumite, defaultAdult, selected) módosíthatók!
    const engedelyezettMezok = ['belt', 'weight', 'defaultKata', 'defaultKumite', 'defaultAdult', 'selected'];
    if (!engedelyezettMezok.includes(mezo)) return;

    const klub = lekerCoachSablonKlub();
    const lista = TatamiMaster.lekerKlubCsapatSablon(klub);
    const tag = lista.find(m => String(m.memberId) === String(memberId));
    if (!tag) return;

    if (mezo === 'weight') {
        tag.weight = Math.max(10, parseInt(ertek, 10) || tag.weight || 50);
    } else if (mezo === 'belt') {
        tag.belt = String(ertek || tag.belt).trim();
    } else {
        tag[mezo] = Boolean(ertek);
    }

    TatamiMaster.mentKlubCsapatSablon(klub, lista);
    renderCoachCsapatSablon();
}

function toggleOsszesSablonKijeloles(checked) {
    const klub = lekerCoachSablonKlub();
    const lista = TatamiMaster.lekerKlubCsapatSablon(klub);
    for (const m of lista) {
        m.selected = Boolean(checked);
    }
    TatamiMaster.mentKlubCsapatSablon(klub, lista);
    renderCoachCsapatSablon();
}

function torolTagCsapatSablonbol(memberId) {
    const klub = lekerCoachSablonKlub();
    const lista = TatamiMaster.lekerKlubCsapatSablon(klub);
    const tag = lista.find(m => String(m.memberId) === String(memberId));
    if (!tag) return;
    if (!confirm(`Biztosan eltávolítod ${tag.name} versenyzőt a(z) ${klub} Csapat-sablonból?`)) return;

    TatamiMaster.torolKlubSablonTag(klub, memberId);
    renderCoachCsapatSablon();
    TatamiMaster.toast(`${tag.name} eltávolítva a Csapat-sablonból.`);
}

async function mentCsapatSablonModositasok() {
    const klub = lekerCoachSablonKlub();
    const lista = TatamiMaster.lekerKlubCsapatSablon(klub);
    TatamiMaster.mentKlubCsapatSablon(klub, lista, true);

    // Ha a versenyző már szerepel az aktuális versenyen, ott is szinkronizáljuk a frissített övfokozatát és súlyát!
    let frissitettDb = 0;
    for (const m of lista) {
        const meglevo = audVersenyzok.find(v =>
            (v.name || '').trim().toLowerCase() === (m.name || '').trim().toLowerCase() &&
            (v.club || '').trim().toLowerCase() === klub.toLowerCase()
        );
        if (meglevo && (meglevo.belt !== m.belt || Number(meglevo.weight) !== Number(m.weight))) {
            await TatamiMaster.apiSend('Competitors/' + meglevo.id, 'PUT', {
                id: meglevo.id,
                name: meglevo.name, // Rögzített név!
                club: meglevo.club,
                belt: m.belt,
                weight: m.weight,
                birthYear: meglevo.birthYear, // Rögzített születési év!
                birthDate: meglevo.birthDate || m.birthDate || '',
                gender: meglevo.gender || m.gender || ''
            });
            frissitettDb++;
        }
    }

    if (frissitettDb > 0) {
        await audienceAdatokBetoltese();
    }
    TatamiMaster.toast(`Csapat-sablon elmentve! (${lista.length} sablon-tag${frissitettDb > 0 ? ', ' + frissitettDb + ' benevezett versenyző öve/súlya frissítve a versenyben is' : ''})`);
}

async function nevezKijeloltekCsapatSablonbol() {
    if (TatamiMaster.isNevezesLezarva()) {
        alert("A nevezés lezárult! Új versenyzők vagy csapatok benevezése már nem lehetséges.");
        return;
    }

    if (!ellenorizCoachNyilvanossagNyilatkozat()) return;

    const klub = lekerCoachSablonKlub();
    const lista = TatamiMaster.lekerKlubCsapatSablon(klub);
    const kijeloltek = lista.filter(m => m.selected !== false);

    if (kijeloltek.length === 0) {
        alert("Jelölj ki legalább 1 versenyzőt a Csapat-sablonban a benevezéshez!");
        return;
    }

    let benevezettVersenyzoDb = 0;
    let ujNevezesDb = 0;

    for (const m of kijeloltek) {
        // 1. Megnézzük, szerepel-e már a versenyző az aktuális verseny Competitors táblájában
        let versObj = audVersenyzok.find(v =>
            (v.name || '').trim().toLowerCase() === (m.name || '').trim().toLowerCase() &&
            (v.club || '').trim().toLowerCase() === klub.toLowerCase()
        );

        if (!versObj) {
            const compRes = await TatamiMaster.apiSend('Competitors', 'POST', {
                name: m.name,
                club: klub,
                belt: m.belt || '10. kyu',
                weight: m.weight || 50,
                birthYear: m.birthYear || 2010,
                birthDate: m.birthDate || '',
                gender: m.gender || 'Férfi',
                publicityConsentAccepted: coachPublicityConsentAccepted
            });
            if (compRes && compRes.ok) {
                versObj = await compRes.json();
                audVersenyzok.push(versObj);
            }
        } else if (versObj.belt !== m.belt || Number(versObj.weight) !== Number(m.weight)) {
            // Frissítjük a fejlődő adatokat (övfokozat, súly), a név és születési idő változatlan marad
            versObj.belt = m.belt;
            versObj.weight = m.weight;
            await TatamiMaster.apiSend('Competitors/' + versObj.id, 'PUT', versObj);
        }

        if (!versObj || !versObj.id) continue;

        // 2. Meghatározzuk az ajánlott Kata / Kumite kategóriákat a versenyző rögzített kora és frissített súlya alapján
        const ajanlas = TatamiMaster.ajanljKategoriakatVersenyzonek(
            audKategoriak,
            m.birthDate || m.birthYear,
            m.weight,
            m.gender
        );
        const sajatKataId = (ajanlas.elsodlegesKataIds && ajanlas.elsodlegesKataIds.length > 0)
            ? ajanlas.elsodlegesKataIds[0]
            : (ajanlas.kataIds[0] || null);
        const sajatKumiteId = (ajanlas.elsodlegesKumiteIds && ajanlas.elsodlegesKumiteIds.length > 0)
            ? ajanlas.elsodlegesKumiteIds[0]
            : (ajanlas.kumiteIds[0] || null);
        const felnottKataId = (ajanlas.felnottKataIds && ajanlas.felnottKataIds.length > 0 && ajanlas.felnottKataIds[0] !== sajatKataId)
            ? ajanlas.felnottKataIds[0]
            : null;
        const felnottKumiteId = (ajanlas.felnottKumiteIds && ajanlas.felnottKumiteIds.length > 0 && ajanlas.felnottKumiteIds[0] !== sajatKumiteId)
            ? ajanlas.felnottKumiteIds[0]
            : null;

        const celKatIdk = [];
        if (m.defaultKata && sajatKataId) celKatIdk.push(sajatKataId);
        if (m.defaultKumite && sajatKumiteId) celKatIdk.push(sajatKumiteId);
        if (ajanlas.isSenior && m.defaultAdult) {
            if (m.defaultKata && felnottKataId && !celKatIdk.includes(felnottKataId)) celKatIdk.push(felnottKataId);
            if (m.defaultKumite && felnottKumiteId && !celKatIdk.includes(felnottKumiteId)) celKatIdk.push(felnottKumiteId);
        }

        let kapottNevezest = false;
        for (const katId of celKatIdk) {
            const marBenne = audNevezesek.some(n => n.competitorId === versObj.id && n.categoryId === katId);
            if (!marBenne) {
                const regRes = await TatamiMaster.apiSend('Registrations', 'POST', {
                    competitorId: versObj.id,
                    categoryId: katId,
                    publicityConsentAccepted: coachPublicityConsentAccepted
                });
                if (regRes && regRes.ok) {
                    ujNevezesDb++;
                    kapottNevezest = true;
                }
            } else {
                kapottNevezest = true;
            }
        }
        if (kapottNevezest) benevezettVersenyzoDb++;
    }

    await audienceAdatokBetoltese();
    TatamiMaster.toast(`Csapat-sablon nevezés kész! ${benevezettVersenyzoDb} versenyző (${ujNevezesDb} új kategórianevezés) rögzítve a frissített övfokozatokkal és súlyokkal!`);
}

