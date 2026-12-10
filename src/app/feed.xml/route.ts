import { listBlogPosts } from "@/lib/blog";
import { SITE_URL, xmlEscape, XML_HEADERS } from "@/lib/seo";
export const dynamic="force-dynamic";
export function GET(){
  const posts=listBlogPosts().slice(0,50);
  const items=posts.map((p)=>`<item><title>${xmlEscape(p.title)}</title><link>${SITE_URL}/blog/${p.slug}</link><guid isPermaLink="true">${SITE_URL}/blog/${p.slug}</guid><pubDate>${new Date(`${p.date}T00:00:00Z`).toUTCString()}</pubDate><dc:creator>${xmlEscape(p.author)}</dc:creator><description>${xmlEscape(p.description)}</description></item>`).join("");
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>Docurama Knowledge</title><link>${SITE_URL}/blog</link><description>Document signing, evidence and workflow guides.</description><language>en</language><atom:link href="${SITE_URL}/feed.xml" rel="self" type="application/rss+xml"/>${items}</channel></rss>`,{headers:{...XML_HEADERS,"Content-Type":"application/rss+xml; charset=utf-8"}});
}
