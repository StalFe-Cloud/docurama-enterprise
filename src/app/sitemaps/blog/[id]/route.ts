import { listBlogPosts } from "@/lib/blog";
import { SITEMAP_CHUNK_SIZE, sitemapChunkCount, sitemapXml, XML_HEADERS } from "@/lib/seo";
export const dynamic="force-dynamic";
export async function GET(_request:Request,{params}:{params:Promise<{id:string}>}){
  const {id}=await params;
  if(!/^(0|[1-9]\d{0,5})\.xml$/.test(id)) return new Response("Not found",{status:404});
  const page=Number(id.slice(0,-4));
  const posts=listBlogPosts();
  if(page>=sitemapChunkCount(posts.length)) return new Response("Not found",{status:404});
  return new Response(sitemapXml(posts.slice(page*SITEMAP_CHUNK_SIZE,(page+1)*SITEMAP_CHUNK_SIZE)),{headers:XML_HEADERS});
}
