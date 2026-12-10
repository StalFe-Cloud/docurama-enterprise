import { listBlogPosts } from "@/lib/blog";
import { SITE_URL, sitemapChunkCount, xmlEscape, XML_HEADERS } from "@/lib/seo";
export const dynamic="force-dynamic";
export function GET(){
  const urls=[`${SITE_URL}/sitemap.xml`,...Array.from({length:sitemapChunkCount(listBlogPosts().length)},(_,i)=>`${SITE_URL}/sitemap-blog-${i}.xml`)];
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map((url)=>`<sitemap><loc>${xmlEscape(url)}</loc></sitemap>`).join("")}</sitemapindex>`,{headers:XML_HEADERS});
}
