import { ProductDetail } from "../../ui";
export default async function ProductPage({params}:{params:Promise<{slug:string}>}){const {slug}=await params;return <ProductDetail slug={slug}/>}
