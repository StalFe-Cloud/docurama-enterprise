import type { Metadata } from "next";
import { BlogList } from "@/components/blog/blog-list";
export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  robots:{index:true,follow:true,"max-snippet":-1},
  title:"Document signing guides and workflow knowledge | Docurama",
  description:"Practical articles about document preparation, email-link signing, consent, verification, templates and reliable operations.",
  alternates:{canonical:"/blog",types:{"application/rss+xml":"/feed.xml"}},
  openGraph:{type:"website",title:"Docurama Knowledge",url:"https://docurama.eu/blog"},
};
export default function BlogIndexPage() { return <BlogList />; }
