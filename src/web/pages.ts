export const esc = (s: unknown): string =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const CSS = `:root{color-scheme:light dark;--bg:#fff;--fg:#0d0d0d;--mut:#5d5d5d;--card:#f7f7f7;--bd:#e5e5e5;--ac:#0b7a57;--bad:#b3261e}
@media(prefers-color-scheme:dark){:root{--bg:#121212;--fg:#f5f5f5;--mut:#a8a8a8;--card:#1e1e1e;--bd:#2e2e2e;--ac:#35c794;--bad:#ff8a80}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif}
main{max-width:34rem;margin:0 auto;padding:1.25rem 16px 3rem}h1{font-size:1.35rem}.card{background:var(--card);border:1px solid var(--bd);border-radius:16px;padding:1.25rem;margin:1rem 0}
a{color:var(--ac)}:focus-visible{outline:2px solid var(--ac);outline-offset:2px}
.mut{color:var(--mut);font-size:.9rem}input,button{font:inherit;padding:.65rem .8rem;border-radius:12px;border:1px solid var(--bd);background:var(--bg);color:var(--fg);width:100%;margin:.3rem 0}
button{cursor:pointer;background:var(--fg);color:var(--bg);border:0;border-radius:999px;font-weight:600}button.sec{background:transparent;color:var(--fg);border:1px solid var(--bd)}button.bad{background:#b3261e;color:#fff}
.row{display:flex;gap:.6rem}.row>*{flex:1}pre{white-space:pre-wrap;word-break:break-word;margin:.4rem 0}.err{color:var(--bad)}img.qr{width:200px;height:200px;image-rendering:pixelated;background:#fff;padding:6px;border-radius:8px}`;

export function page(title: string, body: string, opts: { csrf?: string; script?: boolean } = {}): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(title)} - WhatsApp Agent</title>
${opts.csrf ? `<meta name="csrf" content="${esc(opts.csrf)}">` : ""}<style>${CSS}</style></head><body><main>${body}</main>
${opts.script === false ? "" : '<script src="/assets/owner.js" defer></script>'}</body></html>`;
}

export const csrfField = (t: string) => `<input type="hidden" name="_csrf" value="${esc(t)}">`;

/** Browser-side WebAuthn glue. Served as a static asset so CSP can forbid inline scripts. */
export const OWNER_JS = `
const b2buf=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/').padEnd(Math.ceil(s.length/4)*4,'=')),c=>c.charCodeAt(0)).buffer;
const buf2b=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const csrf=()=>document.querySelector('meta[name=csrf]')?.content||'';
async function post(url,body){const r=await fetch(url,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrf()},body:JSON.stringify(body||{}),credentials:'same-origin'});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||('HTTP '+r.status));return j}
function say(m,bad){const e=document.getElementById('msg');if(e){e.textContent=m;e.className=bad?'err':'mut'}}
async function passkeyLogin(next){
  const {options,challengeId}=await post('/login/passkey/options');
  options.challenge=b2buf(options.challenge);(options.allowCredentials||[]).forEach(c=>c.id=b2buf(c.id));
  const c=await navigator.credentials.get({publicKey:options});
  const res=await post('/login/passkey/verify',{challengeId,next,response:{id:c.id,rawId:buf2b(c.rawId),type:c.type,clientExtensionResults:c.getClientExtensionResults(),response:{authenticatorData:buf2b(c.response.authenticatorData),clientDataJSON:buf2b(c.response.clientDataJSON),signature:buf2b(c.response.signature),userHandle:c.response.userHandle?buf2b(c.response.userHandle):undefined}}});
  location.href=res.next||'/security';
}
async function passkeyRegister(){
  const {options,challengeId}=await post('/security/passkey/options');
  options.challenge=b2buf(options.challenge);options.user.id=b2buf(options.user.id);(options.excludeCredentials||[]).forEach(c=>c.id=b2buf(c.id));
  const c=await navigator.credentials.create({publicKey:options});
  await post('/security/passkey/verify',{challengeId,response:{id:c.id,rawId:buf2b(c.rawId),type:c.type,clientExtensionResults:c.getClientExtensionResults(),response:{attestationObject:buf2b(c.response.attestationObject),clientDataJSON:buf2b(c.response.clientDataJSON),transports:c.response.getTransports?c.response.getTransports():[]}}});
  location.reload();
}
document.addEventListener('click',async e=>{
  const b=e.target.closest('[data-action]');if(!b)return;
  try{
    if(b.dataset.action==='passkey-login'){say('Waiting for your passkey...');await passkeyLogin(b.dataset.next)}
    if(b.dataset.action==='passkey-register'){say('Waiting for your device...');await passkeyRegister()}
  }catch(err){say(err.message==='The operation either timed out or was not allowed.'?'Passkey cancelled or unavailable.':err.message,true)}
});
if(!window.PublicKeyCredential)document.querySelectorAll('[data-action^=passkey]').forEach(b=>b.hidden=true);
`;
