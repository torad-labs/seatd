#!/bin/sh
# From the repository root: sh docs/render-handbook.sh
# Edit the wiki chapters, or the shell outside the generated region in handbook.html.
# Optional: pass a new directory to stage extensionless links for GitHub Wiki.
set -eu
WIKI_OUT="${1-}" bun - <<'JS'
import { mkdir, readdir, copyFile } from "node:fs/promises";
const sidebar = await Bun.file("wiki/_Sidebar.md").text();
const pages = [...sidebar.split("**Programming**\n")[1].split("\n\n")[0]
  .matchAll(/^- \[(.+?)\]\(([\w-]+)\)$/gm)];
const ids = new Set(pages.map(row => row[2]));
const out = process.env.WIKI_OUT;
if (out) await mkdir(out);
const path = "docs/handbook.html";
const shell = await Bun.file(path).text();
const chapters = [];
for (const [, label, id] of pages) {
  const source = await Bun.file("wiki/"+id+".md").text();
  const links = source.replace(/\]\(([\w-]+)\.md\)/g, (_, name) => {
    if (!ids.has(name)) throw Error("Missing chapter: "+name);
    return "]("+name+")";
  });
  if (out) await Bun.write(out+"/"+id+".md", links);
  let n = 0;
  const body = Bun.markdown.html(source, { tables: true, noHtml: true })
    .replace(/href="([\w-]+)\.md"/g, 'href="#$1"')
    .replace(/<h([23])>/g, (_, level) => '<h'+level+' id="'+id+'-'+(++n)+'">');
  chapters.push('<article id="'+id+'" data-title="'+label+'">\n'+body+'</article>');
}
if (out) {
  for (const file of await readdir("wiki")) {
    if (file.endsWith(".md") && !ids.has(file.slice(0,-3)) && file !== "Home.md")
      await copyFile("wiki/"+file, out+"/"+file);
  }
  const home = await Bun.file("wiki/Home.md").text();
  await Bun.write(out+"/Home.md", home.replace("](Programming.md)", "](Programming)"));

}
const region = /<!-- chapters -->[\s\S]*<!-- end chapters -->/;
if (!region.test(shell) || !ids.has("Programming")) throw Error("Missing handbook structure");
await Bun.write(path, shell.replace(region, () => "<!-- chapters -->\n"+chapters.join("\n")+"\n<!-- end chapters -->"));
JS
