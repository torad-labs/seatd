#!/bin/sh
# From the repository root: sh docs/render-handbook.sh
# Edit wiki chapters or the shell outside the generated region in handbook.html.
# Optional: pass a new directory to stage extensionless links for GitHub Wiki.
set -eu
WIKI_OUT="${1-}" bun - <<'JS'
import { mkdir, readdir } from "node:fs/promises";
const sidebar = await Bun.file("wiki/_Sidebar.md").text();
const ids = new Set((await readdir("wiki")).filter(name => name.endsWith(".md") && name !== "_Sidebar.md")
  .map(name => name.slice(0,-3)));
const out = process.env.WIKI_OUT;
if (out) await mkdir(out);
const path = "docs/handbook.html";
const shell = await Bun.file(path).text();
const chapters = [];
function wikiLinks(source) {
  return source.replace(/\]\(([\w-]+)\.md\)/g, (_, name) => {
    if (!ids.has(name)) throw Error("Missing chapter: "+name);
    return "]("+name+")";
  });
}
if (out) await Bun.write(out+"/_Sidebar.md", wikiLinks(sidebar));
const pending = new Set(ids);
let group;
for (const line of sidebar.split("\n")) {
  if (line.startsWith("**")) group = line.slice(2,-2);
  const page = line.match(/^- \[(.+?)\]\(([\w-]+)\.md\)$/);
  if (!page) continue;
  const [, label, id] = page;
  if (!pending.delete(id)) throw Error("Unknown or repeated chapter: "+id);
  const source = await Bun.file("wiki/"+id+".md").text();
  const links = wikiLinks(source);
  if (out) await Bun.write(out+"/"+id+".md", links);
  if (id === "Dispatch") {
    const script = source.split("```sh\n#!/usr/bin/env bash\n")[1].split("\n```")[0];
    await Bun.write("examples/workflows/dispatch.sh",
      "#!/usr/bin/env bash\n# Generated from wiki/Dispatch.md by docs/render-handbook.sh\n"+script+"\n");
  }
  let chapter = source;
  if (id === "Dispatch") {
    const declaration = await Bun.file("examples/programs/dispatch.ts").text();
    chapter += "\n## Complete program\n\n```ts\n" + declaration + "```\n";
  }
  const anchors = new Map();
  let n = 0;
  const body = Bun.markdown.html(chapter, { tables: true, noHtml: true })
    .replace(/<h([2-6])>(.*?)<\/h\1>/g, (_, level, title) => {
      const key = title.replace(/<[^>]*>|&\w+;/g,"").toLowerCase().replace(/[^\p{L}\p{N} _-]/gu,"").replaceAll(" ","-");
      const anchor = id+"-"+(++n);
      anchors.set(key,anchor);
      return '<h'+level+' id="'+anchor+'">'+title+'</h'+level+'>';
    })
    .replace(/href="#([^"]+)"/g, (_, key) => {
      if (!anchors.has(key)) throw Error("Unknown anchor: "+id+"#"+key);
      return 'href="#'+anchors.get(key)+'"';
    })
    .replace(/href="([\w-]+)\.md"/g, 'href="#$1"');
  chapters.push('<article id="'+id+'" data-group="'+group+'" data-title="'+label+'">\n'+body+'</article>');
}
if (pending.size) throw Error("Not in sidebar: "+[...pending]);
const region = /<!-- chapters -->[\s\S]*<!-- end chapters -->/;
if (!region.test(shell)) throw Error("Missing handbook structure");
await Bun.write(path, shell.replace(region, () => "<!-- chapters -->\n"+chapters.join("\n")+"\n<!-- end chapters -->"));
JS
