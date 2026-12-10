import { listBlogPosts } from "@/lib/blog";
import { getDocsNav, getDocArticle } from "@/lib/docs";
import { SITE_URL, TEXT_HEADERS } from "@/lib/seo";
export const dynamic="force-dynamic";
/** Full docs plus a complete bounded-shard directory, not a 250 MB response. */
export function GET(){
 const docs=getDocsNav().flatMap((g)=>g.items).map((entry)=>{const d=getDocArticle(entry.slug?entry.slug.split("/"):[]);return d?`# ${d.meta.title}\n\nCanonical: ${SITE_URL}/docs/${entry.slug.replace(/(?:^|\/)index$/,"")}\n\n${d.content}`:"";}).join("\n\n---\n\n");
 const parts=Array.from({length:Math.ceil(listBlogPosts().length/25)},(_,i)=>`- [Complete article text: part ${i+1}](${SITE_URL}/llms/articles/${i}.txt)`).join("\n");
 return new Response(`# Docurama: full documentation and complete article directory\n\nThe full article corpus is divided into parts of at most 25 complete articles to keep retrieval bounded. Every article also has a canonical HTML URL and a plain.txt view.\n\n## Article text parts\n\n${parts}\n\n## Public documentation\n\n${docs}\n`,{headers:TEXT_HEADERS});
}
