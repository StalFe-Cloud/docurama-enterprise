import { getBlogPost } from "@/lib/blog";
import { SITE_URL, TEXT_HEADERS } from "@/lib/seo";
export const dynamic="force-dynamic";
export async function GET(_request:Request,{params}:{params:Promise<{slug:string}>}){
 const {slug}=await params;const post=getBlogPost(slug);
 if(!post)return new Response("Not found",{status:404});
 return new Response(`# ${post.title}\n\nAuthor: ${post.author}\nPublished: ${post.date}\nCanonical: ${SITE_URL}/blog/${post.slug}\n\n${post.content}\n`,{headers:{...TEXT_HEADERS,Link:`<${SITE_URL}/blog/${post.slug}>; rel="canonical"`}});
}
