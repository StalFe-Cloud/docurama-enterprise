import type { MetadataRoute } from "next";
const privatePaths=["/admin","/settings","/documents","/templates","/sign/","/sign$","/invite/","/reset-password","/login","/welcome","/api/","/content/","/editorial/"];
/** Crawl policy is not access control. Authentication still protects private data. */
export default function robots():MetadataRoute.Robots {
  return {rules:[
    {userAgent:"*",allow:"/",disallow:privatePaths},
    // Repeat restrictions: a named group does not inherit the wildcard group.
    {userAgent:["OAI-SearchBot","ChatGPT-User"],allow:"/",disallow:privatePaths},
  ],sitemap:"https://docurama.eu/sitemap-index.xml"};
}
