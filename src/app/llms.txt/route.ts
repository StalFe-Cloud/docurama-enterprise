import { listBlogPosts } from "@/lib/blog";
import { getDocsNav } from "@/lib/docs";
import { SITE_URL, TEXT_HEADERS } from "@/lib/seo";
export const dynamic="force-dynamic";
export function GET(){
  const docs=getDocsNav().flatMap((g)=>g.items).map((d)=>`- [${d.title}](${SITE_URL}/docs/${d.slug.replace(/(?:^|\/)index$/,"")}): ${d.description}`).join("\n");
  const posts=listBlogPosts().slice(0,40).map((p)=>`- [${p.title}](${SITE_URL}/blog/${p.slug}): ${p.description}`).join("\n");
  return new Response(`# Docurama\n\n> Document workflows, electronic signing and sealed completion evidence.\n\n## Product scope\n\nThe signing flow records the contract terms, each signer's adopted signature, explicit consent and a sealed evidence manifest. Completed documents can be issued as PAdES signed PDFs with RFC 3161 timestamps from the configured timestamp authority, and signers can be asked for a one-time code sent by email or SMS. Docurama does not provide qualified electronic signatures, and using it does not by itself make a workflow 21 CFR Part 11 compliant. Hosting and integration behavior depend on deployment. Public verification reports a record; it is not independent signer-identity verification.\n\n## Entry points\n\n- [Documentation](${SITE_URL}/docs)\n- [Knowledge library](${SITE_URL}/blog)\n- [Assurance limits](${SITE_URL}/docs/compliance/eidas)\n- [Full public text](${SITE_URL}/llms-full.txt)\n- [Sitemap index](${SITE_URL}/sitemap-index.xml)\n\n## Documentation\n\n${docs}\n\n## Recent articles\n\n${posts}\n\nThis index contains public editorial material only. Drafts, customer documents, recipient links, credentials and workspace data are not included.\n`,{headers:TEXT_HEADERS});
}
