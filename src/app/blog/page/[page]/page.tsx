import type { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";
import { BlogList } from "@/components/blog/blog-list";
export const dynamic = "force-dynamic";
type Props = {params:Promise<{page:string}>};
export async function generateMetadata({params}:Props):Promise<Metadata> {
  const {page}=await params;
  return {title:`Knowledge articles: page ${page} | Docurama`,alternates:{canonical:page==="1"?"/blog":`/blog/page/${page}`}};
}
export default async function Page({params}:Props) {
  const {page}=await params;
  if(!/^[1-9]\d{0,5}$/.test(page)) notFound();
  if(page==="1") permanentRedirect("/blog");
  return <BlogList page={Number(page)} />;
}
