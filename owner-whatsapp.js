/* LolaDesk — owner-whatsapp.js: "LolaDesk on WhatsApp", the owner's yes or no.
   <div data-owner-whatsapp>                 Settings: always there, shows the current state.
   <div data-owner-whatsapp data-mode="ask"> Dashboard: asks once, gone after an answer.
   Talks to /api/owner-whatsapp. Team members who aren't the owner see nothing. */
(function () {
  'use strict';
  const hosts = [...document.querySelectorAll('[data-owner-whatsapp]')];
  if (!hosts.length) return;
  let token = ''; try { token = localStorage.getItem('loladesk_token') || ''; } catch (_) {}
  if (!token) return;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => String(n || '').replace(/^\+1(\d{3})(\d{3})(\d{4})$/, '($1) $2-$3');
  const call = async (body) => {
    const r = await fetch('/api/owner-whatsapp', { method: body ? 'POST' : 'GET', headers: Object.assign({ Authorization: 'Bearer ' + token }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || 'Couldn’t save. Try again.');
    return j;
  };
  const style = document.createElement('style');
  style.textContent = `.owa{background:var(--surface,#121214);border:1px solid var(--border,#1e1e22);border-radius:18px;padding:22px;margin-bottom:24px;color:var(--text,#f2f2f5)}
.owa-top{display:flex;gap:14px;align-items:flex-start}
.owa-ic{width:40px;height:40px;border-radius:12px;background:#25d366;display:grid;place-items:center;flex:none}
.owa h3{font-size:16px;font-weight:600;letter-spacing:-.01em;margin:0 0 4px}
.owa p{font-size:13.5px;line-height:1.5;color:var(--text2,#a3a3ab);margin:0}
.owa-row{display:flex;gap:10px;flex-wrap:wrap;margin-top:16px;align-items:center}
.owa input{flex:1 1 180px;min-width:0;background:var(--bg2,#0c0c0e);border:1px solid var(--border2,#28282e);border-radius:11px;padding:12px 13px;color:inherit;font:inherit;font-size:16px}
.owa button,.owa a.owa-b{border-radius:11px;padding:12px 18px;min-height:44px;font:inherit;font-size:13.5px;font-weight:600;cursor:pointer;text-decoration:none;box-sizing:border-box}
.owa .owa-yes{background:#25d366;color:#06210f;border:0}
.owa .owa-no{background:none;border:1px solid var(--border2,#28282e);color:var(--text2,#a3a3ab)}
.owa button:disabled{opacity:.55}
.owa :focus-visible{outline:2px solid #25d366;outline-offset:2px}
.owa-fine{font-size:12px!important;margin-top:12px!important}
.owa-err{color:#ff8a8a!important;margin-top:10px!important}
.owa-err:empty{display:none}`;
  document.head.appendChild(style);
  const ICON = '<div class="owa-ic" aria-hidden="true"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20l1.3-4A8.2 8.2 0 1 1 8.200 18.900z"/><path d="M9 9.300c0 3 2.700 5.700 5.700 5.700l.9-1.600-2-1-.9.900c-.900-.400-1.600-1.100-2-2l.9-.9-1-2z"/></svg></div>';

  function draw(host, s) {
    const ask = host.dataset.mode === 'ask';
    if (ask && s.decided) {
      if (!host.dataset.answered) { host.innerHTML = ''; return; }
    }
    const open = s.line ? '<a class="owa-b owa-no" target="_blank" rel="noopener" href="https://wa.me/' + esc(s.line.replace(/\D/g, '')) + '">Message LolaDesk</a>' : '';
    let body;
    if (s.on) {
      const say = s.stopped ? 'You replied STOP, so nothing is being sent. Text START to ' + esc(fmt(s.line) || 'LolaDesk') + ' to turn it back on.'
        : s.line ? 'Messages come to ' + esc(fmt(s.phone)) + '.' : 'Lola will message ' + esc(fmt(s.phone)) + ' when our WhatsApp line opens. Until then you’ll get normal texts.';
      body = '<div class="owa-top">' + ICON + '<div><h3>' + (s.line ? 'Your Lola is on WhatsApp' : 'WhatsApp is saved') + '</h3><p>' + say + '</p></div></div><div class="owa-row">' + open + (ask ? '<button type="button" class="owa-no" data-x="close">Done</button>' : '<button type="button" class="owa-no" data-x="off">Turn off</button>') + '</div>';
    } else {
      body = '<div class="owa-top">' + ICON + '<div><h3>Your Lola, on WhatsApp</h3><p>Client messages and account notices come to you in one chat. Reply to ask Lola about your day, your clients or LolaDesk.</p></div></div>'
        + '<div class="owa-row"><input type="tel" inputmode="tel" autocomplete="tel" aria-label="Your cell number" placeholder="(305) 555-0123" value="' + esc(fmt(s.phone)) + '"/><button type="button" class="owa-yes" data-x="on">Turn on</button>' + (ask ? '<button type="button" class="owa-no" data-x="off">No thanks</button>' : open) + '</div>'
        + '<p class="owa-fine">By turning this on you agree to get WhatsApp messages from LolaDesk. Reply STOP any time.' + (ask ? '' : ' If it’s off, you still get important notices by text and email.') + '</p>';
    }
    host.innerHTML = '<section class="owa" aria-label="LolaDesk on WhatsApp">' + body + '<p class="owa-err" role="alert"></p></section>';
    host.querySelectorAll('[data-x]').forEach((b) => b.addEventListener('click', async () => {
      const x = b.dataset.x, err = host.querySelector('.owa-err'), input = host.querySelector('input');
      if (x === 'close') { host.innerHTML = ''; return; }
      if (x === 'on' && String(input.value).replace(/\D/g, '').length < 10) { err.textContent = 'Add your full cell number.'; input.focus(); return; }
      b.disabled = true; err.textContent = '';
      try {
        const next = await call(x === 'on' ? { on: true, phone: input.value } : { on: false });
        if (ask && x === 'on') host.dataset.answered = '1';
        draw(host, next);
      } catch (e) { err.textContent = e.message; b.disabled = false; }
    }));
  }
  call().then((s) => hosts.forEach((h) => draw(h, s))).catch(() => {});
})();
