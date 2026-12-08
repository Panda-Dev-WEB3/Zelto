/* Zelto product interactions. Published Framer components own layout and motion. */
(() => {
  'use strict';
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const icons = {
    github: '<path d="M12 2a10 10 0 0 0-3.16 19.49c.5.09.68-.22.68-.48v-1.86c-2.78.6-3.37-1.18-3.37-1.18-.45-1.16-1.11-1.47-1.11-1.47-.91-.62.07-.61.07-.61 1 .07 1.53 1.03 1.53 1.03.89 1.53 2.34 1.09 2.91.83.09-.65.35-1.09.63-1.34-2.22-.25-4.55-1.11-4.55-4.94 0-1.09.39-1.99 1.03-2.69-.1-.25-.45-1.27.1-2.65 0 0 .84-.27 2.75 1.03a9.6 9.6 0 0 1 5 0c1.91-1.3 2.75-1.03 2.75-1.03.55 1.38.2 2.4.1 2.65.64.7 1.03 1.6 1.03 2.69 0 3.84-2.34 4.69-4.57 4.94.36.31.68.92.68 1.85V21c0 .27.18.58.69.48A10 10 0 0 0 12 2Z"/>',
    telegram: '<path d="M22.1 3.2 18.7 20c-.3 1.2-1 1.5-2.1.9l-5.2-3.9-2.5 2.4c-.3.3-.5.5-1 .5l.4-5.4 9.8-8.9c.4-.4-.1-.6-.6-.2L5.3 13.1.5 11.6c-1.1-.3-1.1-1.1.2-1.6L19.8 2.6c.9-.3 2.5-.3 2.3.6Z"/>',
    x: '<path d="M18.9 2H22l-6.78 7.75L23.2 22h-6.25l-4.9-7.43L5.55 22H2.4l8.2-9.38L.8 2h6.4l4.44 6.74L18.9 2Zm-1.1 18h1.73L6.26 3.88H4.4L17.8 20Z"/>'
  };
  let dialog, opener;
  function modal(title, message) {
    if (!dialog) {
      dialog = document.createElement('dialog'); dialog.className = 'zelto-dialog';
      dialog.setAttribute('aria-labelledby', 'zelto-dialog-title');
      dialog.innerHTML = '<button class="zelto-close" aria-label="Close popup">×</button><span class="zelto-eyebrow">ZELTO NEOBANK</span><h2 id="zelto-dialog-title"></h2><p></p><button class="zelto-button" data-close>Got it</button>';
      document.body.append(dialog);
      const close = () => dialog.close();
      $('.zelto-close',dialog).onclick = close; $('[data-close]',dialog).onclick = close;
      dialog.addEventListener('click', e => {const r=dialog.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)close();});
      dialog.addEventListener('close',()=>{document.documentElement.classList.remove('zelto-modal-open');opener?.focus({preventScroll:true});});
    }
    opener = document.activeElement;
    $('h2',dialog).textContent=title; $('p',dialog).textContent=message;
    if(!dialog.open)dialog.showModal();
    document.documentElement.classList.add('zelto-modal-open');
  }

  const socialTarget = e => e.target.closest?.('a[href*="#social-"]');
  function openSocial(e) {
    const social=socialTarget(e);if(!social)return;
    e.preventDefault();e.stopImmediatePropagation();social.focus({preventScroll:true});
    const name=social.getAttribute('aria-label')||'Zelto';modal('Coming soon',`Zelto on ${name} is coming soon.`);
  }
  // Framer handles pointer-up before the browser click, so intercept both.
  document.addEventListener('pointerdown',e=>{if(socialTarget(e)){e.preventDefault();e.stopImmediatePropagation();}},true);
  document.addEventListener('pointerup',openSocial,true);
  document.addEventListener('click',openSocial,true);
  document.addEventListener('keydown',e=>{if((e.key===' '||e.key==='Enter')&&socialTarget(e))openSocial(e);},true);
  // Forms on the marketing site never transmit personal information.
  document.addEventListener('submit',e=>{if(!e.target.classList.contains('zelto-local-form')){e.preventDefault();e.stopImmediatePropagation();}},true);
  function enhance() {
    stickyNav();extraSections();headingLevels();
    $$('a[href="/account"]:not([data-account-link])').forEach(a=>a.setAttribute('href','/dashboard'));
    if(location.pathname.replace(/\/$/,'')==='/account'){const h=$('h1');if(h&&h.textContent.replace(/\s/g,'')!=='YourAccount')h.textContent='Your Account';}
    const pageRoute=location.pathname.replace(/\/$/,'')||'/';
    const pageTitle=window.__zeltoPageTitles?.[pageRoute];if(pageTitle&&document.title!==pageTitle)document.title=pageTitle;
    $$('a[href*="#social-"]').forEach(a=>{if(a.textContent.trim().startsWith('Explore the technology'))a.setAttribute('href','/technology');});
    $$('a[href^="./"],a[href^="../"]').forEach(a=>{const url=new URL(a.getAttribute('href'),location.origin+(location.pathname.replace(/\/$/,'')||'/'));a.setAttribute('href',url.pathname+url.search+url.hash);});
    $$('[data-framer-name="Social Links"]').forEach(group => {
      const anchors=$$('a',group);
      anchors.forEach((a,i)=>{
        const key=['github','telegram','x'][i];
        if(!key){a.style.display='none';return;}
        if(a.dataset.zeltoSocial===key)return;
        a.dataset.zeltoSocial=key;a.href='#social-'+key;a.removeAttribute('target');a.setAttribute('role','button');
        a.setAttribute('aria-label',{github:'GitHub',telegram:'Telegram',x:'X'}[key]);
        a.classList.add('zelto-social');
        const svg=document.createElement('span');svg.className='zelto-social-icon';svg.innerHTML=`<svg viewBox="0 0 24 24" aria-hidden="true">${icons[key]}</svg>`;a.append(svg);
      });
    });
    $$('a[href*="#social-"]:not([data-zelto-social])').forEach(a=>{
      const key=a.getAttribute('href').split('#social-')[1];if(!icons[key]){a.style.display='none';return;}
      a.dataset.zeltoSocial=key;a.removeAttribute('target');a.setAttribute('role','button');a.setAttribute('aria-label',{github:'GitHub',telegram:'Telegram',x:'X'}[key]);a.classList.add('zelto-social');
      const span=document.createElement('span');span.className='zelto-social-icon';span.innerHTML=`<svg viewBox="0 0 24 24" aria-hidden="true">${icons[key]}</svg>`;a.append(span);
    });
    $$('[data-framer-name="Subscribe"] form,[data-framer-name="Explore"] form').forEach(form=>{
      if(form.parentElement.querySelector('.zelto-footer-actions'))return;
      const box=document.createElement('div');box.className='zelto-footer-actions';
      box.innerHTML='<a href="/technology">Explore the technology</a><a href="/dashboard">OPEN DASHBOARD</a>';
      form.parentElement.append(box);
    });
    $$('form[data-framer-name="Contact Form"]').forEach(form=>{
      if(form.parentElement.querySelector('.zelto-account'))return;
      const app=document.createElement('section');app.className='zelto-account';app.setAttribute('aria-label','Zelto account');
      form.parentElement.append(app); renderAccount(app,'Overview');
    });
    const route=location.pathname.replace(/\/$/,'')||'/';
    const routeImages=window.__zeltoRouteAssets?.[route]||{};
    $$('img').forEach(img=>{
      const current=img.getAttribute('src');
      const source=current!==img.dataset.zeltoTarget&&routeImages[current]?current:(img.dataset.zeltoSource||current);
      const target=routeImages[source];if(/\/(control-\d|label-)/.test(source)){img.dataset.zeltoDecor=source.includes('label-')?'photo-strip':'photo';}
      if(target){img.dataset.zeltoSource=source;img.dataset.zeltoTarget=target;if(current!==target)img.src=target;if(target==='/assets/zelto-hero.webp'){const set='/assets/zelto-hero-640.webp 640w, /assets/zelto-hero-960.webp 960w, /assets/zelto-hero.webp 1448w';if(img.getAttribute('srcset')!==set)img.setAttribute('srcset',set);img.sizes='100vw';img.loading='eager';img.decoding='async';img.setAttribute('fetchpriority','high');img.alt='Purple architectural portrait with an ivory jacket';}else if(img.hasAttribute('srcset')&&!window.__zeltoImageWidths?.[target])img.removeAttribute('srcset');}
      responsive(img);
      const alt=window.__zeltoRouteAssetAlt?.[target]||window.__zeltoAssetAlt?.[current];if(alt&&img.alt!==alt.replace(/\s*—\s*/g,', '))img.alt=alt.replace(/\s*—\s*/g,', ');
    });
  }
  // Outline without skipped levels (M8c, accessibility): the design's h4/h6 titles read as the next level down.
  function headingLevels(){let prev=0;$$('h1,h2,h3,h4,h5,h6').forEach(h=>{if(!h.checkVisibility?.())return;const n=Number(h.tagName[1]);const level=Math.min(n,prev+1);if(level!==n){if(h.getAttribute('aria-level')!==String(level))h.setAttribute('aria-level',String(level));}else if(h.hasAttribute('aria-level'))h.removeAttribute('aria-level');prev=level;});}
  // Smaller files for smaller slots (M8c): srcset from the generated variants, the page's own sizes, lazy below the hero.
  function responsive(img){const url=img.getAttribute('src');const ws=window.__zeltoImageWidths?.[url];if(!ws)return;const base=url.replace(/\.[a-z]+$/,'');const set=ws.slice(0,-1).map(w=>`${base}.w${w}.webp ${w}w`).concat(`${url} ${ws[ws.length-1]}w`).join(', ');if(img.getAttribute('srcset')!==set)img.setAttribute('srcset',set);if(!img.getAttribute('sizes'))img.sizes='100vw';if(img.getAttribute('loading')!=='lazy')img.loading='lazy';}
  function renderAccount(app, tab) {
    const items=[['Dashboard','Your daily overview','Your balance, card, cashback, and latest activity in one place.'],['Card','One card you keep','Review card details, reload your balance, or freeze spending and revoke automatic reload access.'],['Payments','USDC between people','Send USDC to another Zelto account using an eight-digit account number.'],['Activity','A record you can keep','Filter your transactions, inspect each reference, and export monthly CSV statements.'],['Rewards','Cashback in your account','Review eligible activity and claim your weekly USDC cashback.'],['Controls','Your rules, clearly','Set your reload floor, target, and limits. Manage passkeys and optional recovery access.']];
    app.innerHTML='<div class="zelto-account-heading"><span class="zelto-eyebrow">YOUR ACCOUNT</span><span class="zelto-status">On Elysium</span></div><h2>Everything in its place.</h2><p class="zelto-muted">Your passkey-owned balance and reloadable card work together, with a clear boundary between them.</p><div class="zelto-account-links">'+items.map(([key,title,text])=>'<a href="/dashboard?tab='+key+'"><strong>'+title+'</strong><span>'+text+'</span><b aria-hidden="true">↗</b></a>').join('')+'</div>';
  }
  function stickyNav(){
    if(document.querySelector('.zelto-sticky-nav'))return;
    const nav=document.createElement('header');nav.className='zelto-sticky-nav';
    nav.innerHTML='<a class="zelto-nav-brand" href="/" aria-label="Zelto home">zelto</a><button class="zelto-menu-toggle" aria-label="Open navigation" aria-expanded="false" aria-controls="zelto-nav-links"><span></span><span></span></button><nav id="zelto-nav-links" aria-label="Main navigation"><a href="/">Home</a><a href="/about">About</a><a href="/technology">Technology</a><a href="/account" data-account-link>Your Account</a><a href="/insights">Insights</a><a class="zelto-nav-dashboard" href="/dashboard">Dashboard <span aria-hidden="true">↗</span></a></nav>';
    document.body.append(nav);const toggle=$('button',nav);toggle.onclick=()=>{const on=toggle.getAttribute('aria-expanded')!=='true';toggle.setAttribute('aria-expanded',String(on));toggle.setAttribute('aria-label',on?'Close navigation':'Open navigation');nav.classList.toggle('is-open',on);};
    nav.addEventListener('keydown',e=>{if(e.key==='Escape'){nav.classList.remove('is-open');toggle.setAttribute('aria-expanded','false');toggle.focus();}});
    nav.addEventListener('click',e=>{if(e.target.closest('a')){nav.classList.remove('is-open');toggle.setAttribute('aria-expanded','false');}});
    const scroll=()=>nav.classList.toggle('is-scrolled',scrollY>30);addEventListener('scroll',scroll,{passive:true});scroll();
  }
  function extraSections(){
    const route=location.pathname.replace(/\/$/,'')||'/';
    if(!['/','/account'].includes(route))return;
    const existing=document.getElementById('zelto-extra-sections');
    if(existing&&existing.dataset.route!==route)existing.remove();
    const anchor=route==='/'?$('[data-framer-name="FAQ Section"]'):$('[data-framer-name="Form Section"]');
    if(!anchor||document.getElementById('zelto-extra-sections'))return;
    const wrapper=document.createElement('div');wrapper.id='zelto-extra-sections';
    wrapper.dataset.route=route;
    wrapper.innerHTML=route==='/account'?'<iframe id="zelto-era-dial" src="/sections/era-dial.html" title="Your everyday flow, six steps" loading="lazy" scrolling="no"></iframe>':'<iframe id="zelto-segment-stack" src="/sections/segment-stack.html" title="Account, card, and control" loading="lazy" scrolling="no"></iframe>';
    if(route==='/account')anchor.after(wrapper);else anchor.before(wrapper);
  }
  addEventListener('message',e=>{if(e.origin!==location.origin||e.data?.type!=='zelto-section-size')return;const frame=document.getElementById('zelto-'+e.data.id);if(frame&&e.source===frame.contentWindow&&Number.isFinite(e.data.height))frame.style.height=Math.min(4000,Math.max(400,e.data.height))+'px';});
  // The dashboard is an independent application; always leave Framer's router.
  const dashboardTarget=e=>e.target.closest?.('a[href^="/dashboard"],a[href="/account"]:not([data-account-link])');
  document.addEventListener('click',e=>{const a=dashboardTarget(e);if(!a||e.ctrlKey||e.metaKey||e.shiftKey||e.altKey)return;e.preventDefault();e.stopImmediatePropagation();location.assign(a.getAttribute('href').replace(/^\/account$/, '/dashboard'));},true);
  document.addEventListener('pointerup',e=>{if(dashboardTarget(e))e.stopImmediatePropagation();},true);
  let queued=false;
  let ready=false;
  // Leave the initial server tree intact until the native runtime has committed.
  document.addEventListener('framer:pageview',()=>{requestAnimationFrame(()=>requestAnimationFrame(()=>{ready=true;enhance();}));});
  new MutationObserver(()=>{if(queued)return;queued=true;requestAnimationFrame(()=>{queued=false;if(ready&&document.body)enhance();});}).observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['src','srcset']});
  if(!document.querySelector('script[src*="script_main"]')){ready=true;if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',enhance);else enhance();}
  // Testnet notice (M8c): the product runs on a test network until mainnet. Remove at mainnet (M10).
  const testnetNotice=()=>{if(!document.body||document.querySelector('.zelto-testnet'))return;const p=document.createElement('p');p.className='zelto-testnet';p.setAttribute('role','note');p.innerHTML='<strong>Testnet</strong> Zelto runs on a test network for now: test USDC and test cards only. <a href="/dashboard">Try the dashboard</a>';document.body.appendChild(p);};
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',testnetNotice);else testnetNotice();
})();
