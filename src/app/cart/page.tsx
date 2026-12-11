"use client";
import Link from "next/link";
import { useEffect,useState } from "react";
export default function CartPage(){const [count,setCount]=useState(0);useEffect(()=>{try{setCount(JSON.parse(localStorage.getItem("scanty-cart")||"[]").length)}catch{setCount(0)}},[]);return <main className="page"><div className="container"><div className="eyebrow">Your bag</div><h1 className="pageTitle">Ready when you are.</h1><div className="panel"><p>{count?`${count} product${count===1?"":"s"} saved for checkout.`:"Your bag is empty."}</p><Link className="primary" href={count?"/dashboard":"/products"}>{count?"Continue to checkout":"Explore products"}</Link></div></div></main>}
