import type { MetadataRoute } from "next";
import { getDocsNav } from "@/lib/docs";
import { listBlogPosts, blogTagCloud, BLOG_PAGE_SIZE } from "@/lib/blog";
import { SITE_URL, AUTHOR_PATH } from "@/lib/seo";
export const dynamic="force-dynamic";
/** Canonical public pages only. Blog URLs live in the chunked sitemap index. */
export default function sitemap():MetadataRoute.Sitemap {
  const paths=new Set(["/","/blog","/blog/topics","/docs","/developers","/verify","/security","/enterprise","/privacy","/terms","/modeles-de-contrats",AUTHOR_PATH]);
  for(const group of getDocsNav()) for(const doc of group.items){
    const slug=doc.slug.replace(/(?:^|\/)index$/, "");
    paths.add(slug?`/docs/${slug}`:"/docs");
  }
  const pages=Math.ceil(listBlogPosts().length/BLOG_PAGE_SIZE);
  for(let p=2;p<=pages;p++) paths.add(`/blog/page/${p}`);
  for(const {tag,count} of blogTagCloud()){
    paths.add(`/blog/topics/${tag}`);
    for(let p=2;p<=Math.ceil(count/BLOG_PAGE_SIZE);p++) paths.add(`/blog/topics/${tag}/page/${p}`);
  }
  // Omit lastModified when there is no reliable editorial modification date.
  return [...paths].sort().map((path)=>({url:SITE_URL+path}));
}
