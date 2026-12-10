import type { Metadata } from "next";
import Link from "next/link";
import { BlogLayout } from "@/components/blog/blog-layout";
import { listBlogPosts } from "@/lib/blog";
import { authorSchema, safeJsonLd, BLOG_AUTHOR, SITE_URL, AUTHOR_PATH } from "@/lib/seo";
export const dynamic="force-dynamic";
export const metadata:Metadata={title:"Sriram Rajan | Docurama Knowledge",description:"Articles by Sriram Rajan on document workflows, signing evidence and operations.",alternates:{canonical:AUTHOR_PATH}};
export default function AuthorPage(){
  const posts=listBlogPosts().filter((p)=>p.author===BLOG_AUTHOR);
  return <BlogLayout>
    <script type="application/ld+json" dangerouslySetInnerHTML={{__html:safeJsonLd({"@context":"https://schema.org","@type":"ProfilePage",url:SITE_URL+AUTHOR_PATH,mainEntity:authorSchema(BLOG_AUTHOR)})}}/>
    <div className="max-w-3xl"><Link className="text-sm underline" href="/blog">Docurama Knowledge</Link><h1 className="mt-6 text-4xl font-bold">Sriram Rajan</h1>
      <p className="mt-5 text-lg leading-8 text-muted-foreground">Writing about document preparation, signing workflows, evidence and practical operations for Docurama.</p>
      <p className="mt-4 text-sm leading-7">Product guides are linked to the relevant documentation. Examples are illustrative rather than customer testimonials or legal determinations. Report a correction to <a className="underline" href="mailto:support@docurama.eu">the editorial team</a>.</p>
      <h2 className="mt-10 text-2xl font-semibold">Recent articles</h2><div className="mt-5 space-y-5">{posts.slice(0,48).map((p)=><article key={p.slug} className="rounded-xl border p-5"><h3 className="font-semibold"><Link href={`/blog/${p.slug}`}>{p.title}</Link></h3><p className="mt-2 text-sm text-muted-foreground">{p.description}</p></article>)}</div>
      <p className="mt-8"><Link className="underline" href="/blog">Explore the complete library</Link></p>
    </div>
  </BlogLayout>;
}
