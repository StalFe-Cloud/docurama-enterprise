import fs from 'node:fs';
import path from 'node:path';
import { parsePost } from '../../src/lib/blog.ts';
const dir=path.join(process.cwd(),'content/blog');
const posts=[];
for(const file of fs.readdirSync(dir).filter((f)=>f.endsWith('.md')).sort()){
 const parsed=parsePost(file.slice(0,-3),fs.readFileSync(path.join(dir,file),'utf8'));
 if(!parsed) throw new Error(`Invalid article: ${file}`);
 const {content,...summary}=parsed;posts.push(summary);
}
posts.sort((a,b)=>b.date.localeCompare(a.date)||a.slug.localeCompare(b.slug));
fs.writeFileSync(path.join(dir,'index.json'),JSON.stringify({version:1,posts})+'\n');
console.log(`Indexed ${posts.length} article summaries; no full bodies in index.json.`);
