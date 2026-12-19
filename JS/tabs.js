function frissitAccordionFejlecAllapot(sectionEl, isOpen) {
    if (!sectionEl) return;
    const panelWrapper = sectionEl.closest('.admin-accordion-panel');
    if (panelWrapper) {
        panelWrapper.classList.toggle('open', isOpen);
    }
    const headerBtn = panelWrapper ? panelWrapper.querySelector('.admin-accordion-header') : null;
    if (headerBtn) {
        headerBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
        const statusText = headerBtn.querySelector('.acc-toggle-text');
        if (statusText) {
            statusText.textContent = isOpen ? 'Bezárás' : 'Lenyitás';
        }
    }
}

function szinkronizalAktivTabJelolok(tabId) {
    const tabBtns = document.getElementsByClassName('tab-btn');
    for (let i = 0; i < tabBtns.length; i++) {
        tabBtns[i].classList.remove('active');
        tabBtns[i].setAttribute('aria-selected', 'false');
        const onClickAttr = tabBtns[i].getAttribute('onclick') || '';
        const dataTab = tabBtns[i].getAttribute('data-tab') || '';
        if (dataTab === tabId || onClickAttr.includes(`'${tabId}'`) || onClickAttr.includes(`"${tabId}"`)) {
            tabBtns[i].classList.add('active');
            tabBtns[i].setAttribute('aria-selected', 'true');
        }
    }

    const stepCards = document.getElementsByClassName('admin-step-card');
    for (let i = 0; i < stepCards.length; i++) {
        stepCards[i].classList.remove('active');
        const stepTab = stepCards[i].getAttribute('data-tab') || '';
        if (stepTab === tabId) {
            stepCards[i].classList.add('active');
        }
    }
}

function openTab(evt, tabId, scrollToTabs = false) {
    let targetDrawer = null;
    let targetScrollEl = null;

    if (tabId === 'tab-nevezesek') {
        tabId = 'tab-versenyzok';
        targetDrawer = document.getElementById('adminOsszesNevezesDrawer');
        if (targetDrawer) {
            targetDrawer.open = true;
            targetScrollEl = targetDrawer;
        }
    } else if (tabId === 'tab-agrajz') {
        tabId = 'tab-tatamik';
        targetScrollEl = document.getElementById('agrajzPanelCard');
    }

    const tabContents = document.getElementsByClassName('tab-content');
    for (let i = 0; i < tabContents.length; i++) {
        tabContents[i].style.display = 'none';
        tabContents[i].classList.remove('active');
        frissitAccordionFejlecAllapot(tabContents[i], false);
    }

    szinkronizalAktivTabJelolok(tabId);

    const target = document.getElementById(tabId);
    if (target) {
        target.style.display = 'block';
        target.classList.add('active');
        frissitAccordionFejlecAllapot(target, true);
        try {
            sessionStorage.setItem('tatamiAdminAktivTab', tabId);
        } catch (e) {}
    }

    if (evt && evt.currentTarget && evt.currentTarget.classList && evt.currentTarget.classList.contains('tab-btn')) {
        evt.currentTarget.classList.add('active');
    }

    if (scrollToTabs && (targetScrollEl || target)) {
        const navBar = document.getElementById('adminQuickStepNavBar');
        const panelWrapper = targetScrollEl || target.closest('.admin-accordion-panel') || navBar || target;
        setTimeout(() => {
            panelWrapper.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 40);
    }
}

function toggleAccordionTab(tabId, evt) {
    if (evt) {
        evt.preventDefault();
    }
    const target = document.getElementById(tabId);
    if (!target) return;

    const panelWrapper = target.closest('.admin-accordion-panel');
    if (!panelWrapper) {
        openTab(null, tabId, false);
        return;
    }

    const isCurrentlyOpen = target.classList.contains('active') || target.style.display === 'block';
    if (isCurrentlyOpen) {
        target.style.display = 'none';
        target.classList.remove('active');
        frissitAccordionFejlecAllapot(target, false);
    } else {
        target.style.display = 'block';
        target.classList.add('active');
        frissitAccordionFejlecAllapot(target, true);
        szinkronizalAktivTabJelolok(tabId);
    }
}

function expandAllAdminTabs() {
    const tabContents = document.getElementsByClassName('tab-content');
    for (let i = 0; i < tabContents.length; i++) {
        tabContents[i].style.display = 'block';
        tabContents[i].classList.add('active');
        frissitAccordionFejlecAllapot(tabContents[i], true);
    }
    document.querySelectorAll('.admin-tool-drawer').forEach(d => { d.open = true; });
    document.querySelectorAll('.admin-section-box.collapsed').forEach(box => {
        box.classList.remove('collapsed');
        const btnText = box.querySelector('.subbox-toggle-text');
        if (btnText) btnText.textContent = 'Összecsukás';
    });
}

function collapseAllAdminTabs() {
    document.querySelectorAll('.admin-tool-drawer').forEach(d => { d.open = false; });
    const hasAccordion = document.querySelector('.admin-accordion-panel');
    if (!hasAccordion) {
        openTab(null, 'tab-versenyzok', false);
        return;
    }
    const tabContents = document.getElementsByClassName('tab-content');
    for (let i = 0; i < tabContents.length; i++) {
        tabContents[i].style.display = 'none';
        tabContents[i].classList.remove('active');
        frissitAccordionFejlecAllapot(tabContents[i], false);
    }
}

function ugorjAdminTabra(tabId, scrollToTabs = false) {
    openTab(null, tabId, scrollToTabs);
}

function initAdminAlapTabEsMenuk() {
    const hash = window.location.hash ? window.location.hash.replace(/^#/, '') : '';
    if (hash && hash.startsWith('tab-') && document.getElementById(hash)) {
        openTab(null, hash, true);
        return;
    }

    let mentettTab = '';
    try {
        mentettTab = sessionStorage.getItem('tatamiAdminAktivTab') || '';
    } catch (e) {}

    const alapTab = (mentettTab && document.getElementById(mentettTab))
        ? mentettTab
        : (document.getElementById('tab-versenyzok') ? 'tab-versenyzok' : 'tab-versenyek');

    const vanNyitott = Array.from(document.getElementsByClassName('tab-content'))
        .some(el => el.classList.contains('active') || el.style.display === 'block');

    if (!vanNyitott && document.getElementById(alapTab)) {
        openTab(null, alapTab, false);
    }
}

window.addEventListener('DOMContentLoaded', () => {
    initAdminAlapTabEsMenuk();
    document.addEventListener('click', (e) => {
        document.querySelectorAll('details.tm-header-menu[open]').forEach(menu => {
            if (!menu.contains(e.target)) {
                menu.removeAttribute('open');
            }
        });
    });
});
window.addEventListener('hashchange', initAdminAlapTabEsMenuk);
