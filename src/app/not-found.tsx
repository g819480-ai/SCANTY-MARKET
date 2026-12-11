import Link from "next/link";
export default function NotFound(){return <main className="page"><div className="container panel"><div className="eyebrow">404</div><h1 className="pageTitle">That page wandered off.</h1><p className="muted">The product or page you requested does not exist.</p><Link className="primary" href="/products">Back to marketplace</Link></div></main>}
