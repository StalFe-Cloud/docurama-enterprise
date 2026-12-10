import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { BlogList } from "@/components/blog/blog-list";
import { validBlogSlug, getBlogTopic } from "@/lib/blog";
export const dynamic = "force-dynamic";
type Props={params:Promise<{tag:string}>};
export async function generateMetadata({params}:Props):Promise<Metadata> {
  const {tag}=await params;
  if(!validBlogSlug(tag)) notFound();
  return {title:`${getBlogTopic(tag).title} guides | Docurama`,description:`Explore practical ${getBlogTopic(tag).title} articles and related Docurama documentation.`,alternates:{canonical:`/blog/topics/${tag}`}};
}
export default async function Page({params}:Props) {
  const {tag}=await params;
  if(!validBlogSlug(tag)) notFound();
  return <BlogList tag={tag} />;
}
