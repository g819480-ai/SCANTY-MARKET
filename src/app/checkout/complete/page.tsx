"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { api } from "../../ui";
export default function CheckoutCompletePage(){const [message,setMessage]=useState("Verifying your payment…");useEffect(()=>{const reference=new URLSearchParams(location.search).get("reference");if(!reference){setMessage("No payment reference was supplied.");return}api("checkout/verify",{method:"POST",body:JSON.stringify({reference})}).then(()=>setMessage("Payment verified. Your downloads are ready in Orders.")).catch(e=>setMessage(e.message))},[]);return <main className="page authWrap"><div className="authCard"><div className="eyebrow">Checkout</div><h1>Almost there.</h1><p className="muted">{message}</p><Link className="primary" href="/orders">View orders</Link></div></main>}
