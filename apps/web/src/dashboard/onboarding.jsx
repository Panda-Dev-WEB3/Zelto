import React,{useState} from 'react';
import {createAccount,signIn} from './session';

const supported=()=>typeof window!=='undefined'&&!!window.PublicKeyCredential&&!!navigator.credentials;

// First screen: create a passkey-owned account, or sign in with an existing passkey. No password, no email.
export function Onboarding({onSignedIn}){
 const [busy,setBusy]=useState(''),[error,setError]=useState('');
 const go=async(kind)=>{if(busy)return;setBusy(kind);setError('');try{onSignedIn(kind==='create'?await createAccount():await signIn());}catch(e){setError(e?.name==='NotAllowedError'?'The passkey prompt was closed. Try again when you are ready.':e?.message||'That did not work. Try again.');}finally{setBusy('');}};
 return <main className="workspace-page onboarding"><div className="w2"><header className="w2__top"><a className="w2__brand" href="/" aria-label="Zelto home"><i><img src="/assets/zelto-logo.webp" alt=""/></i>zelto</a></header>
  <section className="w2__card onboarding-card"><span className="eyebrow">YOUR USDC ACCOUNT</span><h1>One card.<br/>A balance you choose.</h1>
   <p>Your account is secured by a passkey on this device: Face ID, Touch ID, Windows Hello or your phone’s screen lock. Zelto never holds a key to it.</p>
   {!supported()&&<p className="form-error" role="alert">This browser does not support passkeys. Use a current version of Safari, Chrome, Edge or Firefox.</p>}
   <div className="button-row"><button className="pill-button primary" disabled={!!busy||!supported()} onClick={()=>go('create')}>{busy==='create'?'Waiting for your passkey…':'Create your account'}</button><button className="pill-button" disabled={!!busy||!supported()} onClick={()=>go('signin')}>{busy==='signin'?'Waiting for your passkey…':'Sign in with a passkey'}</button></div>
   {error&&<p className="form-error" role="alert">{error}</p>}
   <p className="muted">Creating an account asks for your passkey twice: once to create it, once to sign in.</p>
  </section></div></main>;
}
