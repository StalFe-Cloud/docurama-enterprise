import { listBlogPosts, getBlogPost } from "@/lib/blog";
import { SITE_URL, TEXT_HEADERS } from "@/lib/seo";
export const dynamic="force-dynamic";
const SIZE=25;
export async function GET(_request:Request,{params}:{params:Promise<{id:string}>}){
 const {id}=await params;
 if(!/^(0|[1-9]\d{0,5})\.txt$/.test(id))return new Response("Not found",{status:404});
 const page=Number(id.slice(0,-4));const all=listBlogPosts();
 if(page>=Math.ceil(all.length/SIZE))return new Response("Not found",{status:404});
 const text=all.slice(page*SIZE,(page+1)*SIZE).map((s)=>{const p=getBlogPost(s.slug);return p?`# ${p.title}\n\nCanonical: ${SITE_URL}/blog/${p.slug}\nAuthor: ${p.author}\nPublished: ${p.date}\n\n${p.content}`:"";}).join("\n\n---\n\n");
 return new Response(`# Docurama article text: part ${page+1}\n\n${text}\n`,{headers:TEXT_HEADERS});
}
