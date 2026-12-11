"use client";
export default function Error({reset}:{error:Error&{digest?:string};reset:()=>void}){return <main className="page"><div className="container panel"><h1>We hit a snag.</h1><p className="muted">Your data is safe. Please try again.</p><button className="primary" onClick={()=>reset()}>Try again</button></div></main>}
