/* RichManAssets — home page interactions */
(function () {
  var reduce = window.matchMedia('(prefers-reduced-motion:reduce)').matches;
  var $ = function (s, r) { return (r || document).querySelector(s); };

  /* ---- LOADER ---- */
  var loaderHidden = false;
  function hideLoader() {
    if (loaderHidden) return;
    loaderHidden = true;
    var l = $('#loader');
    document.documentElement.classList.remove('loading');
    if (l) l.classList.add('done');
  }
  if (document.readyState === 'complete') setTimeout(hideLoader, 500);
  else window.addEventListener('load', function () { setTimeout(hideLoader, 500); });
  setTimeout(hideLoader, 1800);

  /* ---- ANCHOR SCROLL (native smooth scroll, no external lib) ---- */
  function initAnchorScroll() {
    document.querySelectorAll('a[href^="#"]').forEach(function (a) {
      a.addEventListener('click', function (e) {
        var id = a.getAttribute('href');
        if (id.length < 2) return;
        var el = document.querySelector(id);
        if (!el) return;
        e.preventDefault();
        var y = el.getBoundingClientRect().top + window.scrollY - 40;
        window.scrollTo({ top: y, behavior: reduce ? 'auto' : 'smooth' });
      });
    });
  }

  /* ---- HERO CAROUSEL ---- */
  function initHero() {
    var track    = $('#heroTrack');
    var dotsEl   = $('#heroDots');
    if (!track) return;
    var slideEls = [].slice.call(track.querySelectorAll('.hero-slide'));
    var dotEls   = dotsEl ? [].slice.call(dotsEl.querySelectorAll('button')) : [];
    var idx = 0, timer = null;

    function show(n) {
      idx = (n + slideEls.length) % slideEls.length;
      slideEls.forEach(function (s, i) { s.classList.toggle('is-active', i === idx); });
      dotEls.forEach(function (d, i) { d.classList.toggle('on', i === idx); });
    }
    function play() { stop(); if (!reduce) timer = setInterval(function () { show(idx + 1); }, 6000); }
    function stop() { clearInterval(timer); timer = null; }

    dotEls.forEach(function (d) { d.addEventListener('click', function () { show(+d.dataset.i); play(); }); });
    var hero = $('.hero');
    if (hero) { hero.addEventListener('mouseenter', stop); hero.addEventListener('mouseleave', play); }
    play();
  }

  /* ---- SEARCH TABS ---- */
  function initSearch() {
    var tabs = $('#searchTabs');
    if (!tabs) return;
    tabs.addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b) return;
      tabs.querySelectorAll('button').forEach(function (x) { x.classList.remove('on'); });
      b.classList.add('on');
      var sl = $('#sListing');
      if (sl) sl.value = b.dataset.val;
    });
  }

  /* ---- NAV ---- */
  function initNav() {
    var nav = $('#nav');
    if (!nav) return;
    var onScroll = function () { nav.classList.toggle('solid', window.scrollY > window.innerHeight * 0.7); };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
  }

  /* ---- ENQUIRY FORM (homepage inline) ---- */
  function initForm() {
    var lf = $('#leadForm');
    if (!lf) return;
    lf.addEventListener('submit', async function (e) {
      e.preventDefault();
      var data = new FormData(lf);
      var res = await fetch('/enquiry', { method: 'POST', body: new URLSearchParams(data) });
      if (res.ok) {
        var fb = lf.querySelector('.form-body');
        var ok = lf.querySelector('.ok-msg');
        if (fb) fb.style.display = 'none';
        if (ok) ok.style.display = 'block';
      }
    });
  }

  /* ---- DRAG SCROLL ---- */
  function initDragScroll(outerId) {
    // Native CSS touch scroll handles touch & wheel smoothly without stealing card clicks
  }

  /* ---- TABS FILTERING ---- */
  function initTabs() {
    function setupFilter(tabsId, gridId, cardSelector, dataAttr, outerId, showMoreBtnId) {
      var tabs  = $('#' + tabsId);
      var grid  = $('#' + gridId);
      var outer = outerId ? $('#' + outerId) : null;
      if (!tabs || !grid) return;
      tabs.addEventListener('click', function (e) {
        var btn = e.target.closest('button');
        if (!btn) return;
        tabs.querySelectorAll('button').forEach(function (b) { b.classList.remove('on'); });
        btn.classList.add('on');

        var filterVal = btn.dataset.filter || btn.dataset.sector;
        var cards = grid.querySelectorAll(cardSelector);

        cards.forEach(function (card) {
          var cardVal = card.dataset[dataAttr];
          var matches = filterVal === 'all' || cardVal === filterVal;
          card.classList.toggle('is-hidden', !matches);
        });

        if (outer) outer.scrollLeft = 0;
      });
    }

    setupFilter('interiorTabs', 'interiorGrid', '.int-card', 'type', 'interiorOuter');
    setupFilter('bankTabs', 'bankGrid', '.bank-card', 'sector');
  }

  /* ---- HOME EMI CALCULATOR ---- */
  function initHomeEmi() {
    var amtInput = $('#slideAmount');
    var tenureInput = $('#slideTenure');
    var rateInput = $('#slideRate');
    if (!amtInput || !tenureInput || !rateInput) return;

    var amtVal = $('#slideAmtVal');
    var tenureVal = $('#slideTenureVal');
    var rateVal = $('#slideRateVal');
    
    var emiResult = $('#homeEmiVal');
    var emiTotal = $('#homeEmiTotal');
    var emiInterest = $('#homeEmiInterest');

    function fmt(n) {
      if (n >= 10000000) return '₹' + (n / 10000000).toFixed(2) + ' Cr';
      if (n >= 100000) return '₹' + (n / 100000).toFixed(2) + ' L';
      return '₹' + n.toLocaleString('en-IN');
    }

    function calculate() {
      var P = parseFloat(amtInput.value) || 0;
      var tenureYrs = parseFloat(tenureInput.value) || 0;
      var R = parseFloat(rateInput.value) || 0;

      amtVal.textContent = fmt(P);
      tenureVal.textContent = tenureYrs + ' Years';
      rateVal.textContent = R.toFixed(1) + '% p.a.';

      var r = R / 1200;
      var n = tenureYrs * 12;
      
      if (!P || !r || !n) return;
      var emi = P * r * Math.pow(1 + r, n) / (Math.pow(1 + r, n) - 1);
      var total = emi * n;
      var interest = total - P;

      var roundEmi = Math.round(emi);
      var emiStr = roundEmi.toLocaleString('en-IN');
      var parts = emiStr.split(',');
      var whole = parts[0];
      var dec = parts.slice(1).join(',');
      
      emiResult.innerHTML = '₹' + whole + (dec ? ',<span class="it">' + dec + '</span>' : '');
      emiTotal.textContent = fmt(Math.round(total));
      emiInterest.textContent = fmt(Math.round(interest));
    }

    [amtInput, tenureInput, rateInput].forEach(function (el) {
      el.addEventListener('input', calculate);
    });

    calculate();
  }

  /* ---- FAQ ACCORDION ---- */
  function initFaq() {
    var items = document.querySelectorAll('.faq-item');
    if (!items.length) return;
    items.forEach(function (item, i) {
      var q = item.querySelector('.faq-q');
      var a = item.querySelector('.faq-answer');
      if (!q || !a) return;
      var id = 'faq-a-' + i;
      a.id = id;
      q.setAttribute('role', 'button');
      q.setAttribute('tabindex', '0');
      q.setAttribute('aria-expanded', i === 0 ? 'true' : 'false');
      q.setAttribute('aria-controls', id);
      if (i !== 0) item.classList.add('is-collapsed');
      function toggle() {
        var open = !item.classList.contains('is-collapsed');
        item.classList.toggle('is-collapsed', open);
        q.setAttribute('aria-expanded', String(!open));
      }
      q.addEventListener('click', toggle);
      q.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
      });
    });
  }

  function init() {
    initHero();
    initSearch();
    initNav();
    initForm();
    initTabs();
    initHomeEmi();
    initAnchorScroll();
    initFaq();
    // drag-scroll for themed property strips + interior
    initDragScroll('saleOuter');
    initDragScroll('rentOuter');
    initDragScroll('commercialOuter');
    initDragScroll('landOuter');
    initDragScroll('interiorOuter');
  }

  if (document.readyState !== 'loading') init();
  else document.addEventListener('DOMContentLoaded', init);
})();
