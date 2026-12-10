import type { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";
import { BlogList } from "@/components/blog/blog-list";
import { validBlogSlug, getBlogTopic } from "@/lib/blog";
export const dynamic = "force-dynamic";
type Props={params:Promise<{tag:string;page:string}>};
export async function generateMetadata({params}:Props):Promise<Metadata> {
  const {tag,page}=await params;
  if(!validBlogSlug(tag)) notFound();
  return {title:`${getBlogTopic(tag).title} guides: page ${page} | Docurama`,alternates:{canonical:page==="1"?`/blog/topics/${tag}`:`/blog/topics/${tag}/page/${page}`}};
}
export default async function Page({params}:Props) {
  const {tag,page}=await params;
  if(!validBlogSlug(tag)||!/^[1-9]\d{0,5}$/.test(page)) notFound();
  if(page==="1") permanentRedirect(`/blog/topics/${tag}`);
  return <BlogList tag={tag} page={Number(page)} />;
}
